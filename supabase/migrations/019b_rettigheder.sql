-- Kør i Supabase SQL Editor: kun indloggede må kalde snooze_export.
revoke all on function public.snooze_export(integer) from public, anon;
grant execute on function public.snooze_export(integer) to authenticated;
