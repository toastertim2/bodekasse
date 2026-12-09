-- =====================================================================
-- Områdets Bødekasse – Tims ønsker 9. december 2026 (eftermiddag)
--
--  1. Påmindelse hver 14. dag om at hente regnearket (backup), til admin.
--  2. Ny reaktion: 🤥 (den med den lange næse).
--  3. Giveren kan rette en bøde, der venter på bøderådet (antal, beløb, tekst, dato).
--  4. Månedens opgørelse d. 1. kl. 9: månedens bødekonge og hvad kassen fik ind.
--  5. Live-opdatering: appen får et lille signal, når noget ændrer sig,
--     og henter så de nye data (signalet indeholder ingen data).
-- =====================================================================

alter table bk.settings add column if not exists last_export_at timestamptz;
alter table bk.settings add column if not exists export_reminded_at timestamptz;
alter table bk.settings add column if not exists summary_month date;
-- Første påmindelse kommer 14 dage efter i dag (eller efter sidste hentning).
update bk.settings set export_reminded_at = now() where id = 1 and export_reminded_at is null;
-- Opgørelsen for november er ikke relevant længere; den første kommer 1. januar.
update bk.settings set summary_month = date_trunc('month', bk.today())::date - interval '1 month'
where id = 1 and summary_month is null;

-- Nye slags beskeder: backup (kun admin) og opgoerelse (alle). Begge er slået til fra start.
create or replace function bk.push_defaults() returns jsonb
language sql immutable set search_path = '' as $$
  select '{"boede": true, "indsigelse": true, "paamindelse": true, "forslag": true, "kasse": true,
           "fjernet": true, "betaling": false, "kommentar": false, "givet": false,
           "backup": true, "opgoerelse": true}'::jsonb
$$;

-- ---------- 1. Backup-påmindelse ----------

-- Kaldes af appen, når admin henter et regneark.
create or replace function public.mark_export() returns timestamptz
language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  if not me.is_admin then
    perform bk.fail('Kun admin kan hente regneark.');
  end if;
  update bk.settings set last_export_at = now() where id = 1;
  return now();
end
$$;

-- Køres hver morgen. Sender en påmindelse til admin, når der er gået 14 dage
-- siden regnearket sidst blev hentet (og siden sidste påmindelse).
create or replace function bk.run_export_reminder() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  s        bk.settings;
  v_admins uuid[];
begin
  perform pg_advisory_xact_lock(424246);
  select * into s from bk.settings where id = 1;
  if greatest(coalesce(s.last_export_at, '-infinity'::timestamptz),
              coalesce(s.export_reminded_at, '-infinity'::timestamptz)) > now() - interval '14 days' then
    return 0;
  end if;
  select coalesce(array_agg(p.id), '{}') into v_admins from bk.profiles p where p.active and p.is_admin;
  perform bk.notify_kind('backup', v_admins, 'Tid til backup',
    case when s.last_export_at is null then 'Du har ikke hentet regnearket endnu.'
         else 'Det er ' || (bk.today() - (s.last_export_at at time zone 'Europe/Copenhagen')::date)
              || ' dage siden, du hentede regnearket.' end
    || ' Tryk her, og hent "Alle bøder" og "Alle betalinger".', '#styring-regneark', 'backup');
  update bk.settings set export_reminded_at = now() where id = 1;
  return coalesce(array_length(v_admins, 1), 0);
end
$$;

-- ---------- 2. Ny reaktion 🤥 ----------

