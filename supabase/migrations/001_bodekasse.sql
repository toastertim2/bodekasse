-- =====================================================================
-- Bødekassen – database, version 1
--
-- Al data ligger i skemaet "bk", som ikke kan nås direkte udefra.
-- Appen taler kun med databasen gennem funktionerne i "public" nederst.
-- Hver funktion tjekker selv, hvem der spørger, og hvad personen må.
-- =====================================================================

create extension if not exists pgcrypto with schema extensions;

create schema if not exists bk;
revoke all on schema bk from public;

-- ---------------------------------------------------------------------
-- Tabeller
-- ---------------------------------------------------------------------

create table bk.settings (
  id               int primary key default 1 check (id = 1),
  invite_code      text not null,
  mobilepay_box    text not null default '',
  mobilepay_link   text not null default '',
  pay_note         text not null default 'Bøde',
  allow_self_fine  boolean not null default true,
  updated_at       timestamptz not null default now()
);

create table bk.areas (
  id          bigint generated always as identity primary key,
  name        text not null check (char_length(name) between 2 and 40),
  active      boolean not null default true,
  sort        integer not null default 100,
  created_at  timestamptz not null default now()
);
create unique index areas_name_unique on bk.areas (lower(name));

create table bk.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  name        text not null,
  email       text not null default '',
  is_admin    boolean not null default false,
  is_council  boolean not null default false,
  is_cashier  boolean not null default false,
  area_id     bigint references bk.areas (id),
  active      boolean not null default true,
  must_change_password boolean not null default false,
  created_at  timestamptz not null default now()
);
create unique index profiles_name_unique on bk.profiles (lower(name));

create table bk.fine_types (
  id           bigint generated always as identity primary key,
  title        text not null check (char_length(title) between 2 and 80),
  description  text not null default '' check (char_length(description) <= 300),
  amount       integer not null check (amount between 1 and 10000),
  active       boolean not null default true,
  is_example   boolean not null default false,
  sort         integer not null default 100,
  created_at   timestamptz not null default now()
);

create table bk.fines (
  id             bigint generated always as identity primary key,
  fine_type_id   bigint not null references bk.fine_types (id),
  title          text not null,                -- bødens navn, som det var da den blev givet
  base_amount    integer not null,             -- listens standardbeløb, da den blev givet
  quantity       integer not null default 1 check (quantity between 1 and 999),  -- fx minutter eller ting
  amount         integer not null check (amount between 1 and 10000),
  recipient_id   uuid not null references bk.profiles (id),
  proposer_id    uuid not null references bk.profiles (id),
  reason         text not null check (char_length(reason) between 3 and 500),
  happened_on    date not null,
  status         text not null default 'pending'
                 check (status in ('pending', 'approved', 'rejected', 'withdrawn', 'annulled')),
  decided_by     uuid references bk.profiles (id),
  decided_at     timestamptz,
  decision_note  text not null default '',
  created_at     timestamptz not null default now()
);
create index fines_recipient on bk.fines (recipient_id);
create index fines_status on bk.fines (status);

create table bk.payments (
  id            bigint generated always as identity primary key,
  user_id       uuid not null references bk.profiles (id),
  amount        integer not null check (amount between 1 and 100000),
  method        text not null default 'mobilepay' check (method in ('mobilepay', 'kontant', 'andet')),
  status        text not null default 'reported'
                check (status in ('reported', 'confirmed', 'rejected', 'withdrawn', 'cancelled')),
  note          text not null default '' check (char_length(note) <= 300),
  created_by    uuid not null references bk.profiles (id),
  created_at    timestamptz not null default now(),
  handled_by    uuid references bk.profiles (id),
  handled_at    timestamptz,
  handled_note  text not null default ''
);
create index payments_user on bk.payments (user_id);

create table bk.events (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  actor_id  uuid references bk.profiles (id),
  text      text not null
);

alter table bk.settings   enable row level security;
alter table bk.areas      enable row level security;
alter table bk.profiles   enable row level security;
alter table bk.fine_types enable row level security;
alter table bk.fines      enable row level security;
alter table bk.payments   enable row level security;
alter table bk.events     enable row level security;
revoke all on all tables in schema bk from public;

