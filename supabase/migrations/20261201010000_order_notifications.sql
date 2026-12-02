-- Tracks Cooper's email notification for each order. Requires
-- 20261201000000_add_submission_id.sql. Safe to run more than once.
alter table public.orders
  add column if not exists notification_status text not null default 'pending',
  add column if not exists notification_first_attempted_at timestamptz,
  add column if not exists notification_attempted_at timestamptz,
  add column if not exists notification_attempt_id uuid,
  add column if not exists notification_sent_at timestamptz,
  add column if not exists notification_email_id text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'orders_notification_status_check'
      and conrelid = 'public.orders'::regclass
  ) then
    alter table public.orders add constraint orders_notification_status_check
      check (notification_status in ('pending', 'sending', 'failed', 'sent'));
  end if;
end $$;

-- The backend may update only the notification tracking columns.
alter table public.orders enable row level security;
revoke all on table public.orders from anon, authenticated;
grant select, insert on table public.orders to service_role;
grant usage, select on all sequences in schema public to service_role;
grant update (
  notification_status, notification_first_attempted_at,
  notification_attempted_at, notification_attempt_id,
  notification_sent_at, notification_email_id
) on table public.orders to service_role;

notify pgrst, 'reload schema';
