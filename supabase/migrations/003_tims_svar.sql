-- =====================================================================
-- Bødekassen – ændringer efter Tims svar 9. december 2026
--
-- 1. Begrundelsen på en bøde er valgfri.
-- 2. Bøderådet må godkende bøder til sig selv, også med det samme.
--    De må ikke afvise eller annullere dem eller sætte beløbet ned.
-- 3. Den 1. i måneden får alle, der skylder penge, automatisk bøden
--    "For sen betaling". Administratoren kan slå det fra og vælge bøden.
-- 4. Fjernede bøder skal dokumenteres: afvisning kræver nu en begrundelse
--    (annullering krævede det allerede).
-- =====================================================================

-- ---------- Tabeller ----------

alter table bk.fines drop constraint if exists fines_reason_check;
alter table bk.fines add constraint fines_reason_check check (char_length(reason) <= 500);

-- Automatiske bøder har ingen, der har givet dem.
alter table bk.fines alter column proposer_id drop not null;

alter table bk.settings
  add column late_fee_enabled boolean not null default true,
  add column late_fee_type_id bigint references bk.fine_types (id);

update bk.settings
   set late_fee_type_id = (select t.id from bk.fine_types t
                           where lower(t.title) like 'for sen betaling%' order by t.id limit 1)
 where id = 1;

create table bk.late_fee_runs (
  month  date primary key,
  at     timestamptz not null default now(),
  fined  integer not null default 0,
  total  integer not null default 0,
  by_id  uuid references bk.profiles (id)
);
alter table bk.late_fee_runs enable row level security;
revoke all on bk.late_fee_runs from public, anon, authenticated;

-- ---------- Automatisk bøde for sen betaling ----------

-- Giver bøden én gang pr. måned til alle aktive, der skylder penge.
-- Betalinger, der venter på kassereren, tæller som betalt.
create function bk.run_late_fees(p_actor uuid default null) returns integer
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
  if not s.late_fee_enabled then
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
                        where f.recipient_id = p.id and f.status = 'approved'), 0)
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
    case when p_actor is null then 'Bødekassen' else bk.name_of(p_actor) end
    || case when v_n = 0 then ' tjekkede sen betaling den ' || v_label || ': ingen skyldte penge.'
            else ' gav ' || v_n || case when v_n = 1 then ' bøde' else ' bøder' end
                 || ' for sen betaling den ' || v_label || ' (' || bk.kr(v_total) || ' i alt).' end);
  return v_n;
end
$$;
revoke all on function bk.run_late_fees(uuid) from public, anon, authenticated;

-- ---------- Funktioner appen må kalde (nye udgaver) ----------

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
      'area_id', me.area_id,
      'can_council', v_coun, 'can_cash', v_cash,
      'must_change_password', me.must_change_password),
    'settings', jsonb_build_object(
      'box', s.mobilepay_box, 'link', s.mobilepay_link, 'pay_note', s.pay_note,
      'allow_self_fine', s.allow_self_fine,
      'late_fee_enabled', s.late_fee_enabled, 'late_fee_type_id', s.late_fee_type_id,
      'invite_code', case when v_admin then s.invite_code end),
    'late_fee_runs', case when v_admin then (
      select coalesce(jsonb_agg(jsonb_build_object('month', l.month, 'at', l.at, 'fined', l.fined,
                                                   'total', l.total, 'by_id', l.by_id)
                                order by l.month desc), '[]'::jsonb)
      from (select * from bk.late_fee_runs order by month desc limit 12) l) end,
    'people', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', p.id, 'name', p.name, 'active', p.active, 'area_id', p.area_id,
          'is_admin', p.is_admin, 'is_council', p.is_council, 'is_cashier', p.is_cashier,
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
    'events', case when v_admin then (
      select coalesce(jsonb_agg(jsonb_build_object('at', e.at, 'text', e.text)
                                order by e.id desc), '[]'::jsonb)
      from (select * from bk.events order by id desc limit 300) e) end
  ) into res;
  return res;
end
$$;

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
               and f.reason = v_reason and f.created_at > now() - interval '1 minute') then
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

create or replace function public.decide_fine(p_id bigint, p_approve boolean,
                                              p_amount integer default null, p_note text default '')
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me       bk.profiles := bk.me();
  f        bk.fines;
  v_amount integer;
  v_note   text := trim(coalesce(p_note, ''));
