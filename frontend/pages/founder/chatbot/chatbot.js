/* The conversation with Darb.

   How it works:
     1. The founder describes an idea. The page saves it as a new assessment (Supabase).
     2. Each founder message goes to the agent server's Conversational Agent
        (shared/agent.js). It decides what to do: for an idea, it asks the
        Competitor Agent for the competitor analysis, then answers the founder.
     3. Darb's reply appears here as it arrives, and both messages are saved.
   The agent remembers the conversation itself, so the page sends only the new message.

   Assessments made before the agents were connected may have a (sample) score:
   for those the result card and the assessment panel are still shown. */

import { t } from '../../../shared/language.js';
import { icon } from '../../../shared/layout.js';
import { getAccount } from '../../../shared/auth.js';
import {
  say, scoreBand, chatLink, loadResult, refreshAnalysis,
  getAssessment, saveAssessment, saveMessage, newAssessment,
  showSidebarHistory, assessmentsFailed, hasIdea, isListed, titleFrom, newAnalysis, newLaterAnalyses, isLaterIdea,
} from '../../../shared/assessments.js';
import { askDarb } from '../../../shared/agent.js';
import { supabase } from '../../../shared/supabase.js';
import { showErrorPage } from '../../../shared/errors.js';
import { showToast } from '../../../shared/ui.js';
import { openPanel, closePanel, roadmapList, logoOf, setFounderRegion } from './panel.js';

/* Text from the database (competitor names, reasons) is made safe before it goes into HTML */
function safe(text) {
  const box = document.createElement('span');
  box.textContent = text ?? '';
  return box.innerHTML;
}

/* Darb's reply with its simple formatting: the model writes **bold** and lists, which showed
   as stars. Only bold, bullet and numbered lists and paragraphs are turned into HTML; everything else stays text,
   because the words are made safe first. Each block gets dir="auto", so Arabic and English lines both read right. */
const READY = /^(Your analysis is ready!|اكتمل التحليل!)(.*)$/u;

/* A line that starts with one of Darb's labels ("**Problem:** …", "**Next step:** …") gets the label's icon
   (follow-up answers and "how can I stand out" answers, agent-server explain-difference.ts) */
const LABEL_ICONS = [
  [/^(Problem|المشكلة)\s*:?$/u, 'flag'],
  [/^(Customer|Customers|العميل|العملاء)\s*:?$/u, 'users'],
  [/^(Offering|Product|المنتج|العرض)\s*:?$/u, 'store'],
  [/^(Evidence|Source|الدليل|المصدر)\s*:?$/u, 'file'],
  [/^(Where you could stand out|أين يمكنك التميّز|أين يمكنك التميز)\s*:?$/u, 'spark'],
  [/^(Next step|الخطوة التالية)\s*:?$/u, 'trendUp'],
];
function labelIcon(line) {
  const label = line.match(/^\*\*([^*]{2,40}?)\*\*/);
  if (!label) return null;
  const found = LABEL_ICONS.find(([pattern]) => pattern.test(label[1].trim()));
  return found ? found[1] : null;
}
function formatReply(text) {
  // **bold**, and [name](https://…) links (the evidence link in a follow-up answer) open in a new tab
  const bold = (line) => safe(line)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)"'<>]+)\)/g, '<a class="link" href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const blocks = [];
  let list = null;   // { tag: 'ul' | 'ol', items: [] }
  const closeList = () => {
    // a numbered list that continues after a paragraph keeps its numbers (start)
    const start = list && list.tag === 'ol' && list.start > 1 ? ` start="${list.start}"` : '';
    if (list) blocks.push(`<${list.tag} dir="auto"${start}>${list.items.map((item) => `<li>${item}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  for (const raw of (text || '').split('\n')) {
    const line = raw.trim();
    // a blank line between list items keeps the list going ("1." "2." "3." were each shown as "1.")
    if (!line && list) continue;
    const bullet = line.match(/^[-*•]\s+(.*)$/);
    const numbered = line.match(/^(\d+)[.)]\s+(.*)$/);
    const item = bullet ? bullet[1] : numbered ? numbered[2] : null;
    if (item !== null) {
      const tag = bullet ? 'ul' : 'ol';
      if (!list || list.tag !== tag) { closeList(); list = { tag, items: [], start: numbered ? Number(numbered[1]) : 1 }; }
      list.items.push(bold(item));
      continue;
    }
    closeList();
    // "Your analysis is ready!" gets a tick icon instead of an emoji (older saved replies still have the ✅)
    const ready = line.replace(/\s*✅/u, '').match(READY);
    if (ready) { blocks.push(`<p dir="auto" class="analysis-ready">${icon('checkCircle')}<span><strong>${safe(ready[1])}</strong>${bold(ready[2])}</span></p>`); continue; }
    const labelled = labelIcon(line);
    if (labelled) { blocks.push(`<p dir="auto" class="reply-point">${icon(labelled)}<span>${bold(line)}</span></p>`); continue; }
    if (line) blocks.push(`<p dir="auto">${bold(line.replace(/^#{1,6}\s+/, ''))}</p>`);
  }
  closeList();
  return blocks.join('');
}

