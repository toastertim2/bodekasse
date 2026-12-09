-- =====================================================================
-- Områdets Bødekasse – vælg selv dine notifikationer (Tims ønske 9. december 2026)
--
-- Hver besked har en slags. Man kan slå hver slags til og fra under Min profil.
-- Fra start: til for bøder, indsigelser, påmindelse og det, ens rolle skal
-- (forslag til bøderådet, betalinger til kassereren, slettede bøder til admin).
-- Fra for afgjorte betalinger, kommentarer og svar på bøder, man selv har givet.
-- =====================================================================

alter table bk.profiles add column if not exists push_prefs jsonb not null default '{}'::jsonb;

-- Standardvalg for hver slags.
create or replace function bk.push_defaults() returns jsonb
language sql immutable set search_path = '' as $$
  select '{"boede": true, "indsigelse": true, "paamindelse": true, "forslag": true, "kasse": true,
           "fjernet": true, "betaling": false, "kommentar": false, "givet": false}'::jsonb
$$;

-- Som bk.notify, men kun til dem, der har den slags slået til.
create or replace function bk.notify_kind(p_kind text, p_users uuid[], p_title text, p_body text,
                                          p_url text default '', p_tag text default '')
returns void language sql volatile security definer set search_path = '' as $$
  select bk.notify(array(
      select p.id from bk.profiles p
      where p.id = any (p_users)
        and coalesce((bk.push_defaults() || p.push_prefs) ->> p_kind, 'true')::boolean),
    p_title, p_body, p_url, p_tag)
$$;

create or replace function bk.push_on_fine() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_url  text := '#boede-' || new.id;
  v_amt  text := ' (' || bk.kr(new.amount) || ')';
