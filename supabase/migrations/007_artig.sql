-- =====================================================================
-- Områdets Bødekasse – Artigbøden (Tims ønske 9. december 2026)
--
-- Den 1. i måneden får alle aktive, der ikke fik nogen bøde af en kollega
-- i måneden før, automatisk Artigbøden.
--   * Bøder, der blev afvist, trukket tilbage eller annulleret, tæller ikke.
--   * Automatiske bøder (sen betaling, Artigbøden selv) tæller ikke.
--   * Man skal have haft en bruger, før måneden sluttede.
-- Den gives lige efter bøden for sen betaling, så Artigbøden ikke selv
-- udløser en bøde for sen betaling samme nat.
-- =====================================================================

alter table bk.settings
  add column if not exists artig_enabled boolean not null default true,
  add column if not exists artig_type_id bigint;  -- henvisningen til bødelisten sættes i 007b

update bk.settings
   set artig_type_id = (select t.id from bk.fine_types t
                        where lower(t.title) like 'artig%' and t.active order by t.id limit 1)
 where id = 1 and artig_type_id is null;

-- Én række pr. måned, der er tjekket (måneden der kigges på, ikke måneden den gives i).
create table if not exists bk.artig_runs (
  month  date primary key,
  at     timestamptz not null default now(),
  fined  integer not null default 0,
  total  integer not null default 0,
  by_id  uuid references bk.profiles (id)
);
alter table bk.artig_runs enable row level security;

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
  if not s.artig_enabled then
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
      and p.created_at < v_end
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

-- Den automatiske kørsel d. 1.: først sen betaling, så Artigbøden.
create or replace function bk.run_monthly_fees() returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform bk.run_late_fees();
  perform bk.run_artig_fees();
end
$$;

-- ---------- Funktioner appen må kalde ----------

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
      'artig_enabled', s.artig_enabled, 'artig_type_id', s.artig_type_id,
      'invite_code', case when v_admin then s.invite_code end),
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

create or replace function public.admin_save_artig(p_enabled boolean, p_type bigint)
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
    perform bk.fail('Vælg hvilken bøde der skal gives som Artigbøde.');
  end if;
  update bk.settings set artig_enabled = coalesce(p_enabled, false), artig_type_id = p_type,
                         updated_at = now()
   where id = 1;
  if coalesce(p_enabled, false) <> o.artig_enabled or p_type is distinct from o.artig_type_id then
    perform bk.log(me.id, me.name || case when coalesce(p_enabled, false)
      then ' slog automatisk Artigbøde til (' || t.title || ', ' || bk.kr(t.amount) || ').'
      else ' slog automatisk Artigbøde fra.' end);
  end if;
end
$$;

create or replace function public.admin_run_artig()
returns integer language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  s  bk.settings;
begin
  select * into s from bk.settings where id = 1;
  if not s.artig_enabled then
    perform bk.fail('Automatisk Artigbøde er slået fra.');
  end if;
  if exists (select 1 from bk.artig_runs
             where month = (date_trunc('month', bk.today()) - interval '1 month')::date) then
    perform bk.fail('Artigbøden er allerede givet for sidste måned.');
  end if;
  if s.late_fee_enabled and not exists (select 1 from bk.late_fee_runs
                                        where month = date_trunc('month', bk.today())::date) then
    perform bk.fail('Giv først bøden for sen betaling for denne måned, ellers tæller Artigbøden med som gæld.');
  end if;
  return bk.run_artig_fees(me.id);
end
$$;

-- ---------- Tidsplan (kun i Supabase; lokalt findes pg_cron ikke) ----------

do $$
begin
  perform cron.unschedule('bk-sen-betaling');
exception when others then
  raise warning 'Det gamle job kunne ikke fjernes: %', sqlerrm;
end
$$;
do $$
begin
  perform cron.schedule('bk-maanedens-boeder', '5 0 1 * *', 'select bk.run_monthly_fees()');
exception when others then
  raise warning 'Tidsplanen kunne ikke oprettes: %', sqlerrm;
end
$$;

-- Rettigheder og henvisningen til bødelisten ligger i 007b_rettigheder.sql
-- (køres i Supabase SQL Editor).