/* The reply as plain words, for the copy button */
function plainReply(text) {
  return (text || '').replace(/\*\*(.+?)\*\*/g, '$1');
}

const chat = document.querySelector('#chat');
const thread = document.querySelector('#thread');
const composer = document.querySelector('#composer');
const input = document.querySelector('#composer-input');
const contextBox = document.querySelector('#composer-context');

let current = null;           // the assessment of this conversation (empty on the home state)
const analyses = new Map();   // the analyses shown on the page, by assessment id (this idea and later ones)
let askingAbout = null;       // the startup the next question is about
let busy = false;             // true while Darb is answering

let account = { role: 'none' };   // who is signed in; filled when the page opens (see the end of this file)

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/* Saves the conversation's state. If saving fails, the founder is told once
   and can keep talking; the conversation just will not be in History. */
let saveFailed = false;

async function save() {
  const worked = await saveAssessment(current);
  if (!worked && !saveFailed) {
    saveFailed = true;
    showToast(t('chat.notSaved'), 'risk');
  }
}

/* ---------- Adding messages to the conversation ---------- */

function scrollToEnd() {
  // while the assessment is open the chat is hidden, so there is nothing to scroll to
  if (document.body.classList.contains('assess-open')) return;
  window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
}

/* A message from the founder (grey bubble). about = the startup it refers to */
function addUser(text, about = null) {
  const row = document.createElement('div');
  row.className = 'msg msg-user';
  row.innerHTML = `${about ? `<span class="chip chip-teal msg-about"></span>` : ''}<p class="bubble"></p>`;
  if (about) row.querySelector('.msg-about').textContent = about.name;
  row.querySelector('.bubble').textContent = text;   // as text, never as HTML
  thread.append(row);
  scrollToEnd();
  return row;
}

/* Puts text on the clipboard. Some browsers block the new way (navigator.clipboard),
   so the old way is tried too: select the text in a hidden box and copy it. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.append(box);
    box.select();
    const worked = document.execCommand('copy');
    box.remove();
    if (!worked) throw new Error('copy blocked');
  }
}

/* The copy button under one of Darb's replies: puts the reply's text on the clipboard */
function addCopy(body, text) {
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn-icon msg-action';
  copy.setAttribute('aria-label', t('chat.copy'));
  copy.title = t('chat.copy');
  copy.innerHTML = icon('copy');
  copy.addEventListener('click', async () => {
    try {
      await copyText(text);
      copy.innerHTML = icon('check');   // a tick for a moment, then the copy icon again
      copy.title = t('chat.copied');
      setTimeout(() => { copy.innerHTML = icon('copy'); copy.title = t('chat.copy'); }, 1500);
    } catch {
      showToast(t('chat.notCopied'), 'risk');
    }
  });
  body.append(copy);
}

/* Darb could not answer: a "Try again" button under the failed reply. The founder's
   message is already shown and saved (talk), so only the failed reply is replaced:
   Darb is asked again about the same message, which never appears twice. */
function addRetry(failedBody, retry) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-sm';
  button.innerHTML = `${icon('retry')} ${t('chat.retry')}`;
  button.addEventListener('click', () => {
    if (busy) return;
    failedBody.closest('.msg').remove();
    retry();
  });
  failedBody.append(button);
  scrollToEnd();
}

