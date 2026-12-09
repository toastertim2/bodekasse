-- =====================================================================
-- Områdets Bødekasse – push-notifikationer på telefonen (Tims ønske 9. december 2026)
--
-- Sådan virker det:
--  1. Telefonen giver lov til notifikationer, og appen gemmer telefonens
--     "adresse" (push_subs).
--  2. Når der sker noget (ny bøde, forslag, indsigelse, betaling, kommentar),
--     lægger en trigger en besked i køen (push_queue) til dem, der skal vide det.
--  3. Køen kalder edge-funktionen "send-push" (via pg_net), som sender
--     beskederne. Et cron-job tjekker køen hvert 10. minut, hvis et kald fejler.
--  4. Dagen før d. 1. kl. 17 (dansk vintertid) får alle, der skylder,
--     en påmindelse om at betale.
--
-- Nøglerne til push (VAPID) laver edge-funktionen selv første gang og gemmer
-- dem i bk.push_config, som ingen bruger kan læse. Der er ingen hemmeligheder
-- i koden.
-- =====================================================================

do $$
begin
  create extension if not exists pg_net with schema extensions;
exception when others then
  raise warning 'pg_net kunne ikke slås til: %', sqlerrm;
end
$$;

create table if not exists bk.push_config (
  id              integer primary key default 1 check (id = 1),
  fn_url          text,
  trigger_secret  text not null default encode(extensions.gen_random_bytes(24), 'hex'),
  vapid_public    text,
  vapid_private   text
);
insert into bk.push_config (id, fn_url)
values (1, 'https://hbkyqrfhlbdxznmhdefn.supabase.co/functions/v1/send-push')
on conflict (id) do nothing;

