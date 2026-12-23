-- =====================================================================
-- Områdets Bødekasse – Tims ønske 23/12-2026:
--   Den samme bødekonge overalt. Appen (v1.16.0) kårer den med flest bøder,
--   og flest kroner, hvis to har lige mange. Månedens opgørelse følger nu samme regel.
-- =====================================================================

-- Som i 023, men bødekongen findes efter antal bøder i stedet for kroner.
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
  order by count(*) desc, sum(f.amount) desc, lower(bk.name_of(f.recipient_id))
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
    v_body := 'Månedens bødekonge: ' || bk.name_of(v_king.id) || ' med ' || v_king.n
      || case when v_king.n = 1 then ' bøde (' else ' bøder (' end || bk.kr(v_king.total) || '). Der blev givet ' || v_nfines || case when v_nfines = 1 then ' bøde' else ' bøder' end
      || ' for i alt ' || bk.kr(v_fined) || ', og kassen fik ' || bk.kr(v_in) || ' ind.';
  end if;
  select coalesce(array_agg(p.id), '{}') into v_users from bk.profiles p where p.active;
  perform bk.notify_kind('opgoerelse', v_users, 'Sådan gik ' || v_mname, v_body, '#saldo-rangliste', 'opgoerelse');
  update bk.settings set summary_month = v_month where id = 1;
  perform bk.log(null, 'Områdets Bødekasse sendte opgørelsen for ' || v_mname || ': ' || v_body);
  return coalesce(array_length(v_users, 1), 0);
end
$$;