/* A message from Darb (small avatar, plain text). Returns the box so more can be added to it. */
function addAgent(text = '') {
  const row = document.createElement('div');
  row.className = 'msg msg-agent';
  row.innerHTML = `<span class="avatar avatar-sm avatar-darb"><img src="../../../assets/images/darb-mark.png" alt=""></span><div class="msg-body"></div>`;

  const body = row.querySelector('.msg-body');
  if (text) {
    const box = document.createElement('div');
    box.className = 'agent-text';
    box.innerHTML = formatReply(text);   // made safe inside formatReply
    body.append(box);
  }

  thread.append(row);
  scrollToEnd();
  return body;
}

/* Darb's reply from the agent server, shown as it arrives.
   Three dots first, then the text grows piece by piece. Returns the full reply,
   or an error message in the founder's language when Darb could not answer. */
/* Darb's reply. When it ends an analysis (progress steps arrived), its text is held until onDone has loaded the
   competitor cards, so "Your analysis is ready!" and the cards appear together; the steps stay on screen meanwhile. */
async function agentAnswers(text, retry = null, onDone = null) {
  const body = addAgent();
  body.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
  const paragraph = document.createElement('div');
  paragraph.className = 'agent-text';

  // the agent's own conversation id for this assessment. The founder cannot write
  // the thread_id column, so until the server saves one, the assessment id is used:
  // it never changes, so the agent finds the same conversation next time.
  const threadId = current.threadId || current.id;

  let analysing = false;   // a progress step arrived: the competitor analysis is running on the server
  body.dataset.started = String(Date.now());   // the steps' counter counts from the founder's message
  try {
    const reply = await askDarb({
      text,
      assessmentId: current.id,
      threadId,
      onText: (soFar) => {
        if (analysing) return;   // an analysis: shown with its cards, below
        if (!paragraph.isConnected) body.replaceChildren(paragraph);   // the dots (and the step) make room for the text
        paragraph.innerHTML = formatReply(soFar);   // made safe inside formatReply
        scrollToEnd();
      },
      // What Darb is doing now, under the dots, until the reply starts
      onStatus: (step) => {
        analysing = true;
        if (paragraph.isConnected) return;   // the reply has started
        showStep(body, step);
      },
    });
    if (reply && onDone) await onDone();   // the cards are loaded before the reply is shown
    if (reply && analysing) {
      body.replaceChildren(paragraph);
      paragraph.innerHTML = formatReply(reply);
    }
    if (reply) addCopy(body, plainReply(reply));
    return reply;
  } catch (error) {
    console.error('Chat: Darb could not answer:', error.message);
    // The connection dropped while the analysis was running (a phone locks its screen or switches apps during the
    // wait): the server still finishes and saves it, so the page waits for the saved result
    // instead of asking the founder to start the whole analysis again.
    if (analysing && error.kind !== 'signin') {
      const saved = await waitForAnalysis(body);
      if (saved) {
        const reply = foundSentence(saved.competitors);
        paragraph.innerHTML = formatReply(reply);
        body.replaceChildren(paragraph);
        addCopy(body, reply);
        return reply;
      }
    }
    const message = t(error.kind === 'signin' ? 'chat.agentSignIn' : 'chat.agentOffline');
    paragraph.textContent = message;
    paragraph.classList.add('agent-failed');
    body.replaceChildren(paragraph);
    if (retry && error.kind !== 'signin') addRetry(body, retry);
    return null;
  }
}

/* What Darb is doing while it analyses: one line per step with its icon,
   the current step turning, the finished ones ticked, and the seconds so far. Steps appear when they really start
   (the web search runs only when Darb's list is not enough). Nothing is saved: the reply replaces it. */
const STEP_ICONS = {
  understanding: 'bulb', searching_list: 'database', searching_web: 'globe',
  checking_companies: 'shield', comparing: 'scale', finishing: 'file', stillWorking: 'clock',
};

