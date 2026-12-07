-- =====================================================================
-- 0020 UPI PAYMENTS (no payment gateway)
-- Parents open a pay link from the WhatsApp reminder, pay the institute's UPI ID with their UPI app,
-- then send the UPI transaction ID (UTR). The admin checks it against the bank statement and approves it,
-- which records the payment (record_payment) and issues the receipt.
-- =====================================================================

alter table public.institute_settings
  add column if not exists upi_id text,
  add column if not exists upi_payee_name text;
alter table public.institute_settings
  add constraint institute_settings_upi_id_format check (upi_id is null or upi_id ~ '^[A-Za-z0-9._-]{2,255}@[A-Za-z][A-Za-z0-9]{1,63}$');

create table public.upi_payment_claims (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references public.institutes(id) on delete cascade,
  student_id uuid not null references public.students(id),
  amount numeric(12,2) not null check (amount > 0),
  utr text not null check (utr ~ '^[A-Z0-9]{6,35}$'),
  payer_name text check (payer_name is null or length(payer_name) <= 100),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  payment_id uuid references public.payments(id),
  review_note text,
  reviewed_by uuid references public.profiles(id),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'approved') = (payment_id is not null))
);
create trigger trg_upi_payment_claims_updated before update on public.upi_payment_claims
  for each row execute function public.set_updated_at();
-- The same UTR can't be claimed twice (unless an earlier claim was rejected).
create unique index upi_payment_claims_utr_uniq on public.upi_payment_claims (institute_id, utr) where status <> 'rejected';
create index upi_payment_claims_inst_idx on public.upi_payment_claims (institute_id, status, created_at desc);
create index upi_payment_claims_student_idx on public.upi_payment_claims (student_id, created_at desc);

-- Parents create claims through the public pay page (the API inserts as owner); admins only review them.
alter table public.upi_payment_claims enable row level security;
create policy tenant_isolation on public.upi_payment_claims for all to app_api
  using (institute_id = (select public.auth_institute_id()))
  with check (institute_id = (select public.auth_institute_id()));
revoke insert, delete on public.upi_payment_claims from app_api;
grant select, update on public.upi_payment_claims to app_api;