-- ---------------------------------------------------------------------
-- Hjælpefunktioner (kan ikke kaldes udefra)
-- ---------------------------------------------------------------------

create function bk.today() returns date
language sql stable set search_path = '' as $$
  select (now() at time zone 'Europe/Copenhagen')::date
$$;

create function bk.random_code() returns text
language sql volatile set search_path = '' as $$
  select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789',
                           1 + (get_byte(extensions.gen_random_bytes(1), 0) % 31), 1), '')
  from generate_series(1, 8)
$$;

create function bk.clean_name(p text) returns text
language sql immutable set search_path = '' as $$
  select case when char_length(v) between 2 and 40 then v end
  from (select regexp_replace(trim(coalesce(p, '')), '\s+', ' ', 'g') as v) s
$$;

create function bk.kr(p integer) returns text
language sql immutable set search_path = '' as $$
  select replace(to_char(p, 'FM999G999G999'), ',', '.') || ' kr.'
$$;

create function bk.name_of(p uuid) returns text
language sql stable set search_path = '' as $$
  select coalesce((select name from bk.profiles where id = p), 'ukendt')
$$;

create function bk.log(p_actor uuid, p_text text) returns void
language sql volatile set search_path = '' as $$
  insert into bk.events (actor_id, text) values (p_actor, p_text)
$$;

-- Den person, der kalder. Fejler hvis man ikke er logget ind eller er deaktiveret.
create function bk.me() returns bk.profiles
language plpgsql stable set search_path = '' as $$
declare
  r bk.profiles;
begin
  select * into r from bk.profiles where id = auth.uid();
  if r.id is null then
    raise exception 'Du er ikke logget ind.' using errcode = '28000';
  end if;
  if not r.active then
    raise exception 'Din bruger er deaktiveret. Kontakt en administrator.' using errcode = '28000';
  end if;
  return r;
end
$$;

create function bk.can_council(p bk.profiles) returns boolean
language sql immutable set search_path = '' as $$ select p.is_admin or p.is_council $$;

create function bk.can_cash(p bk.profiles) returns boolean
language sql immutable set search_path = '' as $$ select p.is_admin or p.is_cashier $$;

create function bk.fail(p_msg text) returns void
language plpgsql volatile set search_path = '' as $$
begin
  raise exception '%', p_msg using errcode = 'P0001';
end
$$;

-- ---------------------------------------------------------------------
-- Ny bruger: tjek invitationskode og opret profil
-- ---------------------------------------------------------------------

create function bk.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_code  text := upper(trim(coalesce(new.raw_user_meta_data ->> 'invite_code', '')));
  v_name  text := bk.clean_name(new.raw_user_meta_data ->> 'name');
  v_area  text := nullif(trim(coalesce(new.raw_user_meta_data ->> 'area_id', '')), '');
  v_area_id bigint;
  v_first boolean;
begin
  perform pg_advisory_xact_lock(424242);
  if not exists (select 1 from bk.settings s where upper(s.invite_code) = v_code) then
    raise exception 'Forkert invitationskode.';
  end if;
  if v_name is null then
    raise exception 'Navnet skal være 2-40 tegn.';
  end if;
  if exists (select 1 from bk.profiles p where lower(p.name) = lower(v_name)) then
    raise exception 'Navnet er allerede i brug.';
  end if;
  if v_area is not null then
    select a.id into v_area_id from bk.areas a
     where a.active and a.id::text = v_area;
    if v_area_id is null then
      raise exception 'Ukendt område.';
    end if;
  elsif exists (select 1 from bk.areas a where a.active) then
    raise exception 'Vælg dit område.';
  end if;
  v_first := not exists (select 1 from bk.profiles);
  insert into bk.profiles (id, name, email, is_admin, area_id)
  values (new.id, v_name, coalesce(new.email, ''), v_first, v_area_id);
  perform bk.log(new.id, v_name || ' oprettede sig'
    || case when v_first then ' som den første og blev administrator' else '' end || '.');
  return new;
end
$$;

