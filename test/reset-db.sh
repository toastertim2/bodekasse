#!/bin/bash
# Genskaber testdatabasen "bktest" fra bunden.
#   test/reset-db.sh          -> skema + eksempel-bøder (til regel-tests)
#   test/reset-db.sh rigtig   -> skema + den rigtige bødeliste (til app-tests)
set -e
cd "$(dirname "$0")/.."
chmod -R a+rX . 2>/dev/null || true
run() { su postgres -c "psql -q -v ON_ERROR_STOP=1 -d bktest -f $1" 2>&1 | grep -v NOTICE || true; }
# Test-serveren slipper sine forbindelser lidt efter den sidste test. Vent på det, så databasen kan genskabes.
for _ in $(seq 30); do
  [ "$(su postgres -c "psql -At -c \"select count(*) from pg_stat_activity where datname = 'bktest'\"")" = 0 ] && break
  sleep 0.5
done
su postgres -c "psql -q -c 'drop database if exists bktest' -c 'create database bktest'" 2>&1 | grep -v NOTICE || true
run test/scaffold.sql
run supabase/migrations/001_bodekasse.sql
if [ "$1" = "rigtig" ]; then run supabase/migrations/002_boedeliste.sql; else run test/fixtures-examples.sql; fi
run supabase/migrations/003_tims_svar.sql
run supabase/migrations/005_kasserer.sql
run supabase/migrations/006_navn.sql
run supabase/migrations/007_artig.sql
run supabase/migrations/007b_rettigheder.sql
run supabase/migrations/008_slettet.sql
run supabase/migrations/008b_rettigheder.sql
run supabase/migrations/009_indsigelse.sql
run supabase/migrations/009b_rettigheder.sql
run supabase/migrations/010_push.sql
run supabase/migrations/010b_rettigheder.sql
run supabase/migrations/011_aeldsteraad.sql
run supabase/migrations/011b_rettigheder.sql
run supabase/migrations/012_notifikationsvalg.sql
run supabase/migrations/012b_rettigheder.sql
run supabase/migrations/013_profilbillede.sql
run supabase/migrations/013b_rettigheder.sql
run supabase/migrations/014_flere_modtagere.sql
run supabase/migrations/014b_rettigheder.sql
run supabase/migrations/015_backup_ret_live.sql
run supabase/migrations/015b_rettigheder.sql
run supabase/migrations/016_ret_godkendt.sql
run supabase/migrations/017_flere_reaktioner.sql
run supabase/migrations/018_ikon_naevn_reaktion.sql
run supabase/migrations/019_udskyd_backup.sql
run supabase/migrations/019b_rettigheder.sql
run supabase/migrations/020_ikon_indsigelse.sql
run supabase/migrations/021_indsigelse_pause.sql
run supabase/migrations/022_fortryd_kasse_ugens_streak.sql
run supabase/migrations/022b_rettigheder.sql
run supabase/migrations/023_saesonpause_kasse.sql
run supabase/migrations/023b_rettigheder.sql
run supabase/migrations/024_ingen_streak_besked.sql
run supabase/migrations/025_samme_boedekonge.sql
