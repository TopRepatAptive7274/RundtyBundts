-- Adds a client-generated submission ID so a retried catering submission
-- cannot create a duplicate order. Safe to run more than once.
alter table public.orders add column if not exists submission_id uuid;

-- A plain (non-partial) unique index is required for PostgREST's
-- on_conflict=submission_id upsert. Existing rows keep NULL, which is allowed.
create unique index if not exists orders_submission_id_key
  on public.orders (submission_id);

-- Backend access only. Row-level security stays enabled and the public
-- roles keep no direct access to orders.
alter table public.orders enable row level security;
revoke all on table public.orders from anon, authenticated;
grant select, insert on table public.orders to service_role;
grant usage, select on all sequences in schema public to service_role;

notify pgrst, 'reload schema';