create trigger bk_on_auth_user_created
  after insert on auth.users
  for each row execute function bk.handle_new_user();

-- ---------------------------------------------------------------------
-- Startdata
-- ---------------------------------------------------------------------

insert into bk.settings (id, invite_code) values (1, bk.random_code());

-- ---------------------------------------------------------------------
-- Funktioner appen må kalde
-- ---------------------------------------------------------------------

-- Tjek invitationskode og navn før oprettelse (giver pæne fejlbeskeder).
-- Med p_name = null tjekkes kun koden, og svaret indeholder områderne til tilmeldingen.
create function public.check_signup(p_code text, p_name text default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_name  text := bk.clean_name(p_name);
  v_areas jsonb;
begin
  perform pg_sleep(0.3);  -- gør det langsomt at gætte koder
  if not exists (select 1 from bk.settings s
                 where upper(s.invite_code) = upper(trim(coalesce(p_code, '')))) then
    return jsonb_build_object('ok', false, 'field', 'code',
      'message', 'Invitationskoden er forkert. Spørg den, der inviterede dig.');
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name)
                            order by a.sort, lower(a.name)), '[]'::jsonb)
    into v_areas from bk.areas a where a.active;
  if p_name is not null then
    if v_name is null then
      return jsonb_build_object('ok', false, 'field', 'name', 'areas', v_areas,
        'message', 'Skriv dit navn (2-40 tegn).');
    end if;
    if exists (select 1 from bk.profiles p where lower(p.name) = lower(v_name)) then
      return jsonb_build_object('ok', false, 'field', 'name', 'areas', v_areas,
        'message', 'Navnet "' || v_name || '" er allerede i brug. Tilføj fx forbogstavet i dit efternavn.');
    end if;
  end if;
  return jsonb_build_object('ok', true, 'areas', v_areas);
end
$$;

-- Alt hvad den indloggede person må se, i ét svar.
create function public.app_state()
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
      'invite_code', case when v_admin then s.invite_code end),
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

-- ---------- Bøder ----------

create function public.propose_fine(p_recipient uuid, p_type bigint, p_quantity integer,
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
  if coalesce(p_approve_now, false) then
    if not bk.can_council(me) then
      perform bk.fail('Kun bøderådet kan godkende bøder.');
    end if;
    if r.id = me.id then
      perform bk.fail('Bøden er til dig selv, så et andet medlem af bøderådet skal godkende den.');
    end if;
  end if;
  if char_length(v_reason) < 3 then
    perform bk.fail('Skriv en begrundelse (mindst 3 tegn).');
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
               and f.reason = v_reason and f.created_at > now() - interval '2 minutes') then
    perform bk.fail('Du har lige sendt præcis det samme forslag.');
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
    perform bk.log(me.id, me.name || ' gav og godkendte bøde #' || v_id || ' til ' || r.name
      || ': ' || t.title || ' (' || bk.kr(p_amount) || ').');
  end if;
  return v_id;
end
$$;

create function public.withdraw_fine(p_id bigint)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
  f  bk.fines;
begin
  select * into f from bk.fines where id = p_id for update;
  if f.id is null or f.proposer_id <> me.id then
    perform bk.fail('Du kan kun trække dine egne forslag tilbage.');
  end if;
  if f.status <> 'pending' then
    perform bk.fail('Forslaget er allerede behandlet og kan ikke trækkes tilbage.');
  end if;
  update bk.fines set status = 'withdrawn', decided_at = now(), decided_by = me.id where id = f.id;
end
$$;

create function public.decide_fine(p_id bigint, p_approve boolean,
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
  if f.recipient_id = me.id then
    perform bk.fail('Bøden er til dig selv, så et andet medlem af bøderådet skal behandle den.');
  end if;
  v_amount := coalesce(p_amount, f.amount);
  if v_amount < 1 or v_amount > 10000 then
    perform bk.fail('Beløbet skal være mellem 1 og 10.000 kr.');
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
    || ' bøde #' || f.id || ' til ' || bk.name_of(f.recipient_id) || ': ' || f.title
    || ' (' || bk.kr(case when p_approve then v_amount else f.amount end) || ')'
    || case when p_approve and v_amount <> f.amount
            then ', beløbet rettet fra ' || bk.kr(f.amount) else '' end
    || case when v_note <> '' then '. Note: ' || v_note else '' end || '.');
