-- Områdets Bødekasse – rettigheder til notifikationsvalg. Kør i Supabase SQL Editor efter 012_notifikationsvalg.sql.
revoke all on function public.save_push_prefs(jsonb) from public, anon, authenticated;
grant execute on function public.save_push_prefs(jsonb) to authenticated;
revoke all on function bk.notify_kind(text, uuid[], text, text, text, text), bk.push_defaults() from public, anon, authenticated;
