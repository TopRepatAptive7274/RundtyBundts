-- Private email-link approval for catering orders. Requires the two previous
-- migrations. Safe to run more than once. RLS stays enabled.
alter table public.orders
  add column if not exists approval_expires_at timestamptz,
  add column if not exists approval_token_hash text,
  add column if not exists approval_used_at timestamptz,
  add column if not exists approved_total_cents integer,
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_via text;

do $$
declare
  existing text;
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_approval_token_hash_check'
                 and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_approval_token_hash_check
      check (approval_token_hash is null or approval_token_hash ~ '^[0-9a-f]{64}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_approved_total_cents_check'
                 and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_approved_total_cents_check
      check (approved_total_cents is null or approved_total_cents between 1 and 99999999);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_reviewed_via_check'
                 and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_reviewed_via_check
      check (reviewed_via is null or reviewed_via = 'email_link');
  end if;

  -- If an existing status check does not yet allow 'Approved', extend it
  -- without removing any status it already allows.
  select pg_get_constraintdef(oid) into existing
  from pg_constraint
  where conname = 'orders_status_check' and conrelid = 'public.orders'::regclass;
  if existing is not null and position('''Approved''' in existing) = 0 then
    alter table public.orders drop constraint orders_status_check;
    execute format(
      'alter table public.orders add constraint orders_status_check check ((%s) or status = %L)',
      substring(existing from '^CHECK \((.*)\)$'), 'Approved');
  end if;
end $$;

-- Preview: returns the order only for a valid, unexpired, unused link.
create or replace function public.get_catering_order_for_review(
  p_order_id text, p_token_hash text
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  o public.orders%rowtype;
begin
  select * into o from public.orders
  where id::text = lower(p_order_id) and category = 'catering';
  if not found or o.approval_token_hash is null
     or o.approval_token_hash <> p_token_hash then
    return null;
  end if;
  if o.approval_used_at is not null or o.status <> 'Awaiting Approval' then
    return jsonb_build_object('outcome', 'already_reviewed');
  end if;
  if o.approval_expires_at is null or o.approval_expires_at <= now() then
    return null;
  end if;
  return jsonb_build_object(
    'order_number', o.order_number, 'status', o.status,
    'customer_name', o.customer_name, 'customer_email', o.customer_email,
    'event_date', o.event_date, 'event_location', o.event_location,
    'package_name', o.package_name, 'cake_size', o.cake_size,
    'quantity', o.quantity, 'flavors', o.flavors, 'notes', o.notes,
    'approval_expires_at', o.approval_expires_at
  );
end;
$$;

-- Approve: locks the order, verifies the link, records the quote and
-- consumes the link in one transaction. Repeating the same quote returns the
-- existing receipt; a different quote never overwrites it.
create or replace function public.approve_catering_order(
  p_order_id text, p_token_hash text, p_total_cents integer
) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  o public.orders%rowtype;
begin
  if p_total_cents is null or p_total_cents < 1 or p_total_cents > 99999999 then
    return null;
  end if;
  select * into o from public.orders
  where id::text = lower(p_order_id) and category = 'catering'
  for update;
  if not found or o.approval_token_hash is null
     or o.approval_token_hash <> p_token_hash then
    return null;
  end if;
  if o.approval_used_at is not null or o.status <> 'Awaiting Approval' then
    if o.status = 'Approved' and o.reviewed_via = 'email_link'
       and o.approved_total_cents = p_total_cents then
      return jsonb_build_object(
        'order_number', o.order_number, 'status', o.status,
        'approved_total_cents', o.approved_total_cents, 'already_approved', true);
    end if;
    return jsonb_build_object('outcome', 'already_reviewed');
  end if;
  if o.approval_expires_at is null or o.approval_expires_at <= now() then
    return null;
  end if;
  update public.orders
  set status = 'Approved', approved_total_cents = p_total_cents,
      approval_used_at = now(), reviewed_at = now(), reviewed_via = 'email_link'
  where id = o.id
  returning * into o;
  return jsonb_build_object(
    'order_number', o.order_number, 'status', o.status,
    'approved_total_cents', o.approved_total_cents, 'already_approved', false);
end;
$$;

revoke all on function public.get_catering_order_for_review(text, text) from public, anon, authenticated;
revoke all on function public.approve_catering_order(text, text, integer) from public, anon, authenticated;
grant execute on function public.get_catering_order_for_review(text, text) to service_role;
grant execute on function public.approve_catering_order(text, text, integer) to service_role;

-- The notification step initializes each order's link once.
grant update (approval_expires_at, approval_token_hash) on table public.orders to service_role;

notify pgrst, 'reload schema';
