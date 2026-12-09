-- Tallet på ikonet: en bøde med en indsigelse, der venter, skal hverken tælle som ubetalt
-- eller med i summen, der sammenlignes med betalingerne (fejl fundet af Tim 9/12-2026).
create or replace function bk.badge_count(p_user uuid) returns integer
language sql stable security definer set search_path = '' as $$
  with me as (select * from bk.profiles where id = p_user and active),
  paid as (select coalesce(sum(x.amount), 0) as t from bk.payments x
           where x.user_id = p_user and x.status in ('confirmed', 'reported')),
  mine as (select f.id, sum(f.amount) over (order by f.decided_at, f.id) as cum
           from bk.fines f where f.recipient_id = p_user and f.status = 'approved'
             and not exists (select 1 from bk.objections o where o.fine_id = f.id and o.status = 'pending'))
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
    + (select count(*) from mine, paid, me where mine.cum > paid.t)
  )::int, 0)
$$;
