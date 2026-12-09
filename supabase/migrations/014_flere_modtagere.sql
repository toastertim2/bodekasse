-- =====================================================================
-- Områdets Bødekasse – samme bøde til flere personer (Tims ønske 9. december 2026)
--
-- Én bøde pr. person, med samme bøde, beløb, begrundelse og dato.
-- Alt eller intet: går én af dem galt, bliver ingen af dem givet.
-- =====================================================================

create or replace function public.propose_fines(p_recipients uuid[], p_type bigint, p_quantity integer,
                                                p_amount integer, p_reason text, p_date date default null,
                                                p_approve_now boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  me   bk.profiles := bk.me();
  ids  bigint[] := '{}';
  r    uuid;
begin
  if coalesce(cardinality(p_recipients), 0) = 0 then
    perform bk.fail('Vælg hvem der skal have bøden.');
  end if;
  if cardinality(p_recipients) > 20 then
    perform bk.fail('Du kan højst give den samme bøde til 20 personer ad gangen.');
  end if;
  if (select count(distinct x) from unnest(p_recipients) x) <> cardinality(p_recipients) then
    perform bk.fail('Den samme person er valgt to gange.');
  end if;
  foreach r in array p_recipients loop
    ids := ids || public.propose_fine(r, p_type, p_quantity, p_amount, p_reason, p_date, p_approve_now);
  end loop;
  return to_jsonb(ids);
end
$$;

-- Rettighederne ligger i 014b_rettigheder.sql (køres i Supabase SQL Editor).
