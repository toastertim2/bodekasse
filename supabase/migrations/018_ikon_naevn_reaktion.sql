-- =====================================================================
-- Områdets Bødekasse – tal på app-ikonet, @nævn i kommentarer og besked om reaktioner
-- (Tims ønsker 9. december 2026)
-- =====================================================================

-- Nye slags beskeder: "naevnt" (nogen nævnte dig, til fra start) og "reaktion" (fra fra start).
create or replace function bk.push_defaults() returns jsonb
language sql immutable set search_path = '' as $$
  select '{"boede": true, "indsigelse": true, "paamindelse": true, "forslag": true, "kasse": true,
           "fjernet": true, "betaling": false, "kommentar": false, "givet": false,
           "backup": true, "opgoerelse": true, "naevnt": true, "reaktion": false}'::jsonb
$$;

-- ---------- Tal på app-ikonet ----------
-- Det samme tal, som appen selv viser: ting man skal tage sig af (godkende, afgøre,
-- bekræfte, slettede bøder for admin) + egne bøder, der ikke er betalt endnu.
-- Edge-funktionen sender tallet med hver notifikation, så ikonet passer, også når appen er lukket.
create or replace function bk.badge_count(p_user uuid) returns integer
language sql stable security definer set search_path = '' as $$
  with me as (select * from bk.profiles where id = p_user and active),
  paid as (select coalesce(sum(x.amount), 0) as t from bk.payments x
           where x.user_id = p_user and x.status in ('confirmed', 'reported')),
  mine as (select f.id, sum(f.amount) over (order by f.decided_at, f.id) as cum
           from bk.fines f where f.recipient_id = p_user and f.status = 'approved')
  select coalesce((
      (select count(*) from bk.fines f, me where (me.is_admin or me.is_council) and f.status = 'pending')
    + (select count(*) from bk.fines f join bk.objections o on o.fine_id = f.id and o.status = 'pending', me
        where (me.is_admin or me.is_elder) and f.status = 'approved'
          and f.recipient_id <> p_user and f.proposer_id is distinct from p_user)
    + (select count(*) from bk.payments x, me where (me.is_admin or me.is_cashier) and x.status = 'reported')
    + (select count(*) from bk.fines f, me
        where me.is_admin and f.status = 'annulled' and f.decided_by is not null
          and f.decided_by is distinct from f.proposer_id and f.decided_by <> p_user
          and f.decided_at > coalesce(me.removed_seen_at, '-infinity'::timestamptz))
    + (select count(*) from mine, paid, me where mine.cum > paid.t
        and not exists (select 1 from bk.objections o where o.fine_id = mine.id and o.status = 'pending'))
  )::int, 0)
$$;

-- ---------- @nævn i kommentarer ----------

create or replace function bk.re_escape(p text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(coalesce(p, ''), '([.^$*+?()\[\]{}|\\-])', '\\\1', 'g')
$$;

-- Hvem er nævnt i en tekst? "@Fulde Navn", eller "@Fornavn", hvis ingen andre har det fornavn.
-- De længste navne findes først og fjernes fra teksten, så "@Bo Hansen" ikke også rammer en "Bo".
create or replace function bk.mentioned(p_body text) returns uuid[]
language plpgsql stable set search_path = '' as $$
declare
  t   text := coalesce(p_body, '');
  ids uuid[] := '{}';
  r   record;
  re  text;
begin
  if position('@' in t) = 0 then
    return ids;
  end if;
  for r in
    select p.id, n.label from bk.profiles p
    cross join lateral (values (p.name), (split_part(p.name, ' ', 1))) n(label)
    where p.active and (n.label = p.name or (select count(*) from bk.profiles q where q.active
            and lower(split_part(q.name, ' ', 1)) = lower(split_part(p.name, ' ', 1))) = 1)
    order by length(n.label) desc
  loop
    re := '@' || bk.re_escape(r.label) || '($|[^[:alnum:]æøåÆØÅ])';
    if t ~* re then
      ids := ids || r.id;
      t := regexp_replace(t, re, '\1', 'gi');
    end if;
  end loop;
  return array(select distinct x from unnest(ids) x);
end
$$;

create or replace function bk.push_on_comment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  f   bk.fines;
  v_m uuid[];
begin
  select * into f from bk.fines where id = new.fine_id;
  v_m := array(select x from unnest(bk.mentioned(new.body)) x where x <> new.user_id);
  if cardinality(v_m) > 0 then
    perform bk.notify_kind('naevnt', v_m, bk.name_of(new.user_id) || ' nævnte dig',
      left(new.body, 200), '#boede-' || f.id, 'kommentar-' || f.id);
  end if;
  -- De andre (modtager, giver og dem, der har kommenteret) får den almindelige besked.
  perform bk.notify_kind('kommentar', array(
      select distinct x from unnest(array[f.recipient_id, f.proposer_id]
                           || array(select c.user_id from bk.fine_comments c
                                    where c.fine_id = f.id and not c.hidden)) x
      where x is not null and x <> new.user_id and x <> all (v_m)),
    bk.name_of(new.user_id) || ' skrev om ' || f.title,
    left(new.body, 200), '#boede-' || f.id, 'kommentar-' || f.id);
  return null;
exception when others then
  raise warning 'Push om kommentar fejlede: %', sqlerrm;
  return null;
end
$$;

-- ---------- Besked om reaktioner ----------
-- Kun første gang en person giver en bestemt emoji på en bøde (ikke hvis man trykker af og på igen).

create or replace function bk.push_on_reaction() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  f bk.fines;
  v_who text := bk.name_of(new.user_id);
begin
  if not new.active then
    return null;
  end if;
  select * into f from bk.fines where id = new.fine_id;
  if f.recipient_id <> new.user_id then
    perform bk.notify_kind('reaktion', array[f.recipient_id], v_who || ' reagerede ' || new.emoji,
      'På din bøde "' || f.title || '"', '#boede-' || f.id, 'reaktion-' || f.id);
  end if;
  if f.proposer_id is not null and f.proposer_id <> f.recipient_id and f.proposer_id <> new.user_id then
    perform bk.notify_kind('reaktion', array[f.proposer_id], v_who || ' reagerede ' || new.emoji,
      'På bøden "' || f.title || '", som du gav ' || bk.name_of(f.recipient_id), '#boede-' || f.id, 'reaktion-' || f.id);
  end if;
  return null;
exception when others then
  raise warning 'Push om reaktion fejlede: %', sqlerrm;
  return null;
end
$$;

create or replace trigger push_on_reaction after insert on bk.reactions
  for each row execute function bk.push_on_reaction();