function showStep(body, step) {
  const words = t(`chat.step.${step}`);
  if (words === `chat.step.${step}` || !STEP_ICONS[step]) return;   // a step this page does not know
  let box = body.querySelector('.agent-steps');
  if (!box) {
    box = document.createElement('div');
    box.className = 'agent-steps';
    box.innerHTML = `<p class="agent-steps-head">${icon('spark')}<span>${t('chat.step.title')}</span><span class="agent-steps-time"></span></p><ol></ol>`;
    body.replaceChildren(box);   // the three dots make room for the steps
    const started = Number(body.dataset.started) || Date.now();
    const time = box.querySelector('.agent-steps-time');
    const tick = () => {
      if (!box.isConnected) return clearInterval(timer);
      time.textContent = t('chat.step.seconds').replace('{n}', Math.round((Date.now() - started) / 1000));
    };
    const timer = setInterval(tick, 1000);
    tick();
  }
  const list = box.querySelector('ol');
  list.querySelectorAll('li').forEach((item) => {
    if (item.classList.contains('is-now')) {
      item.classList.replace('is-now', 'is-done');
      item.querySelector('.step-icon').innerHTML = icon('check');
    }
  });
  // the same step again (the companies from the web are checked after Darb's list): it is the current one again
  let item = list.querySelector(`li[data-step="${step}"]`);
  if (item) {
    item.className = 'is-now';
    item.querySelector('.step-icon').innerHTML = icon(STEP_ICONS[step]);
    list.append(item);
  } else {
    item = document.createElement('li');
    item.dataset.step = step;
    item.className = 'is-now';
    item.innerHTML = `<span class="step-icon">${icon(STEP_ICONS[step])}</span><span class="step-text"></span>`;
    item.querySelector('.step-text').textContent = words;
    list.append(item);
  }
  scrollToEnd();
}

/* Waits up to four minutes for the competitor analysis to be saved, checking every 5 seconds.
   Returns { competitors } once it is saved, or null. */
async function waitForAnalysis(body) {
  showStep(body, 'stillWorking');
  for (let waited = 0; waited < 240_000; waited += 5_000) {
    const saved = await newAnalysis(current).catch(() => null);
    if (saved) return saved;
    await wait(5_000);
  }
  return null;
}

/* The sentence above the cards when the page fetched the saved result itself (the same words as the server's) */
function foundSentence(count) {
  if (count === 0) return t('chat.found.none');
  return t(count === 1 ? 'chat.found.one' : count === 2 ? 'chat.found.two' : 'chat.found.many').replace('{n}', count);
}

/* The result: a short summary and the card that opens the assessment */
function addResult() {
  const band = scoreBand(current.score);
  const body = addAgent(`${t('chat.result').replace('{score}', current.score)} ${t(`chat.result.${band}`)}`);

  const more = document.createElement('p');
  more.textContent = t('chat.resultEnd');

  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'result-card';
  card.dataset.openTab = 'score';
  card.innerHTML = `
    <span class="result-score is-${band}">${current.score}</span>
    <span class="result-text"><strong>${t('chat.cardTitle')}</strong><small>${t('chat.cardSub')}</small></span>
    <span class="chip chip-navy">${t('chat.open')}</span>`;

  body.append(more, card);
  scrollToEnd();
}

/* The competitor analysis inside the chat: one card per competitor (at most three), each with its
   labels, the one-sentence reason and its evidence link, then a button that opens the full analysis.
   Everything comes from the saved analysis; nothing is worked out here. */
function addCompetitors(assessment = current) {
  analyses.set(assessment.id, assessment);   // so its button opens this idea's analysis
  const competitors = (assessment.result && assessment.result.competitors) || [];
  if (competitors.length === 0) return;   // nothing found: Darb's message already says so
  const body = addAgent();

  const list = document.createElement('div');
  list.className = 'comp-chat-cards';
  list.innerHTML = competitors.map((competitor) => {
    const source = /^https?:\/\//i.test(competitor.source || '') ? safe(competitor.source) : '';
    return `
      <article class="card comp-chat-card">
        <div class="comp-chat-top">
          ${logoOf(competitor).replace('class="initial ', 'class="initial initial-sm ')}
          <strong class="comp-chat-name"><bdi>${safe(competitor.name)}</bdi></strong>
          <span class="comp-chat-rank" dir="ltr">#${competitor.rank}</span>
        </div>
        <div class="comp-chat-chips">
          <span class="chip ${competitor.label === 'direct' ? 'chip-risk' : 'chip-warn'}">${t(`comp.label.${competitor.label}`)}</span>
          <span class="chip ${competitor.evidence === 'likely' ? 'chip-navy' : 'chip-good'}">${t(competitor.evidence === 'likely' ? 'comp.limited' : 'comp.confirmed')}</span>
        </div>
        ${competitor.reason ? `<p dir="auto">${safe(competitor.reason)}</p>` : ''}
        ${source ? `<a class="link comp-chat-evidence" href="${source}" target="_blank" rel="noopener noreferrer">${t('comp.evidence')} ${icon('external')}</a>` : ''}
      </article>`;
  }).join('');

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'btn btn-secondary btn-sm comp-chat-open';
  open.dataset.openTab = 'similar';
  open.dataset.assessment = assessment.id;
  open.textContent = t('chat.openCompetitors');

  body.append(list, open);
  scrollToEnd();
}