end
$$;

create function public.annul_fine(p_id bigint, p_note text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  f      bk.fines;
  v_note text := trim(coalesce(p_note, ''));
begin
  if not bk.can_council(me) then
    perform bk.fail('Kun bøderådet kan annullere bøder.');
  end if;
  select * into f from bk.fines where id = p_id for update;
  if f.id is null or f.status <> 'approved' then
    perform bk.fail('Kun godkendte bøder kan annulleres.');
  end if;
  if f.recipient_id = me.id then
    perform bk.fail('Du kan ikke annullere en bøde, der er givet til dig selv.');
  end if;
  if char_length(v_note) < 3 or char_length(v_note) > 300 then
    perform bk.fail('Skriv kort, hvorfor bøden annulleres (3-300 tegn).');
  end if;
  update bk.fines set status = 'annulled', decided_by = me.id, decided_at = now(),
                      decision_note = v_note
   where id = f.id;
  perform bk.log(me.id, me.name || ' annullerede bøde #' || f.id || ' til '
    || bk.name_of(f.recipient_id) || ': ' || f.title || ' (' || bk.kr(f.amount) || '). Note: '
    || v_note || '.');
end
$$;

-- ---------- Betalinger ----------

create function public.report_payment(p_amount integer, p_note text default '')
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  v_note text := trim(coalesce(p_note, ''));
  v_id   bigint;
begin
  if p_amount is null or p_amount < 1 or p_amount > 100000 then
    perform bk.fail('Beløbet skal være mellem 1 og 100.000 kr.');
  end if;
  if char_length(v_note) > 300 then
    perform bk.fail('Beskeden må højst være 300 tegn.');
  end if;
  if (select count(*) from bk.payments x where x.user_id = me.id and x.status = 'reported') >= 5 then
    perform bk.fail('Du har allerede 5 betalinger, der venter på kassereren.');
  end if;
  insert into bk.payments (user_id, amount, method, status, note, created_by)
  values (me.id, p_amount, 'mobilepay', 'reported', v_note, me.id)
  returning id into v_id;
  return v_id;
end
$$;

create function public.withdraw_payment(p_id bigint)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
  x  bk.payments;
begin
  select * into x from bk.payments where id = p_id for update;
  if x.id is null or x.user_id <> me.id or x.status <> 'reported' then
    perform bk.fail('Kun dine egne betalinger, der venter på kassereren, kan trækkes tilbage.');
  end if;
  update bk.payments set status = 'withdrawn', handled_at = now(), handled_by = me.id where id = x.id;
end
$$;

create function public.register_payment(p_user uuid, p_amount integer, p_method text,
                                        p_note text default '')
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  v_note text := trim(coalesce(p_note, ''));
  v_id   bigint;
begin
  if not bk.can_cash(me) then
    perform bk.fail('Kun kassereren kan registrere betalinger.');
  end if;
  if not exists (select 1 from bk.profiles where id = p_user) then
    perform bk.fail('Personen findes ikke.');
  end if;
  if p_user = me.id then
    perform bk.fail('Du kan ikke registrere din egen betaling. Det skal en anden kasserer eller en administrator gøre.');
  end if;
  if p_amount is null or p_amount < 1 or p_amount > 100000 then
    perform bk.fail('Beløbet skal være mellem 1 og 100.000 kr.');
  end if;
  if coalesce(p_method, '') not in ('mobilepay', 'kontant', 'andet') then
    perform bk.fail('Ukendt betalingsmåde.');
  end if;
  if char_length(v_note) > 300 then
    perform bk.fail('Bemærkningen må højst være 300 tegn.');
  end if;
  insert into bk.payments (user_id, amount, method, status, note, created_by, handled_by, handled_at)
  values (p_user, p_amount, p_method, 'confirmed', v_note, me.id, me.id, now())
  returning id into v_id;
  perform bk.log(me.id, me.name || ' registrerede en betaling på ' || bk.kr(p_amount) || ' ('
    || p_method || ') fra ' || bk.name_of(p_user) || '.');
  return v_id;
end
$$;

create function public.handle_payment(p_id bigint, p_confirm boolean,
                                      p_amount integer default null, p_note text default '')
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me       bk.profiles := bk.me();
  x        bk.payments;
  v_amount integer;
  v_note   text := trim(coalesce(p_note, ''));
begin
  if not bk.can_cash(me) then
    perform bk.fail('Kun kassereren kan bekræfte betalinger.');
  end if;
  select * into x from bk.payments where id = p_id for update;
  if x.id is null or x.status <> 'reported' then
    perform bk.fail('Betalingen venter ikke længere på at blive bekræftet.');
  end if;
  if x.user_id = me.id then
    perform bk.fail('Du kan ikke bekræfte din egen betaling. Det skal en anden kasserer eller en administrator gøre.');
  end if;
  v_amount := coalesce(p_amount, x.amount);
  if v_amount < 1 or v_amount > 100000 then
    perform bk.fail('Beløbet skal være mellem 1 og 100.000 kr.');
  end if;
  if char_length(v_note) > 300 then
    perform bk.fail('Bemærkningen må højst være 300 tegn.');
  end if;
  update bk.payments
     set status = case when p_confirm then 'confirmed' else 'rejected' end,
         amount = case when p_confirm then v_amount else amount end,
         handled_by = me.id, handled_at = now(), handled_note = v_note
   where id = x.id;
  perform bk.log(me.id, me.name || case when p_confirm then ' bekræftede' else ' afviste' end
    || ' en betaling på ' || bk.kr(case when p_confirm then v_amount else x.amount end)
    || ' fra ' || bk.name_of(x.user_id)
    || case when p_confirm and v_amount <> x.amount
            then ' (meldt som ' || bk.kr(x.amount) || ')' else '' end
    || case when v_note <> '' then '. Note: ' || v_note else '' end || '.');
end
$$;

create function public.cancel_payment(p_id bigint, p_note text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  x      bk.payments;
  v_note text := trim(coalesce(p_note, ''));
begin
  if not bk.can_cash(me) then
    perform bk.fail('Kun kassereren kan fortryde betalinger.');
  end if;
  select * into x from bk.payments where id = p_id for update;
  if x.id is null or x.status <> 'confirmed' then
    perform bk.fail('Kun bekræftede betalinger kan fortrydes.');
  end if;
  if x.user_id = me.id then
    perform bk.fail('Du kan ikke ændre din egen betaling.');
  end if;
  if char_length(v_note) < 3 or char_length(v_note) > 300 then
    perform bk.fail('Skriv kort, hvorfor betalingen fortrydes (3-300 tegn).');
  end if;
  update bk.payments set status = 'cancelled', handled_by = me.id, handled_at = now(),
                         handled_note = v_note
   where id = x.id;
  perform bk.log(me.id, me.name || ' fortrød en betaling på ' || bk.kr(x.amount) || ' fra '
    || bk.name_of(x.user_id) || '. Note: ' || v_note || '.');
end
$$;

-- ---------- Egen profil ----------

create function public.update_my_name(p_name text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  v_name text := bk.clean_name(p_name);
begin
  if v_name is null then
    perform bk.fail('Navnet skal være 2-40 tegn.');
  end if;
  if exists (select 1 from bk.profiles p where lower(p.name) = lower(v_name) and p.id <> me.id) then
    perform bk.fail('Navnet er allerede i brug.');
  end if;
  update bk.profiles set name = v_name where id = me.id;
  if v_name <> me.name then
    perform bk.log(me.id, me.name || ' skiftede navn til ' || v_name || '.');
  end if;
end
$$;

-- Kaldes af appen, når man selv har valgt en ny kode.
create function public.password_changed()
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  update bk.profiles set must_change_password = false where id = me.id;
end
$$;

-- ---------- Administration ----------

create function bk.require_admin() returns bk.profiles
language plpgsql stable set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  if not me.is_admin then
    perform bk.fail('Kun administratorer kan gøre det.');
  end if;
  return me;
end
$$;

create function public.admin_set_roles(p_user uuid, p_admin boolean, p_council boolean,
                                       p_cashier boolean)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  u  bk.profiles;
  changes text[] := '{}';
begin
  select * into u from bk.profiles where id = p_user for update;
  if u.id is null then
    perform bk.fail('Personen findes ikke.');
  end if;
  if u.is_admin and not p_admin
     and (select count(*) from bk.profiles where is_admin and active and id <> u.id) = 0 then
    perform bk.fail('Der skal altid være mindst én aktiv administrator.');
  end if;
  if p_admin   <> u.is_admin   then changes := changes || (case when p_admin   then '+' else '-' end || 'administrator'); end if;
  if p_council <> u.is_council then changes := changes || (case when p_council then '+' else '-' end || 'bøderåd'); end if;
  if p_cashier <> u.is_cashier then changes := changes || (case when p_cashier then '+' else '-' end || 'kasserer'); end if;
  update bk.profiles set is_admin = p_admin, is_council = p_council, is_cashier = p_cashier
   where id = u.id;
  if array_length(changes, 1) > 0 then
    perform bk.log(me.id, me.name || ' ændrede roller for ' || u.name || ': '
      || array_to_string(changes, ', ') || '.');
  end if;
end
$$;

create function public.admin_set_active(p_user uuid, p_active boolean)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  u  bk.profiles;
begin
  select * into u from bk.profiles where id = p_user for update;
  if u.id is null then
    perform bk.fail('Personen findes ikke.');
  end if;
  if u.id = me.id then
    perform bk.fail('Du kan ikke deaktivere dig selv.');
  end if;
  if u.active = p_active then
    return;
  end if;
  update bk.profiles set active = p_active where id = u.id;
  perform bk.log(me.id, me.name || case when p_active then ' genaktiverede ' else ' deaktiverede ' end
    || u.name || '.');
end
$$;

create function public.admin_rename(p_user uuid, p_name text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.require_admin();
  u      bk.profiles;
  v_name text := bk.clean_name(p_name);
begin
  select * into u from bk.profiles where id = p_user for update;
  if u.id is null then
    perform bk.fail('Personen findes ikke.');
  end if;
  if v_name is null then
    perform bk.fail('Navnet skal være 2-40 tegn.');
  end if;
  if exists (select 1 from bk.profiles p where lower(p.name) = lower(v_name) and p.id <> u.id) then
    perform bk.fail('Navnet er allerede i brug.');
  end if;
  update bk.profiles set name = v_name where id = u.id;
  if v_name <> u.name then
    perform bk.log(me.id, me.name || ' omdøbte ' || u.name || ' til ' || v_name || '.');
  end if;
end
$$;

create function public.admin_set_area(p_user uuid, p_area bigint)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  u  bk.profiles;
  v_name text;
begin
  select * into u from bk.profiles where id = p_user for update;
  if u.id is null then
    perform bk.fail('Personen findes ikke.');
  end if;
  if p_area is not null then
    select name into v_name from bk.areas where id = p_area;
    if v_name is null then
      perform bk.fail('Området findes ikke.');
    end if;
  end if;
  if u.area_id is not distinct from p_area then
    return;
  end if;
  update bk.profiles set area_id = p_area where id = u.id;
  perform bk.log(me.id, me.name || ' satte ' || u.name || ' i område '
    || coalesce(v_name, '(intet)') || '.');
end
$$;

create function public.admin_save_area(p_id bigint, p_name text, p_active boolean, p_sort integer)
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.require_admin();
  o      bk.areas;
  v_name text := regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g');
  v_id   bigint;
begin
  if char_length(v_name) < 2 or char_length(v_name) > 40 then
    perform bk.fail('Områdets navn skal være 2-40 tegn.');
  end if;
  if exists (select 1 from bk.areas a where lower(a.name) = lower(v_name)
             and a.id is distinct from p_id) then
    perform bk.fail('Der findes allerede et område med det navn.');
  end if;
  if p_id is null then
    insert into bk.areas (name, active, sort)
    values (v_name, coalesce(p_active, true), coalesce(p_sort, 100))
    returning id into v_id;
    perform bk.log(me.id, me.name || ' oprettede området ' || v_name || '.');
  else
    select * into o from bk.areas where id = p_id for update;
    if o.id is null then
      perform bk.fail('Området findes ikke.');
    end if;
    update bk.areas set name = v_name, active = coalesce(p_active, o.active),
                        sort = coalesce(p_sort, o.sort)
     where id = p_id returning id into v_id;
    perform bk.log(me.id, me.name || ' ændrede området ' || o.name
      || case when v_name <> o.name then ' (nyt navn: ' || v_name || ')' else '' end
      || case when coalesce(p_active, o.active) <> o.active
              then case when p_active then ' (genaktiveret)' else ' (arkiveret)' end else '' end
      || '.');
  end if;
  return v_id;
end
$$;

create function public.admin_delete_area(p_id bigint)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  o  bk.areas;
begin
  select * into o from bk.areas where id = p_id for update;
  if o.id is null then
    perform bk.fail('Området findes ikke.');
  end if;
  if exists (select 1 from bk.profiles where area_id = p_id) then
    perform bk.fail('Der er personer i området. Flyt dem eller arkivér området i stedet.');
  end if;
  delete from bk.areas where id = p_id;
  perform bk.log(me.id, me.name || ' slettede området ' || o.name || '.');
end
$$;

create function public.admin_reset_password(p_user uuid, p_password text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  u  bk.profiles;
begin
  select * into u from bk.profiles where id = p_user;
  if u.id is null then
    perform bk.fail('Personen findes ikke.');
  end if;
  if u.id = me.id then
    perform bk.fail('Skift din egen kode under "Min profil".');
  end if;
  if p_password is null or char_length(p_password) < 8 or char_length(p_password) > 72 then
    perform bk.fail('Den nye kode skal være 8-72 tegn.');
  end if;
  update auth.users
     set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf', 10)),
         updated_at = now()
   where id = u.id;
  update bk.profiles set must_change_password = true where id = u.id;
  perform bk.log(me.id, me.name || ' lavede en ny midlertidig kode til ' || u.name || '.');
end
$$;

create function public.admin_save_settings(p_invite_code text, p_box text, p_link text,
                                           p_pay_note text, p_allow_self_fine boolean)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.require_admin();
  o    bk.settings;
  v_code text := upper(trim(coalesce(p_invite_code, '')));
  v_box  text := upper(regexp_replace(coalesce(p_box, ''), '\s', '', 'g'));
  v_link text := trim(coalesce(p_link, ''));
  v_note text := trim(coalesce(p_pay_note, ''));
begin
  select * into o from bk.settings where id = 1 for update;
  if v_code !~ '^[A-ZÆØÅ0-9-]{6,40}$' then
    perform bk.fail('Invitationskoden skal være 6-40 tegn og kun bogstaver, tal og bindestreg.');
  end if;
  if char_length(v_box) > 20 then
    perform bk.fail('Box-nummeret er for langt.');
  end if;
  if v_link <> '' and (v_link !~ '^https://' or char_length(v_link) > 500) then
    perform bk.fail('Linket skal starte med https://');
  end if;
  if char_length(v_note) > 60 then
    perform bk.fail('Teksten til MobilePay-beskeden må højst være 60 tegn.');
  end if;
  update bk.settings
     set invite_code = v_code, mobilepay_box = v_box, mobilepay_link = v_link, pay_note = v_note,
         allow_self_fine = coalesce(p_allow_self_fine, true), updated_at = now()
   where id = 1;
  if v_code <> o.invite_code then
    perform bk.log(me.id, me.name || ' skiftede invitationskoden.');
  end if;
  if v_box <> o.mobilepay_box or v_link <> o.mobilepay_link or v_note <> o.pay_note then
    perform bk.log(me.id, me.name || ' ændrede MobilePay-oplysningerne.');
  end if;
  if coalesce(p_allow_self_fine, true) <> o.allow_self_fine then
    perform bk.log(me.id, me.name || case when p_allow_self_fine then ' tillod' else ' forbød' end
      || ' at man giver sig selv bøder.');
  end if;
end
$$;

create function public.admin_save_fine_type(p_id bigint, p_title text, p_description text,
                                            p_amount integer, p_active boolean, p_sort integer)
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  me      bk.profiles := bk.require_admin();
  o     bk.fine_types;
  v_title text := regexp_replace(trim(coalesce(p_title, '')), '\s+', ' ', 'g');
  v_desc  text := trim(coalesce(p_description, ''));
  v_id    bigint;
begin
  if char_length(v_title) < 2 or char_length(v_title) > 80 then
    perform bk.fail('Navnet på bøden skal være 2-80 tegn.');
  end if;
  if char_length(v_desc) > 300 then
    perform bk.fail('Beskrivelsen må højst være 300 tegn.');
  end if;
  if p_amount is null or p_amount < 1 or p_amount > 10000 then
    perform bk.fail('Beløbet skal være mellem 1 og 10.000 kr.');
  end if;
  if p_id is null then
    insert into bk.fine_types (title, description, amount, active, sort)
    values (v_title, v_desc, p_amount, coalesce(p_active, true), coalesce(p_sort, 100))
    returning id into v_id;
    perform bk.log(me.id, me.name || ' tilføjede "' || v_title || '" (' || bk.kr(p_amount)
      || ') til bødelisten.');
  else
    select * into o from bk.fine_types where id = p_id for update;
    if o.id is null then
      perform bk.fail('Bøden findes ikke.');
    end if;
    update bk.fine_types
       set title = v_title, description = v_desc, amount = p_amount,
           active = coalesce(p_active, o.active), sort = coalesce(p_sort, o.sort),
           is_example = false
     where id = p_id
    returning id into v_id;
    perform bk.log(me.id, me.name || ' ændrede "' || o.title || '" på bødelisten'
      || case when v_title <> o.title then ' (nyt navn: "' || v_title || '")' else '' end
      || case when p_amount <> o.amount
              then ' (' || bk.kr(o.amount) || ' → ' || bk.kr(p_amount) || ')' else '' end
      || case when coalesce(p_active, o.active) <> o.active
              then case when p_active then ' (genaktiveret)' else ' (arkiveret)' end else '' end
      || '.');
  end if;
  return v_id;
end
$$;

create function public.admin_delete_fine_type(p_id bigint)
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
  delete from bk.fine_types where id = p_id;
  perform bk.log(me.id, me.name || ' slettede "' || o.title || '" fra bødelisten.');
end
$$;

create function public.admin_remove_examples()
returns integer language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  n_del integer;
  n_arc integer;
begin
  delete from bk.fine_types t
   where t.is_example and not exists (select 1 from bk.fines f where f.fine_type_id = t.id);
  get diagnostics n_del = row_count;
  update bk.fine_types set active = false, is_example = false where is_example;
  get diagnostics n_arc = row_count;
  if n_del + n_arc > 0 then
    perform bk.log(me.id, me.name || ' fjernede eksemplerne fra bødelisten.');
  end if;
  return n_del + n_arc;
end
$$;

-- ---------------------------------------------------------------------
-- Rettigheder: kun funktionerne ovenfor kan kaldes udefra
-- ---------------------------------------------------------------------

revoke all on all functions in schema bk from public, anon, authenticated;

do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('check_signup', 'app_state', 'propose_fine', 'withdraw_fine',
                        'decide_fine', 'annul_fine', 'report_payment', 'withdraw_payment',
                        'register_payment', 'handle_payment', 'cancel_payment',
                        'update_my_name', 'password_changed', 'admin_set_roles', 'admin_set_active',
                        'admin_rename', 'admin_reset_password', 'admin_set_area',
                        'admin_save_area', 'admin_delete_area', 'admin_save_settings',
                        'admin_save_fine_type', 'admin_delete_fine_type',
                        'admin_remove_examples')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
    if f.proname = 'check_signup' then
      execute format('grant execute on function %s to anon', f.sig);
    end if;
  end loop;
end
$$;
