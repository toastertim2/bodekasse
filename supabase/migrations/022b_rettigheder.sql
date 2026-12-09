-- Kør i Supabase SQL Editor: kun indloggede må kalde de nye funktioner.
revoke all on function public.undo_fines(bigint[]), public.save_box_count(integer), public.confirm_payments(bigint[]) from public, anon;
grant execute on function public.undo_fines(bigint[]), public.save_box_count(integer), public.confirm_payments(bigint[]) to authenticated;
