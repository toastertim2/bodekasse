-- Områdets Bødekasse – rettigheder til profilbilleder. Kør i Supabase SQL Editor efter 013_profilbillede.sql.
revoke all on table bk.avatars from public, anon, authenticated;
revoke all on function public.avatars(jsonb), public.save_avatar(text), public.admin_clear_avatar(uuid) from public, anon;
grant execute on function public.avatars(jsonb), public.save_avatar(text), public.admin_clear_avatar(uuid) to authenticated;
