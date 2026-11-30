-- ============================================================================
-- InTime Smart Attendance - Complete Supabase Setup Script
-- Run this once in the Supabase SQL Editor for your new project.
-- Safe to re-run (idempotent).
-- ============================================================================

-- 1. Tables
create table if not exists public.employees (
  id text primary key,
  employee_id text default '',
  name text,
  email text,
  department text,
  data jsonb not null default '{}'::jsonb
);

create table if not exists public.attendance_records (
  id text primary key,
  employee_id text,
  date text,
  data jsonb not null default '{}'::jsonb
);

create table if not exists public.payslips (
  id text primary key,
  employee_id text,
  data jsonb not null default '{}'::jsonb
);

create table if not exists public.documents (
  id text primary key,
  employee_id text,
  data jsonb not null default '{}'::jsonb
);

create table if not exists public.leaves (
  id text primary key,
  employee_id text,
  data jsonb not null default '{}'::jsonb
);

create table if not exists public.work_diaries (
  id text primary key,
  employee_id text,
  data jsonb not null default '{}'::jsonb
);

-- 2. Helpful indexes for employee-scoped queries
create index if not exists idx_employees_employee_id on public.employees (employee_id);
create index if not exists idx_attendance_records_employee_id on public.attendance_records (employee_id);
create index if not exists idx_attendance_records_date on public.attendance_records (date);
create index if not exists idx_payslips_employee_id on public.payslips (employee_id);
create index if not exists idx_documents_employee_id on public.documents (employee_id);
create index if not exists idx_leaves_employee_id on public.leaves (employee_id);
create index if not exists idx_work_diaries_employee_id on public.work_diaries (employee_id);

-- 3. Grant Data API access and configure RLS policies
grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update, delete on all tables in schema public to anon, authenticated, service_role;

do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'employees',
    'attendance_records',
    'payslips',
    'documents',
    'leaves',
    'work_diaries'
  ]
  loop
    execute format('alter table public.%I enable row level security;', tbl);
    execute format('drop policy if exists "Allow app access on %s" on public.%I;', tbl, tbl);
    execute format(
      'create policy "Allow app access on %s" on public.%I for all to anon, authenticated using (true) with check (true);',
      tbl,
      tbl
    );
  end loop;
end $$;

-- 4. Enable Supabase Realtime replication for all 6 tables
do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'employees',
    'attendance_records',
    'payslips',
    'documents',
    'leaves',
    'work_diaries'
  ]
  loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I;', tbl);
    end if;
  end loop;
end $$;

-- 5. Create public Storage bucket 'intime-media' and policies
insert into storage.buckets (id, name, public)
values ('intime-media', 'intime-media', true)
on conflict (id) do update set public = true;

drop policy if exists "intime-media public read" on storage.objects;
create policy "intime-media public read"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'intime-media');

drop policy if exists "intime-media public insert" on storage.objects;
create policy "intime-media public insert"
  on storage.objects for insert
  to anon, authenticated
  with check (bucket_id = 'intime-media');

drop policy if exists "intime-media public update" on storage.objects;
create policy "intime-media public update"
  on storage.objects for update
  to anon, authenticated
  using (bucket_id = 'intime-media')
  with check (bucket_id = 'intime-media');

drop policy if exists "intime-media public delete" on storage.objects;
create policy "intime-media public delete"
  on storage.objects for delete
  to anon, authenticated
  using (bucket_id = 'intime-media');
