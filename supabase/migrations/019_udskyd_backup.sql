-- =====================================================================
-- Områdets Bødekasse – backup-påmindelsen kan udskydes (Tims ønske 9/12-2026)
-- Næste påmindelse styres af bk.settings.export_next_at:
--   * hent regneark  -> næste om 14 dage
--   * udskyd         -> næste om 1, 7 eller 14 dage (admin vælger i Styring > Regneark)
--   * påmindelse sendt og ignoreret -> igen om 7 dage
-- =====================================================================

alter table bk.settings add column if not exists export_next_at timestamptz;
-- Hidtil kom første påmindelse først 14 dage efter opsætningen. Nu: med det samme, hvis der aldrig er hentet.
update bk.settings set export_next_at = coalesce(last_export_at + interval '14 days', now()) where id = 1 and export_next_at is null;

create or replace function public.mark_export() returns timestamptz
language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  if not me.is_admin then
    perform bk.fail('Kun admin kan hente regneark.');
  end if;
  update bk.settings set last_export_at = now(), export_next_at = now() + interval '14 days' where id = 1;
  return now();
end
$$;

create or replace function public.snooze_export(p_days integer) returns timestamptz
language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
  v  timestamptz;
begin
  if not me.is_admin then
    perform bk.fail('Kun admin kan udskyde påmindelsen.');
  end if;
  if p_days is null or p_days < 1 or p_days > 60 then
    perform bk.fail('Vælg mellem 1 og 60 dage.');
  end if;
  update bk.settings set export_next_at = now() + make_interval(days => p_days) where id = 1
  returning export_next_at into v;
  return v;
end
$$;

create or replace function bk.run_export_reminder() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  s        bk.settings;
  v_admins uuid[];
begin
  perform pg_advisory_xact_lock(424246);
  select * into s from bk.settings where id = 1;
  if coalesce(s.export_next_at, '-infinity'::timestamptz) > now() then
    return 0;
  end if;
  select coalesce(array_agg(p.id), '{}') into v_admins from bk.profiles p where p.active and p.is_admin;
  perform bk.notify_kind('backup', v_admins, 'Tid til backup',
    case when s.last_export_at is null then 'Du har ikke hentet regnearket endnu.'
         else 'Det er ' || (bk.today() - (s.last_export_at at time zone 'Europe/Copenhagen')::date)
              || ' dage siden, du hentede regnearket.' end
    || ' Tryk her, og hent "Alle bøder" og "Alle betalinger".', '#styring-regneark', 'backup');
  update bk.settings set export_reminded_at = now(), export_next_at = now() + interval '7 days' where id = 1;
  return coalesce(array_length(v_admins, 1), 0);
end
$$;

-- app_state som i 017, nu også med export_next_at til admin.
create or replace function public.app_state()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  me       bk.profiles := bk.me();
  v_admin  boolean := me.is_admin;
  v_coun   boolean := bk.can_council(me);
  v_cash   boolean := bk.can_cash(me);
  s        bk.settings;
  res      jsonb;
