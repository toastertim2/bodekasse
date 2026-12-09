-- Områdets Bødekasse – rettigheder til push-funktionerne. Kør i Supabase SQL Editor efter 010_push.sql.
revoke all on function public.push_info() from public, anon, authenticated;
grant execute on function public.push_info() to authenticated;
revoke all on function public.save_push_sub(text, text, text) from public, anon, authenticated;
grant execute on function public.save_push_sub(text, text, text) to authenticated;
revoke all on function public.drop_push_sub(text) from public, anon, authenticated;
grant execute on function public.drop_push_sub(text) to authenticated;
revoke all on function public.push_test() from public, anon, authenticated;
grant execute on function public.push_test() to authenticated;
revoke all on table bk.push_config, bk.push_subs, bk.push_queue, bk.reminder_runs from public, anon, authenticated;
revoke all on function bk.notify(uuid[], text, text, text, text), bk.push_kick(), bk.run_pay_reminder(),
  bk.late_owed(uuid), bk.council_except(uuid[]) from public, anon, authenticated;

-- Oprydning: sendte beskeder slettes efter 30 dage (kører hver nat kl. 03).
create or replace function bk.push_cleanup() returns void
language sql volatile security definer set search_path = '' as $$
  delete from bk.push_queue where created_at < now() - interval '30 days';
  delete from bk.push_subs where not active and updated_at < now() - interval '90 days';
$$;
revoke all on function bk.push_cleanup() from public, anon, authenticated;
do $$
begin
  perform cron.schedule('bk-push-oprydning', '0 3 * * *', 'select bk.push_cleanup()');
exception when others then
  raise warning 'Tidsplanen kunne ikke oprettes: %', sqlerrm;
end
$$;
