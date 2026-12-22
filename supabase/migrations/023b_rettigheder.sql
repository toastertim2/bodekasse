-- Kør i Supabase SQL Editor: kun indloggede må kalde den nye funktion (den tjekker selv, at man er administrator).
revoke all on function public.admin_set_season(boolean) from public, anon;
grant execute on function public.admin_set_season(boolean) to authenticated;
