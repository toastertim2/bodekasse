-- Bødekassen – tidsplan (kun i Supabase, ikke i de lokale tests).
-- Kører bøden for sen betaling kl. 00.05 UTC den 1. i hver måned (01.05 eller 02.05 dansk tid).
do $$
begin
  create extension if not exists pg_cron with schema pg_catalog;
  perform cron.schedule('bk-sen-betaling', '5 0 1 * *', 'select bk.run_late_fees()');
exception when others then
  raise warning 'Tidsplanen kunne ikke oprettes: %', sqlerrm;
end
$$;
