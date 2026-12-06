-- =====================================================================
-- 0018 PARENT LOGIN MODE
-- How parent portal logins are created at admission:
--   'invite'          = email an invitation link; the parent sets their own password (parent email required).
--   'common_password' = create the login straight away with a password the admin chose for all parents;
--                       parents sign in with their mobile number (email optional).
-- The common password is stored only as a bcrypt hash, in a table the API role cannot read.
-- =====================================================================

alter table public.institute_settings
  add column if not exists parent_login_mode text not null default 'invite'
    check (parent_login_mode in ('invite', 'common_password'));

create table if not exists public.institute_secrets (
  institute_id uuid primary key references public.institutes(id) on delete cascade,
  parent_common_password_hash text,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
-- Only trusted server code (the table owner) reads or writes secrets.
revoke all on public.institute_secrets from app_api;
alter table public.institute_secrets enable row level security;

-- Phone lookups at sign-in for parents who have no email.
create index if not exists profiles_phone_idx on public.profiles (phone) where phone is not null;

-- Carry over common passwords saved by an earlier version of this feature (table may not exist).
do $$
begin
  if to_regclass('public.institute_parent_passwords') is not null then
    insert into public.institute_secrets (institute_id, parent_common_password_hash, updated_at, updated_by)
    select o.institute_id, o.password_hash, coalesce(o.updated_at, now()), o.updated_by
      from public.institute_parent_passwords o
     where o.password_hash is not null
       and exists (select 1 from public.institutes i where i.id = o.institute_id)
    on conflict (institute_id) do nothing;
  end if;
end $$;
