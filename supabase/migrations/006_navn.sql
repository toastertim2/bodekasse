-- Områdets Bødekasse – nyt navn i loggen, når bøden for sen betaling gives automatisk (9. december 2026).
-- Kun teksten er ændret; rettighederne på funktionen bliver, som de var.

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
    case when p_actor is null then 'Områdets Bødekasse' else bk.name_of(p_actor) end
    || case when v_n = 0 then ' tjekkede sen betaling den ' || v_label || ': ingen skyldte penge.'
            else ' gav ' || v_n || case when v_n = 1 then ' bøde' else ' bøder' end
                 || ' for sen betaling den ' || v_label || ' (' || bk.kr(v_total) || ' i alt).' end);
  return v_n;
end
$$;
