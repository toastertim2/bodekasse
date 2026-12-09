-- =====================================================================
-- Områdets Bødekasse – indsigelse, kommentarer og reaktioner (Tims ønsker 9. december 2026)
--
-- Indsigelse: Den, der har fået en godkendt bøde, kan gøre indsigelse én gang
-- og skal skrive hvorfor. Et medlem af bøderådet afgør den, men ikke den, der
-- gav bøden, og ikke en selv. Får man medhold, bliver bøden slettet. Får man
-- ikke medhold, bliver beløbet dobbelt. Mens indsigelsen venter, tæller bøden
-- ikke med, når bøden for sen betaling gives d. 1.
--
-- Kommentarer og reaktioner: Alle kan skrive kommentarer og give én reaktion
-- (emoji) på hver bøde. Man kan skjule sine egne kommentarer, og en
-- administrator kan skjule alle.
--
-- Bødelisten: Bøderådet må også tilføje, rette og arkivere bøder. Kun
-- administratorer kan slette dem.
-- =====================================================================

-- Dobbelt takst kan gøre en bøde dyrere end de 10.000 kr., man kan give.
alter table bk.fines drop constraint if exists fines_amount_check;
alter table bk.fines add constraint fines_amount_check check (amount between 1 and 20000);

create table if not exists bk.objections (
  id             bigint generated always as identity primary key,
  fine_id        bigint not null unique references bk.fines (id),
  user_id        uuid not null references bk.profiles (id),
  reason         text not null check (char_length(reason) between 3 and 500),
  status         text not null default 'pending'
                 check (status in ('pending', 'accepted', 'rejected', 'withdrawn')),
  old_amount     integer not null,             -- bødens beløb, da indsigelsen blev afgjort
  decided_by     uuid references bk.profiles (id),
  decided_at     timestamptz,
  decision_note  text not null default '',
  created_at     timestamptz not null default now()
);
create index if not exists objections_status on bk.objections (status);

create table if not exists bk.fine_comments (
  id          bigint generated always as identity primary key,
  fine_id     bigint not null references bk.fines (id),
  user_id     uuid not null references bk.profiles (id),
  body        text not null check (char_length(body) between 1 and 500),
  hidden      boolean not null default false,
  hidden_by   uuid references bk.profiles (id),
  created_at  timestamptz not null default now()
);
create index if not exists fine_comments_fine on bk.fine_comments (fine_id);

-- Én reaktion pr. person pr. bøde. emoji = null betyder, at den er fjernet igen.
create table if not exists bk.fine_reactions (
  fine_id     bigint not null references bk.fines (id),
  user_id     uuid not null references bk.profiles (id),
  emoji       text,
  updated_at  timestamptz not null default now(),
  primary key (fine_id, user_id)
);

alter table bk.objections enable row level security;
alter table bk.fine_comments enable row level security;
alter table bk.fine_reactions enable row level security;

-- ---------- Indsigelse ----------

