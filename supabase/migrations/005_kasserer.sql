-- Bødekassen – kassereren må bekræfte, registrere og fortryde sine egne betalinger (Tims beslutning 9. december 2026).
-- Der er kun én kasserer, og det er ham, der har MobilePay-boksen.

create or replace function public.register_payment(p_user uuid, p_amount integer, p_method text,
                                        p_note text default '')
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  v_note text := trim(coalesce(p_note, ''));
  v_id   bigint;
begin
  if not bk.can_cash(me) then
    perform bk.fail('Kun kassereren kan registrere betalinger.');
  end if;
  if not exists (select 1 from bk.profiles where id = p_user) then
    perform bk.fail('Personen findes ikke.');
  end if;
  if p_amount is null or p_amount < 1 or p_amount > 100000 then
    perform bk.fail('Beløbet skal være mellem 1 og 100.000 kr.');
  end if;
  if coalesce(p_method, '') not in ('mobilepay', 'kontant', 'andet') then
    perform bk.fail('Ukendt betalingsmåde.');
  end if;
  if char_length(v_note) > 300 then
    perform bk.fail('Bemærkningen må højst være 300 tegn.');
  end if;
  insert into bk.payments (user_id, amount, method, status, note, created_by, handled_by, handled_at)
  values (p_user, p_amount, p_method, 'confirmed', v_note, me.id, me.id, now())
  returning id into v_id;
  perform bk.log(me.id, me.name || ' registrerede en betaling på ' || bk.kr(p_amount) || ' ('
    || p_method || ') fra ' || bk.name_of(p_user) || '.');
  return v_id;
end
$$;

create or replace function public.handle_payment(p_id bigint, p_confirm boolean,
                                      p_amount integer default null, p_note text default '')
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me       bk.profiles := bk.me();
  x        bk.payments;
  v_amount integer;
  v_note   text := trim(coalesce(p_note, ''));
begin
  if not bk.can_cash(me) then
    perform bk.fail('Kun kassereren kan bekræfte betalinger.');
  end if;
  select * into x from bk.payments where id = p_id for update;
  if x.id is null or x.status <> 'reported' then
    perform bk.fail('Betalingen venter ikke længere på at blive bekræftet.');
  end if;
  v_amount := coalesce(p_amount, x.amount);
  if v_amount < 1 or v_amount > 100000 then
    perform bk.fail('Beløbet skal være mellem 1 og 100.000 kr.');
  end if;
  if char_length(v_note) > 300 then
    perform bk.fail('Bemærkningen må højst være 300 tegn.');
  end if;
  update bk.payments
     set status = case when p_confirm then 'confirmed' else 'rejected' end,
         amount = case when p_confirm then v_amount else amount end,
         handled_by = me.id, handled_at = now(), handled_note = v_note
   where id = x.id;
  perform bk.log(me.id, me.name || case when p_confirm then ' bekræftede' else ' afviste' end
    || ' en betaling på ' || bk.kr(case when p_confirm then v_amount else x.amount end)
    || ' fra ' || bk.name_of(x.user_id)
    || case when p_confirm and v_amount <> x.amount
            then ' (meldt som ' || bk.kr(x.amount) || ')' else '' end
    || case when v_note <> '' then '. Note: ' || v_note else '' end || '.');
end
$$;

create or replace function public.cancel_payment(p_id bigint, p_note text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me     bk.profiles := bk.me();
  x      bk.payments;
  v_note text := trim(coalesce(p_note, ''));
begin
  if not bk.can_cash(me) then
    perform bk.fail('Kun kassereren kan fortryde betalinger.');
  end if;
  select * into x from bk.payments where id = p_id for update;
  if x.id is null or x.status <> 'confirmed' then
    perform bk.fail('Kun bekræftede betalinger kan fortrydes.');
  end if;
  if char_length(v_note) < 3 or char_length(v_note) > 300 then
    perform bk.fail('Skriv kort, hvorfor betalingen fortrydes (3-300 tegn).');
  end if;
  update bk.payments set status = 'cancelled', handled_by = me.id, handled_at = now(),
                         handled_note = v_note
   where id = x.id;
  perform bk.log(me.id, me.name || ' fortrød en betaling på ' || bk.kr(x.amount) || ' fra '
    || bk.name_of(x.user_id) || '. Note: ' || v_note || '.');
end
$$;
