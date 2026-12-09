-- Områdets Bødekasse – rettighed til den nye funktion. Kør i Supabase SQL Editor efter 008_slettet.sql.
revoke all on function public.admin_seen_removed() from public, anon, authenticated;
grant execute on function public.admin_seen_removed() to authenticated;
