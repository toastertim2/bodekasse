-- Områdets Bødekasse – rettigheder til Ældsteråd-funktionen. Kør i Supabase SQL Editor efter 011_aeldsteraad.sql.
revoke all on function public.admin_set_elder(uuid, boolean) from public, anon, authenticated;
grant execute on function public.admin_set_elder(uuid, boolean) to authenticated;
revoke all on function bk.elders_except(uuid[]) from public, anon, authenticated;