begin
  if not bk.can_council(me) then
    perform bk.fail('Kun bøderådet kan godkende eller afvise bøder.');
  end if;
  select * into f from bk.fines where id = p_id for update;
  if f.id is null then
    perform bk.fail('Bøden findes ikke.');
  end if;
  if f.status <> 'pending' then
    perform bk.fail('Forslaget er allerede behandlet af en anden.');
  end if;
  v_amount := coalesce(p_amount, f.amount);
  if f.recipient_id = me.id then
    if not p_approve then
      perform bk.fail('Du kan ikke afvise en bøde til dig selv. Et andet medlem af bøderådet skal gøre det.');
    end if;
    if v_amount < f.amount then
      perform bk.fail('Du kan ikke sætte beløbet ned på en bøde til dig selv.');
    end if;
  end if;
  if v_amount < 1 or v_amount > 10000 then
    perform bk.fail('Beløbet skal være mellem 1 og 10.000 kr.');
  end if;
  if not p_approve and char_length(v_note) < 3 then
    perform bk.fail('Skriv kort, hvorfor bøden afvises (mindst 3 tegn).');
  end if;
  if char_length(v_note) > 300 then
    perform bk.fail('Bemærkningen må højst være 300 tegn.');
  end if;

  update bk.fines
     set status = case when p_approve then 'approved' else 'rejected' end,
         amount = case when p_approve then v_amount else amount end,
         decided_by = me.id, decided_at = now(), decision_note = v_note
   where id = f.id;

  perform bk.log(me.id, me.name || case when p_approve then ' godkendte' else ' afviste' end
    || ' bøde #' || f.id || ' til '
    || case when f.recipient_id = me.id then 'sig selv' else bk.name_of(f.recipient_id) end
    || ': ' || f.title
    || ' (' || bk.kr(case when p_approve then v_amount else f.amount end) || ')'
    || case when p_approve and v_amount <> f.amount
            then ', beløbet rettet fra ' || bk.kr(f.amount) else '' end
    || case when v_note <> '' then '. Note: ' || v_note else '' end || '.');
end
$$;

create or replace function public.admin_delete_fine_type(p_id bigint)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me  bk.profiles := bk.require_admin();
  o bk.fine_types;
begin
  select * into o from bk.fine_types where id = p_id for update;
  if o.id is null then
    perform bk.fail('Bøden findes ikke.');
  end if;
  if exists (select 1 from bk.fines where fine_type_id = p_id) then
    perform bk.fail('Bøden er allerede givet til nogen og kan ikke slettes. Arkivér den i stedet.');
  end if;
  if exists (select 1 from bk.settings where late_fee_type_id = p_id) then
    perform bk.fail('Bøden bruges til sen betaling. Vælg en anden under Indstillinger først.');
  end if;
  delete from bk.fine_types where id = p_id;
  perform bk.log(me.id, me.name || ' slettede "' || o.title || '" fra bødelisten.');
end
$$;

create function public.admin_save_late_fee(p_enabled boolean, p_type bigint)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  o  bk.settings;
  t  bk.fine_types;
begin
  select * into o from bk.settings where id = 1 for update;
  if p_type is not null then
    select * into t from bk.fine_types where id = p_type;
    if t.id is null or not t.active then
      perform bk.fail('Vælg en bøde fra bødelisten.');
    end if;
  end if;
  if coalesce(p_enabled, false) and p_type is null then
    perform bk.fail('Vælg hvilken bøde der skal gives for sen betaling.');
  end if;
  update bk.settings set late_fee_enabled = coalesce(p_enabled, false), late_fee_type_id = p_type,
                         updated_at = now()
   where id = 1;
  if coalesce(p_enabled, false) <> o.late_fee_enabled or p_type is distinct from o.late_fee_type_id then
    perform bk.log(me.id, me.name || case when coalesce(p_enabled, false)
      then ' slog automatisk bøde for sen betaling til (' || t.title || ', ' || bk.kr(t.amount) || ').'
      else ' slog automatisk bøde for sen betaling fra.' end);
  end if;
end
$$;

create function public.admin_run_late_fees()
returns integer language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
begin
  if not (select late_fee_enabled from bk.settings where id = 1) then
    perform bk.fail('Automatisk bøde for sen betaling er slået fra.');
  end if;
  if exists (select 1 from bk.late_fee_runs where month = date_trunc('month', bk.today())::date) then
    perform bk.fail('Bøden for sen betaling er allerede givet denne måned.');
  end if;
  return bk.run_late_fees(me.id);
end
$$;

-- ---------- Rettigheder for de nye funktioner ----------

revoke all on function public.admin_save_late_fee(boolean, bigint) from public, anon, authenticated;
grant execute on function public.admin_save_late_fee(boolean, bigint) to authenticated;
revoke all on function public.admin_run_late_fees() from public, anon, authenticated;
grant execute on function public.admin_run_late_fees() to authenticated;