create table if not exists bk.push_subs (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references bk.profiles (id),
  endpoint    text not null unique check (endpoint like 'https://%' and char_length(endpoint) <= 1000),
  p256dh      text not null check (char_length(p256dh) between 20 and 200),
  auth        text not null check (char_length(auth) between 8 and 100),
  active      boolean not null default true,
  fails       integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists push_subs_user on bk.push_subs (user_id) where active;

create table if not exists bk.push_queue (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references bk.profiles (id),
  title       text not null,
  body        text not null,
  url         text not null default '',
  tag         text not null default '',
  created_at  timestamptz not null default now(),
  taken_at    timestamptz,
  sent_at     timestamptz,
  tries       integer not null default 0,
  result      text not null default ''
);
create index if not exists push_queue_open on bk.push_queue (id) where sent_at is null;

create table if not exists bk.reminder_runs (
  month  date primary key,          -- den 1., som påmindelsen handlede om
  at     timestamptz not null default now(),
  sent   integer not null default 0
);

alter table bk.push_config enable row level security;
alter table bk.push_subs enable row level security;
alter table bk.push_queue enable row level security;
alter table bk.reminder_runs enable row level security;

-- ---------- Kø og afsendelse ----------

-- Læg en besked i køen til de personer, der har slået notifikationer til.
create or replace function bk.notify(p_users uuid[], p_title text, p_body text,
                                     p_url text default '', p_tag text default '')
returns void language sql volatile security definer set search_path = '' as $$
  insert into bk.push_queue (user_id, title, body, url, tag)
  select distinct s.user_id, left(p_title, 120), left(p_body, 400), coalesce(p_url, ''), coalesce(p_tag, '')
  from bk.push_subs s join bk.profiles p on p.id = s.user_id
  where s.active and p.active and s.user_id = any (p_users)
$$;

-- Bed edge-funktionen sende det, der ligger i køen.
create or replace function bk.push_kick() returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  c bk.push_config;
begin
  select * into c from bk.push_config where id = 1;
  if c.fn_url is null or not exists (select 1 from bk.push_queue where sent_at is null and tries < 3) then
    return;
  end if;
  perform net.http_post(
    url := c.fn_url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', c.trigger_secret),
    timeout_milliseconds := 20000);
exception when others then
  raise warning 'Push kunne ikke sendes: %', sqlerrm;
end
$$;

create or replace function bk.push_queue_kick() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform bk.push_kick();
  return null;
end
$$;
drop trigger if exists push_queue_kick on bk.push_queue;
create trigger push_queue_kick after insert on bk.push_queue
  for each statement execute function bk.push_queue_kick();

-- Hvem der er i bøderådet (aktive), undtagen de angivne.
create or replace function bk.council_except(p_not uuid[]) returns uuid[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(id), '{}') from bk.profiles
  where active and (is_admin or is_council) and not (id = any (coalesce(p_not, '{}')))
$$;

-- ---------- Hvornår der sendes besked ----------

create or replace function bk.push_on_fine() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_url  text := '#boede-' || new.id;
  v_amt  text := ' (' || bk.kr(new.amount) || ')';
begin
  -- Nyt forslag: bøderådet, undtagen den der foreslog.
  if tg_op = 'INSERT' and new.status = 'pending' then
    perform bk.notify(bk.council_except(array[new.proposer_id]), 'Nyt bødeforslag',
      bk.name_of(new.proposer_id) || ' foreslår ' || new.title || v_amt || ' til '
      || case when new.recipient_id = new.proposer_id then 'sig selv' else bk.name_of(new.recipient_id) end || '.',
      '#styring-raad', 'raad');
  end if;

  -- Bøden er givet (godkendt): den, der fik den. Ikke hvis man selv gav eller godkendte den.
  if new.status = 'approved' and (tg_op = 'INSERT' or old.status = 'pending')
     and new.recipient_id is distinct from new.proposer_id
     and new.recipient_id is distinct from new.decided_by then
    perform bk.notify(array[new.recipient_id], 'Du har fået en bøde',
      new.title || v_amt || case when new.proposer_id is null then '. ' || new.reason
                                 else ' fra ' || bk.name_of(new.proposer_id) || '.' end,
      v_url, 'boede-' || new.id);
  end if;

  -- Forslaget er afgjort: den, der foreslog (hvis det var en anden, der afgjorde det).
  if tg_op = 'UPDATE' and old.status = 'pending' and new.status in ('approved', 'rejected')
     and new.proposer_id is not null and new.proposer_id is distinct from new.decided_by
     and new.proposer_id <> new.recipient_id then
    perform bk.notify(array[new.proposer_id],
      case when new.status = 'approved' then 'Din bøde er godkendt' else 'Dit forslag blev afvist' end,
      new.title || v_amt || ' til ' || bk.name_of(new.recipient_id)
      || case when new.status = 'rejected' then '. Hvorfor: ' || new.decision_note else '.' end,
      v_url, 'boede-' || new.id);
  end if;

  -- En godkendt bøde er fjernet.
  if tg_op = 'UPDATE' and old.status = 'approved' and new.status = 'annulled' then
    if new.decision_note not like 'Indsigelse godkendt:%' and new.recipient_id is distinct from new.decided_by then
      perform bk.notify(array[new.recipient_id], 'Din bøde er fjernet',
        new.title || v_amt || ' er fjernet af ' || bk.name_of(new.decided_by) || '. Hvorfor: ' || new.decision_note,
        v_url, 'boede-' || new.id);
    end if;
    -- Slettet af en anden end giveren: administratorerne.
    if new.decided_by is distinct from new.proposer_id then
      perform bk.notify(array(select id from bk.profiles where active and is_admin and id <> new.decided_by),
        'En bøde er slettet',
        bk.name_of(new.decided_by) || ' slettede ' || bk.name_of(new.recipient_id) || 's bøde: '
        || new.title || v_amt || '. Hvorfor: ' || new.decision_note,
        '#styring-fjernet', 'fjernet');
    end if;
  end if;
  return null;
exception when others then
  raise warning 'Push om bøde fejlede: %', sqlerrm;
  return null;
end
$$;
drop trigger if exists push_on_fine on bk.fines;
create trigger push_on_fine after insert or update of status on bk.fines
  for each row execute function bk.push_on_fine();

create or replace function bk.push_on_objection() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  f bk.fines;
begin
  select * into f from bk.fines where id = new.fine_id;
  if tg_op = 'INSERT' then
    perform bk.notify(bk.council_except(array[new.user_id, f.proposer_id]), 'Ny indsigelse',
      bk.name_of(new.user_id) || ' gør indsigelse mod ' || f.title || ' (' || bk.kr(f.amount) || '): ' || new.reason,
      '#styring-raad', 'raad');
    if f.proposer_id is not null and f.proposer_id <> new.user_id then
      perform bk.notify(array[f.proposer_id], 'Indsigelse mod din bøde',
        bk.name_of(new.user_id) || ' gør indsigelse mod ' || f.title || '. Bøderådet afgør den.',
        '#boede-' || f.id, 'boede-' || f.id);
    end if;
  elsif old.status = 'pending' and new.status in ('accepted', 'rejected') then
    perform bk.notify(array[new.user_id],
      case when new.status = 'accepted' then 'Du fik medhold' else 'Din indsigelse blev afvist' end,
      case when new.status = 'accepted' then f.title || ' er slettet. '
           else f.title || ' koster nu ' || bk.kr(f.amount) || ' ' end
      || 'Svar fra ' || bk.name_of(new.decided_by) || ': ' || new.decision_note,
      '#boede-' || f.id, 'boede-' || f.id);
  end if;
  return null;
exception when others then
  raise warning 'Push om indsigelse fejlede: %', sqlerrm;
  return null;
end
$$;
drop trigger if exists push_on_objection on bk.objections;
create trigger push_on_objection after insert or update of status on bk.objections
  for each row execute function bk.push_on_objection();

create or replace function bk.push_on_payment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_cash uuid[];
begin
  if tg_op = 'INSERT' and new.status = 'reported' then
    select coalesce(array_agg(id), '{}') into v_cash from bk.profiles
    where active and is_cashier and id <> new.user_id;
    if cardinality(v_cash) = 0 then
      select coalesce(array_agg(id), '{}') into v_cash from bk.profiles
      where active and is_admin and id <> new.user_id;
    end if;
    perform bk.notify(v_cash, 'Ny betaling',
      bk.name_of(new.user_id) || ' har betalt ' || bk.kr(new.amount) || ' Tjek MobilePay Box og bekræft betalingen.',
      '#styring-kasse', 'kasse');
  elsif tg_op = 'INSERT' and new.status = 'confirmed' and new.created_by <> new.user_id then
    perform bk.notify(array[new.user_id], 'Betaling registreret',
      bk.name_of(new.created_by) || ' har registreret din betaling på ' || bk.kr(new.amount), '#hjem', 'betaling');
  elsif tg_op = 'UPDATE' and old.status = 'reported' and new.status in ('confirmed', 'rejected')
        and new.handled_by is distinct from new.user_id then
    perform bk.notify(array[new.user_id],
      case when new.status = 'confirmed' then 'Betalingen er modtaget' else 'Betalingen er ikke fundet' end,
      case when new.status = 'confirmed'
           then 'Kassereren har bekræftet din betaling på ' || bk.kr(new.amount)
           else 'Kassereren kan ikke finde din betaling på ' || bk.kr(new.amount) || ' i MobilePay Box.'
                || case when new.handled_note <> '' then ' ' || new.handled_note else '' end end,
      '#hjem', 'betaling');
  end if;
  return null;
exception when others then
  raise warning 'Push om betaling fejlede: %', sqlerrm;
  return null;
end
$$;
drop trigger if exists push_on_payment on bk.payments;
create trigger push_on_payment after insert or update of status on bk.payments
  for each row execute function bk.push_on_payment();

-- Ny kommentar: den, der fik bøden, den, der gav den, og alle, der har kommenteret før.
create or replace function bk.push_on_comment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  f bk.fines;
begin
  select * into f from bk.fines where id = new.fine_id;
  perform bk.notify(array(
      select x from unnest(array[f.recipient_id, f.proposer_id]
                           || array(select c.user_id from bk.fine_comments c
                                    where c.fine_id = f.id and not c.hidden)) x
      where x is not null and x <> new.user_id),
    bk.name_of(new.user_id) || ' skrev om ' || f.title,
    left(new.body, 200), '#boede-' || f.id, 'kommentar-' || f.id);
  return null;
exception when others then
  raise warning 'Push om kommentar fejlede: %', sqlerrm;
  return null;
end
$$;
drop trigger if exists push_on_comment on bk.fine_comments;
create trigger push_on_comment after insert on bk.fine_comments
  for each row execute function bk.push_on_comment();

-- ---------- Påmindelse dagen før d. 1. ----------

-- Det, der tæller som gæld, når bøden for sen betaling gives (som i bk.run_late_fees).
create or replace function bk.late_owed(p_id uuid) returns integer
language sql stable set search_path = '' as $$
  select (coalesce((select sum(f.amount) from bk.fines f
                    where f.recipient_id = p_id and f.status = 'approved'
                      and not exists (select 1 from bk.objections o
                                      where o.fine_id = f.id and o.status = 'pending')), 0)
        - coalesce((select sum(x.amount) from bk.payments x
                    where x.user_id = p_id and x.status in ('confirmed', 'reported')), 0))::int
$$;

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
  if not s.late_fee_enabled or exists (select 1 from bk.reminder_runs where month = v_next) then
    return 0;
  end if;
  select * into t from bk.fine_types where id = s.late_fee_type_id;
  for r in
    select p.id, bk.late_owed(p.id) as owed from bk.profiles p
    where p.active and bk.late_owed(p.id) > 0
  loop
    perform bk.notify(array[r.id], 'Husk at betale i dag',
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

-- ---------- Det, appen kalder ----------

create or replace function public.push_info() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  return jsonb_build_object(
    'key', (select vapid_public from bk.push_config where id = 1),
    'devices', (select count(*) from bk.push_subs where user_id = me.id and active));
end
$$;

create or replace function public.save_push_sub(p_endpoint text, p_p256dh text, p_auth text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  if p_endpoint is null or p_endpoint not like 'https://%' or char_length(p_endpoint) > 1000
     or char_length(coalesce(p_p256dh, '')) not between 20 and 200
     or char_length(coalesce(p_auth, '')) not between 8 and 100 then
    perform bk.fail('Telefonen gav en ugyldig adresse til notifikationer. Prøv igen.');
  end if;
  insert into bk.push_subs (user_id, endpoint, p256dh, auth)
  values (me.id, p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
        active = true, fails = 0, updated_at = now();
end
$$;

create or replace function public.drop_push_sub(p_endpoint text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  update bk.push_subs set active = false, updated_at = now()
   where endpoint = p_endpoint and user_id = me.id;
end
$$;

create or replace function public.push_test()
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  if not exists (select 1 from bk.push_subs where user_id = me.id and active) then
    perform bk.fail('Slå notifikationer til først.');
  end if;
  if exists (select 1 from bk.push_queue where user_id = me.id and tag = 'test'
             and created_at > now() - interval '20 seconds') then
    perform bk.fail('Vent lidt, før du sender en ny prøvebesked.');
  end if;
  perform bk.notify(array[me.id], 'Det virker!', 'Her får du besked, når der sker noget i bødekassen.', '#hjem', 'test');
end
$$;

-- ---------- Tidsplan (kun i Supabase; lokalt findes pg_cron ikke) ----------

do $$
begin
  perform cron.schedule('bk-paamindelse', '0 16 28-31 * *', 'select bk.run_pay_reminder()');
  perform cron.schedule('bk-push-koe', '*/10 * * * *', 'select bk.push_kick()');
exception when others then
  raise warning 'Tidsplanen kunne ikke oprettes: %', sqlerrm;
end
$$;

-- Rettighederne ligger i 010b_rettigheder.sql (køres i Supabase SQL Editor).
