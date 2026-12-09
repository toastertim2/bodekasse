-- =====================================================================
-- Områdets Bødekasse – Tims valg 9/12-2026 kl. 22.18:
--   1  Fortryd en bøde lige efter, man har givet den
--   4  Afstemning af kassen (kassereren)
--   9  Ugens bøde (flest reaktioner) – push hver mandag kl. 9
--   10 Streaks: bødefri i X dage, og besked når en lang streak bliver brudt
-- =====================================================================

alter table bk.fines    add column if not exists undone boolean not null default false;
alter table bk.settings add column if not exists box_count_amount integer;
alter table bk.settings add column if not exists box_count_at timestamptz;
alter table bk.settings add column if not exists box_count_by uuid;
alter table bk.settings add column if not exists weekly_sent date;

create or replace function bk.push_defaults() returns jsonb
language sql immutable set search_path = '' as $$
  select '{"boede": true, "indsigelse": true, "paamindelse": true, "forslag": true, "kasse": true,
           "fjernet": true, "betaling": false, "kommentar": false, "givet": false,
           "backup": true, "opgoerelse": true, "naevnt": true, "reaktion": false,
           "ugens": true, "streak": true}'::jsonb
$$;

-- ---------- 1. Fortryd ----------
-- Giveren kan fortryde sine egne bøder i op til 30 sekunder. De forsvinder helt fra appen
-- (status trukket tilbage + undone), og beskeder, der ikke er sendt endnu, stoppes.
create or replace function public.undo_fines(p_ids bigint[]) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  me  bk.profiles := bk.me();
  n   integer;
  ids bigint[];
begin
  with u as (
    update bk.fines f set status = 'withdrawn', undone = true, decided_by = me.id, decided_at = now()
     where f.id = any (coalesce(p_ids, '{}')) and f.proposer_id = me.id and not f.undone
       and f.status in ('pending', 'approved') and f.created_at > now() - interval '30 seconds'
    returning f.id)
  select coalesce(array_agg(id), '{}') into ids from u;
  n := cardinality(ids);
  if n = 0 then
    perform bk.fail('Bøden kan ikke fortrydes længere.');
  end if;
  update bk.push_queue set sent_at = now(), result = 'fortrudt'
   where sent_at is null and tag in (select t || i from unnest(ids) i, unnest(array['boede-', 'forslag-', 'streak-']) t);
  perform bk.log(me.id, me.name || ' fortrød ' || case when n = 1 then 'bøde #' || ids[1] else n || ' bøder' end || ' lige efter at have givet den.');
  return n;
end
$$;

-- ---------- 4. Afstemning af kassen ----------
create or replace function public.save_box_count(p_amount integer) returns timestamptz
language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  if not bk.can_cash(me) then
    perform bk.fail('Kun kassereren kan afstemme kassen.');
  end if;
  if p_amount is null or p_amount < 0 or p_amount > 10000000 then
    perform bk.fail('Skriv beløbet i kr.');
  end if;
  update bk.settings set box_count_amount = p_amount, box_count_at = now(), box_count_by = me.id where id = 1;
  perform bk.log(me.id, me.name || ' afstemte kassen: ' || bk.kr(p_amount) || ' i MobilePay Box.');
  return now();
end
$$;

-- "Godkend alle": når beløbet i MobilePay Box passer med de bekræftede + de meldte betalinger,
-- kan kassereren bekræfte alle de meldte på én gang (alt eller intet, samme regler som én ad gangen).
create or replace function public.confirm_payments(p_ids bigint[]) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  i bigint;
  n integer := 0;
begin
  if coalesce(cardinality(p_ids), 0) = 0 then
    perform bk.fail('Der er ingen betalinger at bekræfte.');
  end if;
  foreach i in array p_ids loop
    perform public.handle_payment(i, true, null, 'Bekræftet samlet: kassen stemmer');
    n := n + 1;
  end loop;
  return n;
end
$$;

-- ---------- 9. Ugens bøde ----------
-- Godkendt bøde givet i ugen (mandag-søndag, dansk tid) med flest reaktioner. Lige: flest kommentarer, så den første.
create or replace function bk.week_top(p_start date)
returns table (fine_id bigint, reactions integer)
language sql stable set search_path = '' as $$
  select f.id, (select count(*) from bk.reactions r where r.fine_id = f.id and r.active)::int as n
  from bk.fines f
  where f.status = 'approved' and not f.undone
    and (f.created_at at time zone 'Europe/Copenhagen')::date >= p_start
    and (f.created_at at time zone 'Europe/Copenhagen')::date < p_start + 7
  order by 2 desc,
           (select count(*) from bk.fine_comments c where c.fine_id = f.id and not c.hidden) desc,
           f.created_at
  limit 1