create or replace function public.react_fine(p_fine bigint, p_emoji text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me      bk.profiles := bk.me();
  v_emoji text := nullif(trim(coalesce(p_emoji, '')), '');
begin
  if not exists (select 1 from bk.fines where id = p_fine) then
    perform bk.fail('Bøden findes ikke.');
  end if;
  if v_emoji is not null and v_emoji <> all (array['😂', '👍', '👎', '🔥', '😮', '🤡', '🤥']) then
    perform bk.fail('Den reaktion findes ikke.');
  end if;
  insert into bk.fine_reactions as r (fine_id, user_id, emoji, updated_at)
  values (p_fine, me.id, v_emoji, now())
  on conflict (fine_id, user_id) do update
    set emoji = case when r.emoji is not distinct from excluded.emoji then null else excluded.emoji end,
        updated_at = now();
end
$$;

-- ---------- 3. Ret en bøde, der venter ----------

create or replace function public.edit_fine(p_id bigint, p_quantity integer, p_amount integer,
                                            p_reason text, p_date date)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me       bk.profiles := bk.me();
  f        bk.fines;
  v_reason text := trim(coalesce(p_reason, ''));
  v_date   date;
  v_change text[] := '{}';
begin
  select * into f from bk.fines where id = p_id for update;
  if f.id is null then
    perform bk.fail('Bøden findes ikke.');
  end if;
  if f.proposer_id is distinct from me.id then
    perform bk.fail('Kun den, der gav bøden, kan rette den.');
  end if;
  if f.status <> 'pending' then
    perform bk.fail('Bøden er allerede behandlet af bøderådet og kan ikke rettes.');
  end if;
  v_date := coalesce(p_date, f.happened_on);
  if p_quantity is null or p_quantity < 1 or p_quantity > 999 then
    perform bk.fail('Antal skal være mellem 1 og 999.');
  end if;
  if p_amount is null or p_amount < 1 or p_amount > 10000 then
    perform bk.fail('Beløbet skal være mellem 1 og 10.000 kr.');
  end if;
  if char_length(v_reason) > 500 then
    perform bk.fail('Begrundelsen må højst være 500 tegn.');
  end if;
  if v_date > bk.today() then
    perform bk.fail('Datoen kan ikke ligge i fremtiden.');
  end if;
  if v_date < bk.today() - 365 then
    perform bk.fail('Datoen må højst være et år gammel.');
  end if;
  if p_amount <> f.amount or p_quantity <> f.quantity then
    v_change := v_change || ('beløb ' || bk.kr(f.amount) || ' til ' || bk.kr(p_amount));
  end if;
  if v_reason is distinct from coalesce(f.reason, '') then v_change := v_change || 'teksten'::text; end if;
  if v_date is distinct from f.happened_on then v_change := v_change || 'datoen'::text; end if;
  if cardinality(v_change) = 0 then
    return;
  end if;
  update bk.fines set quantity = p_quantity, amount = p_amount, reason = v_reason, happened_on = v_date
  where id = f.id;
  perform bk.log(me.id, me.name || ' rettede bøde #' || f.id || ' til ' || bk.name_of(f.recipient_id)
    || ' (' || f.title || '): ' || array_to_string(v_change, ', ')
    || case when right(array_to_string(v_change, ', '), 1) = '.' then '' else '.' end);
end
$$;

-- ---------- 4. Månedens opgørelse d. 1. ----------

create or replace function bk.run_monthly_summary() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  s        bk.settings;
  v_month  date := (date_trunc('month', bk.today()) - interval '1 month')::date;
  v_end    date := date_trunc('month', bk.today())::date;
  v_mname  text;
  v_king   record;
  v_fined  integer;
  v_nfines integer;
  v_in     integer;
  v_users  uuid[];
  v_body   text;
begin
  perform pg_advisory_xact_lock(424247);
  select * into s from bk.settings where id = 1;
  if s.summary_month is not null and s.summary_month >= v_month then
    return 0;
  end if;
  v_mname := (array['januar','februar','marts','april','maj','juni','juli','august','september',
                    'oktober','november','december'])[extract(month from v_month)::int];
  -- Samme regel som ranglisten i appen: godkendte bøder, efter hvornår de blev givet.
  select f.recipient_id as id, count(*)::int as n, sum(f.amount)::int as total into v_king
  from bk.fines f
  where f.status = 'approved'
    and (f.created_at at time zone 'Europe/Copenhagen')::date >= v_month
    and (f.created_at at time zone 'Europe/Copenhagen')::date < v_end
  group by f.recipient_id
  order by sum(f.amount) desc, count(*) desc
  limit 1;
  select count(*)::int, coalesce(sum(f.amount), 0)::int into v_nfines, v_fined
  from bk.fines f
  where f.status = 'approved'
    and (f.created_at at time zone 'Europe/Copenhagen')::date >= v_month
    and (f.created_at at time zone 'Europe/Copenhagen')::date < v_end;
  select coalesce(sum(x.amount), 0)::int into v_in
  from bk.payments x
  where x.status = 'confirmed'
    and (coalesce(x.handled_at, x.created_at) at time zone 'Europe/Copenhagen')::date >= v_month
    and (coalesce(x.handled_at, x.created_at) at time zone 'Europe/Copenhagen')::date < v_end;

  if v_king.id is null then
    v_body := 'Ingen bøder i ' || v_mname || '. Kassen fik ' || bk.kr(v_in) || ' ind.';
  else
    v_body := 'Månedens bødekonge: ' || bk.name_of(v_king.id) || ' med ' || bk.kr(v_king.total)
      || ' Der blev givet ' || v_nfines || case when v_nfines = 1 then ' bøde' else ' bøder' end
      || ' for i alt ' || bk.kr(v_fined) || ', og kassen fik ' || bk.kr(v_in) || ' ind.';
  end if;
  select coalesce(array_agg(p.id), '{}') into v_users from bk.profiles p where p.active;
  perform bk.notify_kind('opgoerelse', v_users, 'Sådan gik ' || v_mname, v_body, '#saldo-rangliste', 'opgoerelse');
  update bk.settings set summary_month = v_month where id = 1;
  perform bk.log(null, 'Områdets Bødekasse sendte opgørelsen for ' || v_mname || ': ' || v_body);
  return coalesce(array_length(v_users, 1), 0);
end
$$;

-- ---------- 5. Live-opdatering ----------
-- Et signal uden indhold på den private kanal "bk-live", når bøder, betalinger,
-- kommentarer, reaktioner eller indsigelser ændrer sig. Kun brugere, der er logget ind, kan lytte.

create or replace function bk.live_ping() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  begin
    perform realtime.send('{}'::jsonb, 'change', 'bk-live', true);
  exception when others then
    null; -- uden Realtime (fx i testdatabasen) sker der bare ingenting
  end;
  return null;
end
$$;

create or replace trigger bk_live_fines after insert or update on bk.fines
  for each statement execute function bk.live_ping();
create or replace trigger bk_live_payments after insert or update on bk.payments
  for each statement execute function bk.live_ping();
create or replace trigger bk_live_comments after insert or update on bk.fine_comments
  for each statement execute function bk.live_ping();
create or replace trigger bk_live_reactions after insert or update on bk.fine_reactions
  for each statement execute function bk.live_ping();
create or replace trigger bk_live_objections after insert or update on bk.objections
  for each statement execute function bk.live_ping();

-- ---------- app_state: med tidspunkt for sidste backup (kun admin) ----------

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
      'last_export_at', case when v_admin then s.last_export_at end),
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
      from bk.fine_reactions r where r.emoji is not null),
    'events', case when v_admin then (
      select coalesce(jsonb_agg(jsonb_build_object('at', e.at, 'text', e.text)
                                order by e.id desc), '[]'::jsonb)
      from (select * from bk.events order by id desc limit 300) e) end
  ) into res;
  return res;
end
$$;


-- ---------- Tidsplan og Realtime (kun i Supabase) ----------

do $$
begin
  perform cron.schedule('bk-backup-paamindelse', '0 8 * * *', 'select bk.run_export_reminder()');
  perform cron.schedule('bk-opgoerelse', '0 8 1 * *', 'select bk.run_monthly_summary()');
exception when others then
  raise warning 'Tidsplanen kunne ikke oprettes: %', sqlerrm;
end
$$;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'realtime' and tablename = 'messages'
                 and policyname = 'bk_live_lyt') then
    execute $p$create policy bk_live_lyt on realtime.messages for select to authenticated
             using (realtime.topic() = 'bk-live' and extension = 'broadcast')$p$;
  end if;
exception when others then
  raise warning 'Realtime-reglen kunne ikke oprettes: %', sqlerrm;
end
$$;

-- Rettighederne ligger i 015b_rettigheder.sql (køres i Supabase SQL Editor).
