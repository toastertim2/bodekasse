-- Områdets Bødekasse – rettigheder til 015 (backup-påmindelse, ret bøde). Kør i Supabase SQL Editor efter 015_backup_ret_live.sql.
revoke all on function public.mark_export(), public.edit_fine(bigint, integer, integer, text, date) from public, anon;
grant execute on function public.mark_export(), public.edit_fine(bigint, integer, integer, text, date) to authenticated;
revoke all on function bk.run_export_reminder(), bk.run_monthly_summary(), bk.live_ping() from public, anon, authenticated;
