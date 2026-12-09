-- Områdets Bødekasse – Artigbøden, del 2. Kør i Supabase SQL Editor efter 007_artig.sql.

-- Hvis den valgte Artigbøde slettes fra bødelisten, nulstilles valget i indstillingerne.
alter table bk.settings drop constraint if exists settings_artig_type_id_fkey;
alter table bk.settings
  add constraint settings_artig_type_id_fkey foreign key (artig_type_id)
  references bk.fine_types (id) on delete set null;

-- Kun appens indloggede brugere må kalde de nye funktioner (og kun admin får lov inde i dem).
revoke all on bk.artig_runs from public, anon, authenticated;
revoke all on function bk.run_artig_fees(uuid) from public, anon, authenticated;
revoke all on function bk.run_monthly_fees() from public, anon, authenticated;
revoke all on function public.admin_save_artig(boolean, bigint) from public, anon, authenticated;
grant execute on function public.admin_save_artig(boolean, bigint) to authenticated;
revoke all on function public.admin_run_artig() from public, anon, authenticated;
grant execute on function public.admin_run_artig() to authenticated;