create or replace function public.object_fine(p_id bigint, p_reason text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me       bk.profiles := bk.me();
  f        bk.fines;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  select * into f from bk.fines where id = p_id for update;
  if f.id is null or f.recipient_id <> me.id then
    perform bk.fail('Du kan kun gøre indsigelse mod dine egne bøder.');
  end if;
  if f.status <> 'approved' then
    perform bk.fail('Du kan kun gøre indsigelse mod en godkendt bøde.');
  end if;
  if exists (select 1 from bk.objections where fine_id = f.id) then
    perform bk.fail('Du har allerede gjort indsigelse mod den her bøde. Det kan man kun én gang.');
  end if;
  if char_length(v_reason) < 3 or char_length(v_reason) > 500 then
    perform bk.fail('Skriv, hvorfor du mener, bøden er forkert (3-500 tegn).');
  end if;
  insert into bk.objections (fine_id, user_id, reason, old_amount)
  values (f.id, me.id, v_reason, f.amount);
  perform bk.log(me.id, me.name || ' gjorde indsigelse mod bøde #' || f.id || ': ' || f.title
    || ' (' || bk.kr(f.amount) || '). Begrundelse: ' || v_reason || '.');
end
$$;

create or replace function public.withdraw_objection(p_id bigint)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
  o  bk.objections;
begin
  select * into o from bk.objections where fine_id = p_id for update;
  if o.id is null or o.user_id <> me.id then
    perform bk.fail('Du kan kun trække din egen indsigelse tilbage.');
  end if;
  if o.status <> 'pending' then
    perform bk.fail('Indsigelsen er allerede afgjort.');
  end if;
  update bk.objections set status = 'withdrawn', decided_at = now() where id = o.id;
  perform bk.log(me.id, me.name || ' trak sin indsigelse mod bøde #' || o.fine_id || ' tilbage.');
end
$$;

create or replace function public.decide_objection(p_id bigint, p_accept boolean, p_note text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  o      bk.objections;
  f      bk.fines;
  v_note text := trim(coalesce(p_note, ''));
  v_new  integer;
begin
  if not bk.can_council(me) then
    perform bk.fail('Kun bøderådet kan afgøre indsigelser.');
  end if;
  select * into o from bk.objections where fine_id = p_id for update;
  if o.id is null then
    perform bk.fail('Indsigelsen findes ikke.');
  end if;
  if o.status <> 'pending' then
    perform bk.fail('Indsigelsen er allerede afgjort eller trukket tilbage.');
  end if;
  select * into f from bk.fines where id = o.fine_id for update;
  if f.status <> 'approved' then
    perform bk.fail('Bøden er ikke længere godkendt, så indsigelsen kan ikke afgøres.');
  end if;
  if f.recipient_id = me.id then
    perform bk.fail('Du kan ikke afgøre en indsigelse mod din egen bøde.');
  end if;
  if f.proposer_id = me.id then
    perform bk.fail('Du gav selv bøden, så et andet medlem af bøderådet skal afgøre indsigelsen.');
  end if;
  if char_length(v_note) < 3 or char_length(v_note) > 300 then
    perform bk.fail('Skriv kort, hvorfor du afgør det sådan (3-300 tegn).');
  end if;

  if p_accept then
    update bk.fines set status = 'annulled', decided_by = me.id, decided_at = now(),
                        decision_note = 'Indsigelse godkendt: ' || v_note
     where id = f.id;
    perform bk.log(me.id, me.name || ' gav ' || bk.name_of(f.recipient_id)
      || ' medhold i indsigelsen mod bøde #' || f.id || ': ' || f.title || ' (' || bk.kr(f.amount)
      || '). Bøden er slettet. Note: ' || v_note || '.');
  else
    v_new := least(f.amount * 2, 20000);
    update bk.fines set amount = v_new where id = f.id;
    perform bk.log(me.id, me.name || ' afviste ' || bk.name_of(f.recipient_id)
      || 's indsigelse mod bøde #' || f.id || ': ' || f.title || '. Beløbet er fordoblet fra '
      || bk.kr(f.amount) || ' til ' || bk.kr(v_new) || '. Note: ' || v_note || '.');
  end if;
  update bk.objections
     set status = case when p_accept then 'accepted' else 'rejected' end,
         old_amount = f.amount, decided_by = me.id, decided_at = now(), decision_note = v_note
   where id = o.id;
end
$$;

-- ---------- Kommentarer og reaktioner ----------

create or replace function public.add_comment(p_fine bigint, p_body text)
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  v_body text := trim(coalesce(p_body, ''));
  v_id   bigint;
begin
  if not exists (select 1 from bk.fines where id = p_fine) then
    perform bk.fail('Bøden findes ikke.');
  end if;
  if char_length(v_body) < 1 then
    perform bk.fail('Skriv en kommentar først.');
  end if;
  if char_length(v_body) > 500 then
    perform bk.fail('En kommentar må højst være 500 tegn.');
  end if;
  if (select count(*) from bk.fine_comments
      where user_id = me.id and created_at > now() - interval '1 minute') >= 10 then
    perform bk.fail('Du skriver lidt hurtigt. Vent et øjeblik og prøv igen.');
  end if;
  insert into bk.fine_comments (fine_id, user_id, body) values (p_fine, me.id, v_body)
  returning id into v_id;
  return v_id;
end
$$;

create or replace function public.hide_comment(p_id bigint)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
  c  bk.fine_comments;
begin
  select * into c from bk.fine_comments where id = p_id for update;
  if c.id is null or c.hidden then
    perform bk.fail('Kommentaren findes ikke.');
  end if;
  if c.user_id <> me.id and not me.is_admin then
    perform bk.fail('Du kan kun fjerne dine egne kommentarer.');
  end if;
  update bk.fine_comments set hidden = true, hidden_by = me.id where id = c.id;
  if c.user_id <> me.id then
    perform bk.log(me.id, me.name || ' fjernede en kommentar fra ' || bk.name_of(c.user_id)
      || ' på bøde #' || c.fine_id || ': "' || c.body || '".');
  end if;
end
$$;

create or replace function public.react_fine(p_fine bigint, p_emoji text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me      bk.profiles := bk.me();
  v_emoji text := nullif(trim(coalesce(p_emoji, '')), '');
begin
  if not exists (select 1 from bk.fines where id = p_fine) then
    perform bk.fail('Bøden findes ikke.');
  end if;
  if v_emoji is not null and v_emoji <> all (array['😂', '👍', '👎', '🔥', '😮', '🤡']) then
    perform bk.fail('Den reaktion findes ikke.');
  end if;
  insert into bk.fine_reactions as r (fine_id, user_id, emoji, updated_at)
  values (p_fine, me.id, v_emoji, now())
  on conflict (fine_id, user_id) do update
    set emoji = case when r.emoji is not distinct from excluded.emoji then null else excluded.emoji end,
        updated_at = now();
end
$$;

-- ---------- Bøderådet må også tilføje og rette bøder på bødelisten (Tims ønske) ----------

create or replace function public.admin_save_fine_type(p_id bigint, p_title text, p_description text,
                                            p_amount integer, p_active boolean, p_sort integer)
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  me      bk.profiles := bk.me();
  o     bk.fine_types;
  v_title text := regexp_replace(trim(coalesce(p_title, '')), '\s+', ' ', 'g');
  v_desc  text := trim(coalesce(p_description, ''));
  v_id    bigint;
begin
  if not bk.can_council(me) then
    perform bk.fail('Kun bøderådet og administratorer kan ændre bødelisten.');
  end if;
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

-- ---------- Sen betaling: bøder med en indsigelse, der venter, tæller ikke med ----------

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

-- ---------- Appens data: indsigelser, kommentarer og reaktioner ----------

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
      'must_change_password', me.must_change_password,
      'removed_seen_at', case when v_admin then me.removed_seen_at end),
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

-- Rettighederne ligger i 009b_rettigheder.sql (køres i Supabase SQL Editor).
