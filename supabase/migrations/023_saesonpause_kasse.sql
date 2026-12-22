-- =====================================================================
-- Områdets Bødekasse – Tims valg fra gennemgangen 22/12-2026 (v1.15.0):
--   1  Sæsonpause: ingen automatiske bøder, påmindelser, opgørelser eller backup-beskeder,
--      før administratoren starter sæsonen. Artigbøden gælder kun hele måneder.
--   8  En fortrudt bøde kan sendes igen med det samme
--   9  Afstemningen af kassen husker tallene fra dengang, der blev talt
-- Resten af v1.15.0 ligger i appen.
-- =====================================================================

alter table bk.settings add column if not exists season_paused boolean not null default false;
alter table bk.settings add column if not exists season_paused_at timestamptz;
alter table bk.settings add column if not exists season_start date;               -- dagen, hvor seneste pause sluttede
alter table bk.settings add column if not exists box_count_confirmed integer;     -- bekræftet via MobilePay, da der blev talt
alter table bk.settings add column if not exists box_count_reported integer;      -- meldt, men ikke bekræftet, da der blev talt

-- ---------- 1. Sæsonpause ----------
create or replace function public.admin_set_season(p_paused boolean) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  s  bk.settings;
begin
  if p_paused is null then
    perform bk.fail('Vælg, om sæsonen er i gang eller på pause.');
  end if;
  select * into s from bk.settings where id = 1 for update;
  if s.season_paused = p_paused then
    return;
  end if;
  if p_paused then
    update bk.settings set season_paused = true, season_paused_at = now(), updated_at = now() where id = 1;
    perform bk.log(me.id, me.name || ' slog sæsonpausen til.');
  else
    -- Slås pausen fra samme dag, som den blev slået til (et fejltryk), begynder der ikke en ny sæson.
    update bk.settings
       set season_paused = false, updated_at = now(),
           season_start = case when (s.season_paused_at at time zone 'Europe/Copenhagen')::date = bk.today()
                               then s.season_start else bk.today() end
     where id = 1;
    perform bk.log(me.id, me.name || ' startede sæsonen.');
  end if;
end
$$;

-- Som i 009, men ikke i sæsonpausen.
create or replace function bk.run_late_fees(p_actor uuid default null) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  s       bk.settings;
  t       bk.fine_types;
  v_month date := date_trunc('month', bk.today())::date;
  v_label text;
  v_n     integer := 0;
  v_total integer := 0;
  r       record;
begin
  perform pg_advisory_xact_lock(424243);
  select * into s from bk.settings where id = 1;
  if not s.late_fee_enabled or s.season_paused then
    return 0;
  end if;
  if exists (select 1 from bk.late_fee_runs where month = v_month) then
    return 0;
  end if;
  select * into t from bk.fine_types where id = s.late_fee_type_id;
  if t.id is null or not t.active then
    perform bk.log(p_actor, 'Bøden for sen betaling blev ikke givet, fordi den valgte bøde mangler eller er arkiveret.');
    return 0;
  end if;
  v_label := extract(day from v_month)::int || '. '
    || (array['januar', 'februar', 'marts', 'april', 'maj', 'juni', 'juli', 'august',
              'september', 'oktober', 'november', 'december'])[extract(month from v_month)::int];
  for r in
    select p.id, b.owed
    from bk.profiles p
    cross join lateral (
      select (coalesce((select sum(f.amount) from bk.fines f
                        where f.recipient_id = p.id and f.status = 'approved'
                          and not exists (select 1 from bk.objections o
                                          where o.fine_id = f.id and o.status = 'pending')), 0)
            - coalesce((select sum(x.amount) from bk.payments x
                        where x.user_id = p.id and x.status in ('confirmed', 'reported')), 0))::int as owed
    ) b
    where p.active and b.owed > 0
    order by lower(p.name)
  loop
    insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id, proposer_id,
                          reason, happened_on, status, decided_at)
    values (t.id, t.title, t.amount, 1, t.amount, r.id, null,
            'Skyldte ' || bk.kr(r.owed) || ' den ' || v_label || '.', v_month, 'approved', now());
    v_n := v_n + 1;
    v_total := v_total + t.amount;
  end loop;
  insert into bk.late_fee_runs (month, fined, total, by_id) values (v_month, v_n, v_total, p_actor);
  perform bk.log(p_actor,
    case when p_actor is null then 'Områdets Bødekasse' else bk.name_of(p_actor) end
    || case when v_n = 0 then ' tjekkede sen betaling den ' || v_label || ': ingen skyldte penge.'
            else ' gav ' || v_n || case when v_n = 1 then ' bøde' else ' bøder' end
                 || ' for sen betaling den ' || v_label || ' (' || bk.kr(v_total) || ' i alt).' end);
  return v_n;
end
$$;