/* The roadmap inside the chat, with a button that opens it in the panel */
function addRoadmap() {
  const steps = current.result.roadmap.length;
  const body = addAgent(t('chat.roadmapIntro').replace('{n}', steps));

  const card = document.createElement('div');
  card.className = 'card roadmap-card';
  card.innerHTML = `
    <div class="roadmap-card-head">
      <span class="roadmap-card-icon">${icon('map')}</span>
      <span class="result-text"><strong>${t('chat.roadmapCard')}</strong><small>${t('chat.roadmapSteps').replace('{n}', steps)}</small></span>
      <button type="button" class="btn btn-secondary btn-sm" data-open-tab="roadmap">${t('chat.openRoadmap')}</button>
    </div>
    ${roadmapList(current)}`;
  body.append(card);
  scrollToEnd();
}

/* Suggestions under the last message, once there is a result */
function addFollowUps() {
  thread.querySelectorAll('.follow-ups').forEach((old) => old.remove());

  const row = document.createElement('div');
  row.className = 'follow-ups';
  row.innerHTML = `
    <button type="button" class="pill" data-open-tab="score">${t('chat.followScore')}</button>
    <button type="button" class="pill" data-open-tab="similar">${t('chat.followSimilar')}</button>
    ${current.roadmapShown ? '' : `<button type="button" class="pill" data-build-roadmap>${t('chat.followRoadmap')}</button>`}
    <button type="button" class="pill" data-open-tab="report">${t('chat.followReport')}</button>`;
  thread.append(row);
  scrollToEnd();
}

/* One of the competitors of this assessment, by its id */
function findStartup(id) {
  return current.result.competitors.find((item) => item.id === id) || null;
}

/* ---------- The home state ---------- */

function showGreeting() {
  const hour = new Date().getHours();
  const time = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  const firstName = account.profile ? account.profile.full_name.trim().split(' ')[0] : '';

  // without a name the greeting ends before the comma: "Good morning"
  const greeting = t(`chat.greet.${time}`).replace('{name}', firstName);
  document.querySelector('#greeting').textContent = firstName ? greeting : greeting.replace(/[,،]\s*$/, '');
}

/* ---------- The explorer cards on the home state ----------
   Three cards under the greeting that open the explorers, each with how many
   rows its table has. The same icons and order as the sidebar's Explore box. */
const EXPLORERS = [
  { table: 'startups',                name: 'nav.startups',     count: 'chat.browse.startups',     icon: 'store',  href: '../startups/startup-explorer/startup-explorer.html' },
  { table: 'support_organizations',   name: 'nav.incubators',   count: 'chat.browse.incubators',   icon: 'rocket', href: '../incubators-accelerators/incubators-accelerators-explorer/incubators-accelerators-explorer.html' },
  { table: 'regulatory_requirements', name: 'nav.requirements', count: 'chat.browse.requirements', icon: 'shield', href: '../regulatory-requirements/requirements-explorer/requirements-explorer.html' },
];
const explorerCounts = {};   // table name -> number of rows, read once

function showExploreCards() {
  document.querySelector('#explore-cards').innerHTML = EXPLORERS.map((explorer) => {
    const count = explorerCounts[explorer.table];
    const countText = count === undefined ? '' : t(explorer.count).replace('{n}', count.toLocaleString(document.documentElement.lang));
    return `
      <a class="explore-card" href="${explorer.href}">
        <span class="explore-card-icon">${icon(explorer.icon)}</span>
        <strong>${t(explorer.name)}</strong>
        <span class="explore-card-count"><span>${countText}</span><span class="explore-card-arrow">${icon('chevron')}</span></span>
      </a>`;
  }).join('');
}