begin
  -- Nyt forslag: bøderådet, undtagen den der foreslog.
  if tg_op = 'INSERT' and new.status = 'pending' then
    perform bk.notify_kind('forslag', bk.council_except(array[new.proposer_id]), 'Nyt bødeforslag',
      bk.name_of(new.proposer_id) || ' foreslår ' || new.title || v_amt || ' til '
      || case when new.recipient_id = new.proposer_id then 'sig selv' else bk.name_of(new.recipient_id) end || '.',
      '#styring-raad', 'forslag-' || new.id);
  end if;

  -- Et forslag, der bliver afgjort i samme omgang (fx "giv og godkend med det samme"), skal
  -- ikke sendes til bøderådet. Køen sendes først, når alt er gemt, så den kan nås at blive stoppet.
  if tg_op = 'UPDATE' and old.status = 'pending' and new.status <> 'pending' then
    update bk.push_queue set sent_at = now(), result = 'ikke nødvendig'
     where tag = 'forslag-' || new.id and sent_at is null and created_at > now() - interval '1 minute';
  end if;

  -- Bøden er givet (godkendt): den, der fik den. Ikke hvis man selv gav eller godkendte den.
  if new.status = 'approved' and (tg_op = 'INSERT' or old.status = 'pending')
     and new.recipient_id is distinct from new.proposer_id
     and new.recipient_id is distinct from new.decided_by then
    perform bk.notify_kind('boede', array[new.recipient_id], 'Du har fået en bøde',
      new.title || v_amt || case when new.proposer_id is null then '. ' || new.reason
                                 else ' fra ' || bk.name_of(new.proposer_id) || '.' end,
      v_url, 'boede-' || new.id);
  end if;

  -- Forslaget er afgjort: den, der foreslog (hvis det var en anden, der afgjorde det).
  if tg_op = 'UPDATE' and old.status = 'pending' and new.status in ('approved', 'rejected')
     and new.proposer_id is not null and new.proposer_id is distinct from new.decided_by
     and new.proposer_id <> new.recipient_id then
    perform bk.notify_kind('givet', array[new.proposer_id],
      case when new.status = 'approved' then 'Din bøde er godkendt' else 'Dit forslag blev afvist' end,
      new.title || v_amt || ' til ' || bk.name_of(new.recipient_id)
      || case when new.status = 'rejected' then '. Hvorfor: ' || new.decision_note else '.' end,
      v_url, 'boede-' || new.id);
  end if;

  -- En godkendt bøde er fjernet.
  if tg_op = 'UPDATE' and old.status = 'approved' and new.status = 'annulled' then
    if new.decision_note not like 'Indsigelse godkendt:%' and new.recipient_id is distinct from new.decided_by then
      perform bk.notify_kind('boede', array[new.recipient_id], 'Din bøde er fjernet',
        new.title || v_amt || ' er fjernet af ' || bk.name_of(new.decided_by) || '. Hvorfor: ' || new.decision_note,
        v_url, 'boede-' || new.id);
    end if;
    -- Slettet af en anden end giveren: administratorerne.
    if new.decided_by is distinct from new.proposer_id then
      perform bk.notify_kind('fjernet', array(select id from bk.profiles where active and is_admin and id <> new.decided_by),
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

create or replace function bk.push_on_objection() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  f bk.fines;
begin
  select * into f from bk.fines where id = new.fine_id;
  if tg_op = 'INSERT' then
    perform bk.notify_kind('indsigelse', bk.elders_except(array[new.user_id, f.proposer_id]), 'Ny indsigelse',
      bk.name_of(new.user_id) || ' gør indsigelse mod ' || f.title || ' (' || bk.kr(f.amount) || '): ' || new.reason,
      '#styring-indsigelser', 'indsigelse');
    if f.proposer_id is not null and f.proposer_id <> new.user_id then
      perform bk.notify_kind('indsigelse', array[f.proposer_id], 'Indsigelse mod din bøde',
        bk.name_of(new.user_id) || ' gør indsigelse mod ' || f.title || '. Ældsterådet afgør den.',
        '#boede-' || f.id, 'boede-' || f.id);
    end if;
  elsif old.status = 'pending' and new.status in ('accepted', 'rejected') then
    perform bk.notify_kind('indsigelse', array[new.user_id],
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
    perform bk.notify_kind('kasse', v_cash, 'Ny betaling',
      bk.name_of(new.user_id) || ' har betalt ' || bk.kr(new.amount) || ' Tjek MobilePay Box og bekræft betalingen.',
      '#styring-kasse', 'kasse');
  elsif tg_op = 'INSERT' and new.status = 'confirmed' and new.created_by <> new.user_id then
    perform bk.notify_kind('betaling', array[new.user_id], 'Betaling registreret',
      bk.name_of(new.created_by) || ' har registreret din betaling på ' || bk.kr(new.amount), '#hjem', 'betaling');
  elsif tg_op = 'UPDATE' and old.status = 'reported' and new.status in ('confirmed', 'rejected')
        and new.handled_by is distinct from new.user_id then
    perform bk.notify_kind('betaling', array[new.user_id],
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

create or replace function bk.push_on_comment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  f bk.fines;
begin
  select * into f from bk.fines where id = new.fine_id;
  perform bk.notify_kind('kommentar', array(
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

create or replace function public.push_info() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  return jsonb_build_object(
    'key', (select vapid_public from bk.push_config where id = 1),
    'devices', (select count(*) from bk.push_subs where user_id = me.id and active),
    'prefs', bk.push_defaults() || me.push_prefs);
end
$$;

create or replace function public.save_push_prefs(p_prefs jsonb)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me    bk.profiles := bk.me();
  v     jsonb := '{}'::jsonb;
  k     text;
begin
  for k in select jsonb_object_keys(bk.push_defaults()) loop
    if jsonb_typeof(p_prefs -> k) = 'boolean' then
      v := v || jsonb_build_object(k, p_prefs -> k);
    end if;
  end loop;
  update bk.profiles set push_prefs = push_prefs || v where id = me.id;
end
$$;

-- Rettighederne ligger i 012b_rettigheder.sql (køres i Supabase SQL Editor).