-- Som i 007, men ikke i sæsonpausen, og kun for hele måneder.
create or replace function bk.run_artig_fees(p_actor uuid default null) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  s       bk.settings;
  t       bk.fine_types;
  v_now   date := date_trunc('month', bk.today())::date;          -- d. 1. i denne måned
  v_prev  date := (v_now - interval '1 month')::date;             -- måneden der kigges på
  v_start timestamptz := v_prev::timestamp at time zone 'Europe/Copenhagen';
  v_end   timestamptz := v_now::timestamp at time zone 'Europe/Copenhagen';
  v_label text;
  v_n     integer := 0;
  r       record;
begin
  perform pg_advisory_xact_lock(424244);
  select * into s from bk.settings where id = 1;
  if not s.artig_enabled or s.season_paused then
    return 0;
  end if;
  -- Kun måneder, hvor sæsonen har været i gang fra den 1.
  if s.season_start > v_prev then
    return 0;
  end if;
  if exists (select 1 from bk.artig_runs where month = v_prev) then
    return 0;
  end if;
  select * into t from bk.fine_types where id = s.artig_type_id;
  if t.id is null or not t.active then
    perform bk.log(p_actor, 'Artigbøden blev ikke givet, fordi den valgte bøde mangler eller er arkiveret.');
    return 0;
  end if;
  v_label := (array['januar', 'februar', 'marts', 'april', 'maj', 'juni', 'juli', 'august',
                    'september', 'oktober', 'november', 'december'])[extract(month from v_prev)::int];
  for r in
    select p.id
    from bk.profiles p
    where p.active
      and p.created_at < v_start   -- har været med hele måneden
      and not exists (
        select 1 from bk.fines f
        where f.recipient_id = p.id
          and f.proposer_id is not null
          and f.status in ('pending', 'approved')
          and f.created_at >= v_start and f.created_at < v_end)
    order by lower(p.name)
  loop
    insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id, proposer_id,
                          reason, happened_on, status, decided_at)
    values (t.id, t.title, t.amount, 1, t.amount, r.id, null,
            'Ingen bøder i ' || v_label || '. Alt for artig.', v_now, 'approved', now());
    v_n := v_n + 1;
  end loop;
  insert into bk.artig_runs (month, fined, total, by_id) values (v_prev, v_n, v_n * t.amount, p_actor);
  perform bk.log(p_actor,
    case when p_actor is null then 'Områdets Bødekasse' else bk.name_of(p_actor) end
    || case when v_n = 0 then ' tjekkede ' || t.title || ' for ' || v_label || ': ingen skulle have den.'
            else ' gav ' || t.title || ' til ' || v_n || case when v_n = 1 then ' person' else ' personer' end
                 || ' for ' || v_label || ' (' || bk.kr(v_n * t.amount) || ' i alt).' end);
  return v_n;
end
$$;

-- Som i 012, men ikke i sæsonpausen.
create or replace function bk.run_pay_reminder() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  s       bk.settings;
  t       bk.fine_types;
  v_next  date := bk.today() + 1;
  v_n     integer := 0;
  r       record;
begin
  if extract(day from v_next) <> 1 then
    return 0;
  end if;
  perform pg_advisory_xact_lock(424245);
  select * into s from bk.settings where id = 1;
  if not s.late_fee_enabled or s.season_paused or exists (select 1 from bk.reminder_runs where month = v_next) then
    return 0;
  end if;
  select * into t from bk.fine_types where id = s.late_fee_type_id;
  for r in
    select p.id, bk.late_owed(p.id) as owed from bk.profiles p
    where p.active and bk.late_owed(p.id) > 0
  loop
    perform bk.notify_kind('paamindelse', array[r.id], 'Husk at betale i dag',
      'I morgen d. 1. får alle, der skylder, '
      || case when t.id is null then 'bøden for sen betaling' else '"' || t.title || '" (' || bk.kr(t.amount) || ')' end
      || '. Du skylder ' || bk.kr(r.owed) || ' Betal i dag og tryk "Jeg har betalt" i appen.', '#hjem', 'paamindelse');
    v_n := v_n + 1;
  end loop;
  insert into bk.reminder_runs (month, sent) values (v_next, v_n);
  if v_n > 0 then
    perform bk.log(null, 'Områdets Bødekasse mindede ' || v_n
      || case when v_n = 1 then ' person' else ' personer' end
      || ' om at betale inden d. 1. (dem, der har notifikationer slået til, fik besked på telefonen).');
  end if;
  return v_n;
end
$$;

-- Som i 015, men ikke i sæsonpausen.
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
  -- Ingen opgørelse i pausen, eller for en måned, der sluttede, før sæsonen startede.
  if s.season_paused or s.season_start >= v_end then
    return 0;
  end if;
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