// Reads the three counts from the database, then draws the cards again with them.
// If a count fails, its card simply shows no number.
async function loadExplorerCounts() {
  await Promise.all(EXPLORERS.map(async (explorer) => {
    const { count, error } = await supabase.from(explorer.table).select('*', { count: 'exact', head: true });
    if (!error && count !== null) explorerCounts[explorer.table] = count;
  }));
  if (!current) showExploreCards();
}

/* The home state: the greeting, and short example chips above the box.
   A chip shows a short name; clicking it puts the full example in the box.
   Past ideas are in the sidebar (the menu button on the phone), not here. */
function showHome() {
  showGreeting();
  showHeader();
  showExploreCards();
  if (Object.keys(explorerCounts).length === 0) loadExplorerCounts();

  document.querySelector('#examples').innerHTML = [0, 1, 2]
    .map((number) => `<button type="button" class="pill" data-example="${number}">${t(`chat.exampleLabel.${number}`)}</button>`)
    .join('');
}

/* ---------- The conversation ---------- */

function setPlaceholder() {
  const key = current ? 'chat.placeholderFollow' : 'chat.placeholder';
  input.dataset.i18nPlaceholder = key;
  input.placeholder = t(key);
}

/* Switches the page from the home state to the conversation */
function showChat() {
  chat.classList.add('is-started');
  showHeader();
}

/* The header, like a chat app: the idea's name in the middle, and on the other side
   the "Assessment 72" button (once there is a score) and the new chat button.
   Before Darb has found an idea in the conversation, the middle says "Darb". */
function showHeader() {
  let title = document.querySelector('#chat-title');
  if (!title) {
    title = document.createElement('h1');
    title.id = 'chat-title';
    title.className = 'app-header-title chat-title';
    document.querySelector('.app-header .app-header-space').before(title);
  }
  title.textContent = current && isListed(current) ? say(current.title) : t('chat.titleEmpty');   // founder's words: as text

  const actions = document.querySelector('#header-actions');
  actions.innerHTML = `
    ${current && current.score
      ? `<button type="button" class="btn btn-secondary btn-sm" data-open-tab="score"><span class="chip chip-${scoreBand(current.score)}">${current.score}</span> ${t('chat.assessment')}</button>`
      : ''}
    ${current
      ? `<a class="btn-icon chat-new" href="chatbot.html" aria-label="${t('nav.newAssessment')}" title="${t('nav.newAssessment')}">${icon('pencil')}</a>`
      : ''}`;
}

/* The first competitor analysis of this conversation was just saved, so it is about a
   real idea now: it gets its name and shows in History and the sidebar. The name comes
   from the founder's longest message, since that is where the idea was described
   (the first message may only have been "hi"). */
async function becomeIdea() {
  const said = current.history.filter((message) => message.from === 'user').map((message) => message.text);
  const idea = said.reduce((longest, text) => (text.length > longest.length ? text : longest), '');
  if (idea) {
    current.idea = idea;
    // the founder's words name it only while it has no formal name from the agent server yet
    if (current.title === titleFrom(said[0] || '')) current.title = titleFrom(idea);
  }
  await save();
  showHeader();
  showSidebarHistory();
}

/* Sends one founder message to Darb, shows the reply and saves both.
   about = the startup the question is about (from "Ask about it" in the panel) */
async function talk(text, about = null) {
  addUser(text, about);
  // The founder's message is saved at once, before Darb answers: a refresh or a failed
  // answer never removes it. A failed answer gets "Try again", which asks again without a second copy.
  const first = !isListed(current);
  await saveMessage(current, 'user', { text, about: about ? about.id : '' });
  // the first message: the conversation shows in the sidebar and the header at once, before Darb answers
  if (first) {
    showHeader();
    showSidebarHistory();
  }
  await answer(text, about);
}

