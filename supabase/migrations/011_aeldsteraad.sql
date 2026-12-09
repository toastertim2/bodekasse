-- =====================================================================
-- Områdets Bødekasse – ny rolle: Ældsteråd (Tims ønske 9. december 2026)
--
-- Ældsterådet afgør indsigelser mod bøder (i stedet for bøderådet).
-- Administratoren kan også. Den, der gav bøden, og den, der fik den, kan
-- stadig ikke afgøre den. Ældsterådet får push om nye indsigelser.
-- =====================================================================

alter table bk.profiles add column if not exists is_elder boolean not null default false;

create or replace function bk.elders_except(p_not uuid[]) returns uuid[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(id), '{}') from bk.profiles
  where active and (is_admin or is_elder) and not (id = any (coalesce(p_not, '{}')))
$$;

create or replace function public.admin_set_elder(p_user uuid, p_elder boolean)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.require_admin();
  u  bk.profiles;
begin
  select * into u from bk.profiles where id = p_user for update;
  if u.id is null then
    perform bk.fail('Personen findes ikke.');
  end if;
  if u.is_elder is distinct from coalesce(p_elder, false) then
    update bk.profiles set is_elder = coalesce(p_elder, false) where id = u.id;
    perform bk.log(me.id, me.name || ' ændrede roller for ' || u.name || ': '
      || case when p_elder then '+' else '-' end || 'ældsteråd.');
  end if;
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
  if not (me.is_admin or me.is_elder) then
    perform bk.fail('Kun ældsterådet kan afgøre indsigelser.');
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
    perform bk.fail('Du gav selv bøden, så et andet medlem af ældsterådet skal afgøre indsigelsen.');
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

create or replace function bk.push_on_objection() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  f bk.fines;
begin
  select * into f from bk.fines where id = new.fine_id;
  if tg_op = 'INSERT' then
    perform bk.notify(bk.elders_except(array[new.user_id, f.proposer_id]), 'Ny indsigelse',
      bk.name_of(new.user_id) || ' gør indsigelse mod ' || f.title || ' (' || bk.kr(f.amount) || '): ' || new.reason,
      '#styring-indsigelser', 'indsigelse');
    if f.proposer_id is not null and f.proposer_id <> new.user_id then
      perform bk.notify(array[f.proposer_id], 'Indsigelse mod din bøde',
        bk.name_of(new.user_id) || ' gør indsigelse mod ' || f.title || '. Ældsterådet afgør den.',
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

-- Rettighederne ligger i 011b_rettigheder.sql (køres i Supabase SQL Editor).