-- Som i 022, men ikke i sæsonpausen.
create or replace function bk.run_weekly_fine() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_start date := (date_trunc('week', bk.today()::timestamp))::date - 7;
  t       record;
  f       bk.fines;
  v_all   uuid[];
begin
  perform pg_advisory_xact_lock(424247);
  if (select season_paused or weekly_sent >= v_start from bk.settings where id = 1) then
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

-- Som i 019, men ikke i sæsonpausen.
create or replace function bk.run_export_reminder() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  s        bk.settings;
  v_admins uuid[];
begin
  perform pg_advisory_xact_lock(424246);
  select * into s from bk.settings where id = 1;
  if s.season_paused or coalesce(s.export_next_at, '-infinity'::timestamptz) > now() then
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

-- ---------- 8. Fortryd og send igen ----------
-- Som i 003, men bøder, der er fortrudt, trukket tilbage eller fjernet, tæller ikke som "præcis den samme".
create or replace function public.propose_fine(p_recipient uuid, p_type bigint, p_quantity integer,
                                               p_amount integer, p_reason text, p_date date default null,
                                               p_approve_now boolean default false)
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  me       bk.profiles := bk.me();
  r        bk.profiles;
  t        bk.fine_types;
  v_reason text := trim(coalesce(p_reason, ''));
  v_date   date := coalesce(p_date, bk.today());
  v_id     bigint;
begin
  select * into r from bk.profiles where id = p_recipient;
  if r.id is null or not r.active then
    perform bk.fail('Kollegaen findes ikke eller er deaktiveret.');
  end if;
  if r.id = me.id and not (select allow_self_fine from bk.settings where id = 1) then
    perform bk.fail('Du kan ikke give dig selv en bøde.');
  end if;
  select * into t from bk.fine_types where id = p_type;
  if t.id is null or not t.active then
    perform bk.fail('Bøden findes ikke på bødelisten.');
  end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > 999 then
    perform bk.fail('Antal skal være mellem 1 og 999.');
  end if;
  if p_amount is null or p_amount < 1 or p_amount > 10000 then
    perform bk.fail('Beløbet skal være mellem 1 og 10.000 kr.');
  end if;
  if coalesce(p_approve_now, false) and not bk.can_council(me) then
    perform bk.fail('Kun bøderådet kan godkende bøder.');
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
  if exists (select 1 from bk.fines f
             where f.proposer_id = me.id and f.recipient_id = r.id and f.fine_type_id = t.id
               and f.reason = v_reason and f.created_at > now() - interval '1 minute'
               and f.status in ('pending', 'approved')) then
    perform bk.fail('Du har lige givet præcis den samme bøde. Brug antal, hvis den skal gælde flere gange.');
  end if;
  if (select count(*) from bk.fines f
      where f.proposer_id = me.id and f.created_at > now() - interval '1 day') >= 30 then
    perform bk.fail('Du har foreslået 30 bøder det seneste døgn. Prøv igen senere.');
  end if;

  insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id,
                        proposer_id, reason, happened_on)
  values (t.id, t.title, t.amount, p_quantity, p_amount, r.id, me.id, v_reason, v_date)
  returning id into v_id;
  if coalesce(p_approve_now, false) then
    update bk.fines set status = 'approved', decided_by = me.id, decided_at = now() where id = v_id;
    perform bk.log(me.id, me.name || ' gav og godkendte bøde #' || v_id || ' til '
      || case when r.id = me.id then 'sig selv' else r.name end
      || ': ' || t.title || ' (' || bk.kr(p_amount) || ').');
  end if;
  return v_id;
end
$$;

-- ---------- 9. Afstemning af kassen ----------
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
  update bk.settings
     set box_count_amount = p_amount, box_count_at = now(), box_count_by = me.id,
         box_count_confirmed = (select coalesce(sum(x.amount), 0) from bk.payments x
                                where x.status = 'confirmed' and x.method = 'mobilepay'),
         box_count_reported  = (select coalesce(sum(x.amount), 0) from bk.payments x
                                where x.status = 'reported')
   where id = 1;
  perform bk.log(me.id, me.name || ' afstemte kassen: ' || bk.kr(p_amount) || ' i MobilePay Box.');
  return now();
end
$$;

-- app_state som i 022, nu med sæsonen til alle og tallene fra afstemningen til kassereren.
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
      'season_paused', s.season_paused, 'season_start', s.season_start,
      'invite_code', case when v_admin then s.invite_code end,
      'last_export_at', case when v_admin then s.last_export_at end,
      'export_next_at', case when v_admin then s.export_next_at end,
      'box_count_amount', case when v_cash then s.box_count_amount end,
      'box_count_at', case when v_cash then s.box_count_at end,
      'box_count_by', case when v_cash then s.box_count_by end,
      'box_count_confirmed', case when v_cash then s.box_count_confirmed end,
      'box_count_reported', case when v_cash then s.box_count_reported end),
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
