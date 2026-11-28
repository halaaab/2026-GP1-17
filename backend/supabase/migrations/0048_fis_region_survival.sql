-- =========================================================
-- 0048 — First-year survival rate by region, for the Founder Intelligence Score section
--
-- The share of new businesses still active one year after their founding, in each of the 13 regions of
-- Saudi Arabia and in the whole country. The rates are the Stage 5 results of ml/notebooks/04_eda_clean.ipynb:
-- the 552,136 training businesses (main registrations founded from 2023 Q1 to 2024 Q4) of the cleaned
-- Ministry of Commerce records. Its last cell exports them (04_fis_region_survival.csv in the data folder).
-- region_key is the value the sign-up form saves in users.region; 'saudi_arabia' is the national rate.
-- Read by every signed-in account; nobody writes to it from the website. Running it a second time changes nothing.
-- =========================================================

begin;

create table if not exists public.fis_region_survival (
  region_key     text primary key,                     -- riyadh, makkah ... or saudi_arabia
  region_en      text not null,
  region_ar      text not null,
  businesses     integer not null check (businesses > 0),                          -- training businesses in the region
  survival_rate  numeric(4,3) not null check (survival_rate between 0 and 1)       -- 0.871 = 87.1%
);

alter table public.fis_region_survival enable row level security;
revoke all on public.fis_region_survival from anon, authenticated;
grant select on public.fis_region_survival to authenticated;
drop policy if exists "accounts read regional survival" on public.fis_region_survival;
create policy "accounts read regional survival" on public.fis_region_survival for select to authenticated using (true);

insert into public.fis_region_survival (region_key, region_en, region_ar, businesses, survival_rate) values
  ('riyadh', 'Riyadh', 'الرياض', 212222, 0.871),
  ('makkah', 'Makkah', 'مكة المكرمة', 104882, 0.839),
  ('madinah', 'Madinah', 'المدينة المنورة', 26669, 0.835),
  ('eastern', 'Eastern Province', 'الشرقية', 85479, 0.874),
  ('qassim', 'Qassim', 'القصيم', 26144, 0.848),
  ('asir', 'Asir', 'عسير', 25741, 0.814),
  ('tabuk', 'Tabuk', 'تبوك', 12213, 0.830),
  ('hail', 'Hail', 'حائل', 13702, 0.836),
  ('northern_borders', 'Northern Borders', 'الحدود الشمالية', 4992, 0.830),
  ('jazan', 'Jazan', 'جازان', 17291, 0.835),
  ('najran', 'Najran', 'نجران', 14030, 0.804),
  ('baha', 'Al Baha', 'الباحة', 3060, 0.825),
  ('jawf', 'Al Jouf', 'الجوف', 5711, 0.813),
  ('saudi_arabia', 'Saudi Arabia', 'المملكة العربية السعودية', 552136, 0.854)
on conflict (region_key) do update set region_en = excluded.region_en, region_ar = excluded.region_ar,
  businesses = excluded.businesses, survival_rate = excluded.survival_rate;

commit;
