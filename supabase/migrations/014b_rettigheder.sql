-- Områdets Bødekasse – rettigheder til "samme bøde til flere". Kør i Supabase SQL Editor efter 014_flere_modtagere.sql.
revoke all on function public.propose_fines(uuid[], bigint, integer, integer, text, date, boolean) from public, anon;
grant execute on function public.propose_fines(uuid[], bigint, integer, integer, text, date, boolean) to authenticated;