begin
  select * into s from bk.settings where id = 1;

  with paid_alloc as (
    -- Betalinger fordeles på de ældste godkendte bøder først.
    select a.id,
           greatest(0, least(a.amount, coalesce(pt.total, 0) - (a.cum - a.amount)))::int as paid_amount
    from (select f.id, f.recipient_id, f.amount,
                 sum(f.amount) over (partition by f.recipient_id
                                     order by f.decided_at, f.id) as cum
          from bk.fines f where f.status = 'approved') a
    left join (select x.user_id, sum(x.amount) as total from bk.payments x
               where x.status = 'confirmed' group by x.user_id) pt on pt.user_id = a.recipient_id
  ),
  bal as (
    select p.id,
      coalesce((select sum(f.amount) from bk.fines f
                where f.recipient_id = p.id and f.status = 'approved'), 0)::int as fined,
      coalesce((select sum(x.amount) from bk.payments x
                where x.user_id = p.id and x.status = 'confirmed'), 0)::int as paid,
      coalesce((select sum(x.amount) from bk.payments x
                where x.user_id = p.id and x.status = 'reported'), 0)::int as reported
    from bk.profiles p
  )
  select jsonb_build_object(
    'today', bk.today(),
    'me', jsonb_build_object(
      'id', me.id, 'name', me.name, 'email', me.email,
      'is_admin', me.is_admin, 'is_council', me.is_council, 'is_cashier', me.is_cashier,
      'is_elder', me.is_elder,
      'area_id', me.area_id,
      'can_council', v_coun, 'can_cash', v_cash, 'can_elder', me.is_admin or me.is_elder,
      'must_change_password', me.must_change_password,
      'removed_seen_at', case when v_admin then me.removed_seen_at end),
    'settings', jsonb_build_object(
      'box', s.mobilepay_box, 'link', s.mobilepay_link, 'pay_note', s.pay_note,
      'allow_self_fine', s.allow_self_fine,
      'late_fee_enabled', s.late_fee_enabled, 'late_fee_type_id', s.late_fee_type_id,
      'artig_enabled', s.artig_enabled, 'artig_type_id', s.artig_type_id,
      'invite_code', case when v_admin then s.invite_code end,
      'last_export_at', case when v_admin then s.last_export_at end,
      'export_next_at', case when v_admin then s.export_next_at end),
    'late_fee_runs', case when v_admin then (
      select coalesce(jsonb_agg(jsonb_build_object('month', l.month, 'at', l.at, 'fined', l.fined,
                                                   'total', l.total, 'by_id', l.by_id)
                                order by l.month desc), '[]'::jsonb)
      from (select * from bk.late_fee_runs order by month desc limit 12) l) end,
    'artig_runs', case when v_admin then (
      select coalesce(jsonb_agg(jsonb_build_object('month', l.month, 'at', l.at, 'fined', l.fined,
                                                   'total', l.total, 'by_id', l.by_id)
                                order by l.month desc), '[]'::jsonb)
      from (select * from bk.artig_runs order by month desc limit 12) l) end,
    'people', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', p.id, 'name', p.name, 'active', p.active, 'area_id', p.area_id,
          'is_admin', p.is_admin, 'is_council', p.is_council, 'is_cashier', p.is_cashier,
          'is_elder', p.is_elder,
          'email', case when v_admin then p.email end,
          'created_at', p.created_at,
          'fined',    b.fined,
          'paid',     b.paid,
          'reported', b.reported,
          'balance',  b.fined - b.paid
        ) order by lower(p.name)), '[]'::jsonb)
      from bk.profiles p join bal b on b.id = p.id),
    'areas', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', a.id, 'name', a.name, 'active', a.active, 'sort', a.sort,
          'used', exists (select 1 from bk.profiles p where p.area_id = a.id)
        ) order by a.sort, lower(a.name)), '[]'::jsonb)
      from bk.areas a where a.active or v_admin),
    'fine_types', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', t.id, 'title', t.title, 'description', t.description, 'amount', t.amount,
          'active', t.active, 'is_example', t.is_example, 'sort', t.sort,
          'used', exists (select 1 from bk.fines f where f.fine_type_id = t.id)
        ) order by t.sort, lower(t.title)), '[]'::jsonb)
      from bk.fine_types t where t.active or v_admin),
    'fines', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', f.id, 'fine_type_id', f.fine_type_id, 'title', f.title,
          'base_amount', f.base_amount, 'quantity', f.quantity, 'amount', f.amount,
          'paid_amount', pa.paid_amount,
          'recipient_id', f.recipient_id, 'proposer_id', f.proposer_id,
          'reason', f.reason, 'happened_on', f.happened_on, 'status', f.status,
          'decided_by', f.decided_by, 'decided_at', f.decided_at,
          'decision_note', f.decision_note, 'created_at', f.created_at
        ) order by f.created_at desc), '[]'::jsonb)
      from bk.fines f left join paid_alloc pa on pa.id = f.id),
    'payments', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', x.id, 'user_id', x.user_id, 'amount', x.amount, 'method', x.method,
          'status', x.status, 'note', x.note, 'created_by', x.created_by,
          'created_at', x.created_at, 'handled_by', x.handled_by,
          'handled_at', x.handled_at, 'handled_note', x.handled_note
        ) order by x.created_at desc), '[]'::jsonb)
      from bk.payments x
      where v_cash or x.user_id = me.id),
    'objections', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', o.id, 'fine_id', o.fine_id, 'user_id', o.user_id, 'reason', o.reason,
          'status', o.status, 'old_amount', o.old_amount, 'decided_by', o.decided_by,
          'decided_at', o.decided_at, 'decision_note', o.decision_note, 'created_at', o.created_at
        ) order by o.created_at desc), '[]'::jsonb)
      from bk.objections o),
    'comments', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', c.id, 'fine_id', c.fine_id, 'user_id', c.user_id, 'body', c.body,
          'created_at', c.created_at
        ) order by c.id), '[]'::jsonb)
      from bk.fine_comments c where not c.hidden),
    'reactions', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'fine_id', r.fine_id, 'user_id', r.user_id, 'emoji', r.emoji
        ) order by r.updated_at), '[]'::jsonb)
      from bk.reactions r where r.active),
    'events', case when v_admin then (
      select coalesce(jsonb_agg(jsonb_build_object('at', e.at, 'text', e.text)
                                order by e.id desc), '[]'::jsonb)
      from (select * from bk.events order by id desc limit 300) e) end
  ) into res;
  return res;
end
$$;
