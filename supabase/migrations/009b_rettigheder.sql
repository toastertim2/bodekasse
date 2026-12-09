-- Områdets Bødekasse – rettigheder til de nye funktioner. Kør i Supabase SQL Editor efter 009_indsigelse.sql.
revoke all on function public.object_fine(bigint, text) from public, anon, authenticated;
grant execute on function public.object_fine(bigint, text) to authenticated;
revoke all on function public.withdraw_objection(bigint) from public, anon, authenticated;
grant execute on function public.withdraw_objection(bigint) to authenticated;
revoke all on function public.decide_objection(bigint, boolean, text) from public, anon, authenticated;
grant execute on function public.decide_objection(bigint, boolean, text) to authenticated;
revoke all on function public.add_comment(bigint, text) from public, anon, authenticated;
grant execute on function public.add_comment(bigint, text) to authenticated;
revoke all on function public.hide_comment(bigint) from public, anon, authenticated;
grant execute on function public.hide_comment(bigint) to authenticated;
revoke all on function public.react_fine(bigint, text) from public, anon, authenticated;
grant execute on function public.react_fine(bigint, text) to authenticated;
revoke all on table bk.objections, bk.fine_comments, bk.fine_reactions from public, anon, authenticated;