/* Darb's answer to a founder message that is already shown and saved */
async function answer(text, about = null) {
  // the agent only sees the words, so say which startup the question is about
  const forAgent = about ? `(${t('chat.askingAbout')} ${about.name}) ${text}` : text;

  // Was a competitor analysis just saved? For this conversation's idea, or for a different idea the founder
  // described later in it (its own assessment, newLaterAnalyses). It is loaded before the reply is shown, and its
  // cards are drawn right under it, before anything is saved, so the founder sees the reply and the cards together.
  const wasIdea = hasIdea(current);
  let ownAnalysis = false;
  let later = [];
  const findAnalysis = async () => {
    ownAnalysis = await refreshAnalysis(current);
    if (!ownAnalysis) later = await newLaterAnalyses(current, analyses);
  };

  busy = true;
  const reply = await agentAnswers(forAgent, () => answer(text, about), findAnalysis);
  busy = false;
  if (ownAnalysis) addCompetitors(current);
  for (const one of later) addCompetitors(one);
  const analysisId = ownAnalysis ? current.id : later.length ? later[later.length - 1].id : '';

  // only Darb's real answers are saved; a failed one is shown with "Try again"
  if (reply) await saveMessage(current, 'agent', analysisId ? { text: reply, analysis: analysisId } : { text: reply });
  const oldTitle = current.title;
  await save();   // updates the time, so the conversation moves to the top of History
  if (current.title !== oldTitle) {   // the agent server gave the idea its formal name
    showHeader();
    showSidebarHistory();
  }
  if (ownAnalysis && !wasIdea) await becomeIdea();
  if (current.score) addFollowUps();
  input.focus();
}

/* The first message: the idea. The assessment must be saved first: the agent
   needs it in the database to run the competitor analysis. */
async function startConversation(idea) {
  current = newAssessment(idea);
  showChat();
  setPlaceholder();

  // saved before Darb answers: the agent needs it in the database to run the analysis.
  // It only shows in History once Darb finds an idea in the conversation (becomeIdea).
  await save();
  history.replaceState(null, '', chatLink(current.id));

  await talk(idea);
}

/* A message after the first one */
async function followUp(text) {
  const about = askingAbout;
  setAskingAbout(null);
  await talk(text, about);
}

/* "Build my establishment roadmap" */
async function buildRoadmap() {
  addUser(t('chat.followRoadmap'));
  thread.querySelectorAll('.follow-ups').forEach((old) => old.remove());

  busy = true;
  const dots = addAgent();
  dots.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
  await wait(900);
  dots.closest('.msg').remove();
  busy = false;

  current.roadmapShown = true;
  await save();
  await saveMessage(current, 'user', { text: t('chat.followRoadmap') });
  await saveMessage(current, 'agent', { text: t('chat.roadmapIntro').replace('{n}', current.result.roadmap.length) });
  addRoadmap();
  addFollowUps();
}

/* Draws a saved conversation from the start, without waiting or animation */
async function showSaved() {
  thread.innerHTML = '';
  showChat();

  // Each analysis's cards come right under the reply that announced it (several ideas in one conversation).
  // Older conversations did not mark that reply: their own analysis is shown after the last message, as before.
  analyses.clear();
  const ownMarked = current.history.some((message) => message.analysis === current.id);
  for (const message of current.history) {
    if (message.from === 'user') {
      addUser(say(message.text));
    } else {
      addCopy(addAgent(say(message.text)), plainReply(say(message.text)));
      if (message.analysis && message.analysis === current.id && current.analysedAt) {
        if (!current.result) await loadResult(current);
        addCompetitors(current);
      } else if (message.analysis && message.analysis !== current.id && !analyses.has(message.analysis)) {
        const laterIdea = await getAssessment(message.analysis);
        if (laterIdea && laterIdea.analysedAt) {
          await loadResult(laterIdea);
          addCompetitors(laterIdea);
        }
      }
    }
  }

  // The founder's last message has no answer yet (Darb failed, or the page was closed while it worked):
  // it stays, with "Try again".
  const last = current.history[current.history.length - 1];
  if (last && last.from === 'user') {
    const body = addAgent();
    const note = document.createElement('p');
    note.className = 'agent-failed';
    note.textContent = t('chat.noAnswerYet');
    body.append(note);
    addRetry(body, () => answer(last.text));
  }

  // the competitor analysis, if this idea has one and no reply above showed it: the same cards as when it ran
  if (current.analysedAt && !ownMarked) {
    if (!current.result) await loadResult(current);
    addCompetitors();
  }

  // older assessments with a score: the result card that opens the assessment panel
  if (current.score) {
    if (!current.result) await loadResult(current);
    addResult();
    if (current.roadmapShown) addRoadmap();
    addFollowUps();
  }

  setPlaceholder();
}

