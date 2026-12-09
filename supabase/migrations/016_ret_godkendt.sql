-- =====================================================================
-- Områdets Bødekasse – bøderådet kan også rette godkendte bøder (Tims ønske 9. december 2026)
--
-- Hvem må rette en bøde?
--   * Den, der gav bøden, så længe den venter på bøderådet.
--   * Bøderådet (og admin), både når den venter, og når den er godkendt.
--     Bøderådet kan ikke rette bøder til sig selv, når de er godkendt (de må heller ikke sætte dem ned),
--     og ikke en bøde med en indsigelse, der venter på ældsterådet.
-- Bliver beløbet på en godkendt bøde ændret, får modtageren besked.
-- Er bøden betalt, og beløbet sættes ned, bliver det overskydende til penge til gode.
-- =====================================================================

create or replace function public.edit_fine(p_id bigint, p_quantity integer, p_amount integer,
                                            p_reason text, p_date date)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me       bk.profiles := bk.me();
  f        bk.fines;
  v_reason text := trim(coalesce(p_reason, ''));
  v_date   date;
  v_change text[] := '{}';
  v_msg    text;
begin
  select * into f from bk.fines where id = p_id for update;
  if f.id is null then
    perform bk.fail('Bøden findes ikke.');
  end if;
  if f.status = 'pending' then
    if f.proposer_id is distinct from me.id and not bk.can_council(me) then
      perform bk.fail('Kun den, der gav bøden, og bøderådet kan rette den.');
    end if;
  elsif f.status = 'approved' then
    if not bk.can_council(me) then
      perform bk.fail('Bøden er godkendt. Kun bøderådet kan rette den nu.');
    end if;
    if f.recipient_id = me.id then
      perform bk.fail('Du kan ikke rette en godkendt bøde til dig selv. Bed en anden fra bøderådet.');
    end if;
    if exists (select 1 from bk.objections o where o.fine_id = f.id and o.status = 'pending') then
      perform bk.fail('Bøden har en indsigelse, der venter på ældsterådet. Den kan rettes, når den er afgjort.');
    end if;
  else
    perform bk.fail('Bøden er afvist, trukket tilbage eller fjernet og kan ikke rettes.');
  end if;
  v_date := coalesce(p_date, f.happened_on);
  if p_quantity is null or p_quantity < 1 or p_quantity > 999 then
    perform bk.fail('Antal skal være mellem 1 og 999.');
  end if;
  if p_amount is null or p_amount < 1 or p_amount > 10000 then
    perform bk.fail('Beløbet skal være mellem 1 og 10.000 kr.');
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
  if p_amount <> f.amount or p_quantity <> f.quantity then
    v_change := v_change || ('beløb ' || bk.kr(f.amount) || ' til ' || bk.kr(p_amount));
  end if;
  if v_reason is distinct from coalesce(f.reason, '') then v_change := v_change || 'teksten'::text; end if;
  if v_date is distinct from f.happened_on then v_change := v_change || 'datoen'::text; end if;
  if cardinality(v_change) = 0 then
    return;
  end if;
  update bk.fines set quantity = p_quantity, amount = p_amount, reason = v_reason, happened_on = v_date
  where id = f.id;
  v_msg := array_to_string(v_change, ', ');
  perform bk.log(me.id, me.name || ' rettede ' || case when f.status = 'approved' then 'den godkendte ' else '' end
    || 'bøde #' || f.id || ' til ' || bk.name_of(f.recipient_id)
    || ' (' || f.title || '): ' || v_msg || case when right(v_msg, 1) = '.' then '' else '.' end);
  if f.status = 'approved' and p_amount <> f.amount and f.recipient_id <> me.id then
    perform bk.notify_kind('boede', array[f.recipient_id], 'Din bøde er rettet',
      me.name || ' rettede "' || f.title || '" fra ' || bk.kr(f.amount) || ' til ' || bk.kr(p_amount),
      '#boede-' || f.id, 'boede-' || f.id);
  end if;
end
$$;
