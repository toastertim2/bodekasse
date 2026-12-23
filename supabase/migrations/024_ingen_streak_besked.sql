-- =====================================================================
-- Områdets Bødekasse – Tims ønske 23/12-2026:
--   Notifikationen "Streak brudt" til kollegerne er fjernet.
--   En brudt streak står stadig på personens egen side i appen (v1.15.7).
-- =====================================================================

drop trigger if exists push_on_streak on bk.fines;
drop function if exists bk.push_on_streak();

-- Som i 022, uden "streak". Et gammelt valg i push_prefs bliver liggende og gør ingenting.
create or replace function bk.push_defaults() returns jsonb
language sql immutable set search_path = '' as $$
  select '{"boede": true, "indsigelse": true, "paamindelse": true, "forslag": true, "kasse": true,
           "fjernet": true, "betaling": false, "kommentar": false, "givet": false,
           "backup": true, "opgoerelse": true, "naevnt": true, "reaktion": false,
           "ugens": true}'::jsonb
$$;