/* ---------- The box the founder writes in ---------- */

function setAskingAbout(startup) {
  askingAbout = startup;
  contextBox.hidden = !startup;
  document.querySelector('#composer-context-name').textContent = startup ? startup.name : '';
}

// the box grows with the text, up to a few lines
function resizeInput() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}
input.addEventListener('input', resizeInput);

// Enter sends, Shift + Enter makes a new line
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    composer.requestSubmit();
  }
});

composer.addEventListener('submit', async (event) => {
  event.preventDefault();

  const text = input.value.trim();
  if (!text || busy) return;

  input.value = '';
  resizeInput();

  if (!current) {
    await startConversation(text);
  } else {
    await followUp(text);
  }
});

/* ---------- Clicks ---------- */

document.addEventListener('click', (event) => {
  // an example on the home state fills the box
  const example = event.target.closest('[data-example]');
  if (example) {
    input.value = t(`chat.example.${example.dataset.example}`);
    resizeInput();
    input.focus();
  }

  // anything that opens the assessment panel on a tab
  // (a later idea's cards open that idea's analysis)
  const opener = event.target.closest('[data-open-tab]');
  const shownIdea = opener && opener.dataset.assessment ? analyses.get(opener.dataset.assessment) : null;
  if (shownIdea) {
    openPanel(shownIdea, opener.dataset.openTab);
  } else if (opener && current && (current.score || current.analysedAt)) {
    openPanel(current, opener.dataset.openTab);
  }

  if (event.target.closest('[data-build-roadmap]') && !busy) {
    buildRoadmap();
  }
});

document.querySelector('#composer-context-remove').addEventListener('click', () => setAskingAbout(null));

// "Ask about it" on a startup card in the panel
document.addEventListener('darb:ask-startup', (event) => {
  setAskingAbout(event.detail);

  // go back to the conversation, where the question is written
  closePanel();
  input.focus();
  window.scrollTo(0, document.body.scrollHeight);
});

/* ---------- When the page opens ---------- */

document.querySelector('#composer-send').innerHTML = icon('arrowUp');
document.querySelector('#composer-context-remove').innerHTML = icon('close');

// The conversation is text in the current language, so draw it again when the language
// changes. This also covers a slow start, when the words arrive after this file has run.
let pageIsReady = false;         // false while the page is still opening
let languageCameLate = false;    // the words arrived while the page was opening

function drawAgain() {
  if (current) {
    showSaved();
  } else {
    showHome();
  }
}

document.addEventListener('darb:language', () => {
  if (!pageIsReady) {
    languageCameLate = true;
  } else if (!busy) {
    drawAgain();
  }
});

// Ask who is signed in here, instead of reading it from guard.js: Safari can run this
// file before guard.js has finished, and the greeting would have no name to show.
account = await getAccount();
setFounderRegion(account.profile && account.profile.region);   // for the regional survival card of the Score tab

const address = new URLSearchParams(window.location.search);

if (address.get('id')) {
  current = await getAssessment(address.get('id'));

  // a later idea is shown inside the conversation it was described in
  if (current && isLaterIdea(current)) {
    window.location.replace(chatLink(current.threadId));
    await new Promise(() => {});   // the page is leaving
  }

  if (current) {
    await showSaved();
    // a what-if has no survival score, only its competitor analysis, so it opens on that
    if (address.get('tab') && (current.score || current.analysedAt)) {
      if (!current.result) await loadResult(current);
      openPanel(current, address.get('tab'));
    }
  } else {
    // the database did not answer → 500; the conversation does not exist (or is not this founder's) → 404
    showErrorPage(assessmentsFailed ? 500 : 404);
  }
} else {
  showHome();
}

input.focus();

pageIsReady = true;
if (languageCameLate) drawAgain();