$$;

create or replace function bk.run_weekly_fine() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_start date := (date_trunc('week', bk.today()::timestamp))::date - 7;
  t       record;
  f       bk.fines;
  v_all   uuid[];
begin
  perform pg_advisory_xact_lock(424247);
  if (select weekly_sent from bk.settings where id = 1) >= v_start then
    return 0;
  end if;
  update bk.settings set weekly_sent = v_start where id = 1;
  select * into t from bk.week_top(v_start);
  if t.fine_id is null or t.reactions = 0 then
    return 0;
  end if;
  select * into f from bk.fines where id = t.fine_id;
  select coalesce(array_agg(p.id), '{}') into v_all from bk.profiles p where p.active;
  perform bk.notify_kind('ugens', v_all, 'Ugens bøde 🏆',
    bk.name_of(f.recipient_id) || ' fik "' || f.title || '" og fik ' || t.reactions
    || case when t.reactions = 1 then ' reaktion.' else ' reaktioner.' end,
    '#boede-' || f.id, 'ugens');
  return coalesce(array_length(v_all, 1), 0);
end
$$;

-- ---------- 10. Streaks ----------
-- Bødefri = dage siden ens seneste godkendte bøde fra en kollega (automatiske bøder tæller ikke),
-- eller siden man blev oprettet. Bliver en streak på mindst 14 dage brudt, får alle andre besked.
create or replace function bk.push_on_streak() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_since timestamptz;
  v_days  integer;
begin
  if new.status <> 'approved' or new.proposer_id is null or new.undone
     or (tg_op = 'UPDATE' and old.status = 'approved') then
    return null;
  end if;
  select greatest(p.created_at, coalesce((select max(f.created_at) from bk.fines f
           where f.recipient_id = new.recipient_id and f.id <> new.id and f.status = 'approved'
             and f.proposer_id is not null and not f.undone), '-infinity'::timestamptz))
    into v_since from bk.profiles p where p.id = new.recipient_id;
  v_days := (new.created_at at time zone 'Europe/Copenhagen')::date - (v_since at time zone 'Europe/Copenhagen')::date;
  if v_days >= 14 then
    perform bk.notify_kind('streak', array(select p.id from bk.profiles p where p.active and p.id <> new.recipient_id),
      'Streak brudt 💥', bk.name_of(new.recipient_id) || ' var bødefri i ' || v_days || ' dage, men fik nu "' || new.title || '".',
      '#boede-' || new.id, 'streak-' || new.id);
  end if;
  return null;
exception when others then
  raise warning 'Push om streak fejlede: %', sqlerrm;
  return null;
end
$$;

create or replace trigger push_on_streak after insert or update of status on bk.fines
  for each row execute function bk.push_on_streak();

do $$
begin
  perform cron.schedule('bk-ugens-boede', '0 8 * * 1', 'select bk.run_weekly_fine()');
exception when others then
  raise warning 'Tidsplanen kunne ikke oprettes: %', sqlerrm;
end
$$;

-- app_state som i 021, nu uden fortrudte bøder og med kassens afstemning til kassereren.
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
          from bk.fines f where f.status = 'approved'
            and not exists (select 1 from bk.objections o where o.fine_id = f.id and o.status = 'pending')) a
    left join (select x.user_id, sum(x.amount) as total from bk.payments x
               where x.status = 'confirmed' group by x.user_id) pt on pt.user_id = a.recipient_id
  ),
  bal as (
    select p.id,
      coalesce((select sum(f.amount) from bk.fines f
                where f.recipient_id = p.id and f.status = 'approved'
                  and not exists (select 1 from bk.objections o where o.fine_id = f.id and o.status = 'pending')), 0)::int as fined,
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
      'export_next_at', case when v_admin then s.export_next_at end,
      'box_count_amount', case when v_cash then s.box_count_amount end,
      'box_count_at', case when v_cash then s.box_count_at end,
      'box_count_by', case when v_cash then s.box_count_by end),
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
      from bk.fines f left join paid_alloc pa on pa.id = f.id where not f.undone),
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
