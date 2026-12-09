-- =====================================================================
-- Områdets Bødekasse – profilbilleder (Tims ønske 9. december 2026)
--
-- Billedet skæres til et lille, firkantet JPEG-billede på telefonen og gemmes
-- som tekst (data-URL) i sin egen tabel. Appen henter kun de billeder, der er
-- ændret siden sidst, og husker dem på telefonen.
-- Fjernes et billede, sættes data til null (rækken bliver).
-- =====================================================================

create table if not exists bk.avatars (
  user_id     uuid primary key references bk.profiles (id),
  data        text check (data is null or (char_length(data) <= 60000
                          and data ~ '^data:image/jpeg;base64,[A-Za-z0-9+/=]+$')),
  updated_at  timestamptz not null default now()
);
alter table bk.avatars enable row level security;

-- Versioner for alle billeder + data for dem, telefonen ikke har i forvejen.
create or replace function public.avatars(p_known jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  return jsonb_build_object(
    'versions', coalesce((
      select jsonb_object_agg(a.user_id::text, (extract(epoch from a.updated_at) * 1000)::bigint::text)
      from bk.avatars a where a.data is not null), '{}'::jsonb),
    'data', coalesce((
      select jsonb_object_agg(a.user_id::text, a.data)
      from bk.avatars a
      where a.data is not null
        and coalesce(p_known ->> a.user_id::text, '') <> (extract(epoch from a.updated_at) * 1000)::bigint::text), '{}'::jsonb));
end
$$;

-- Gem eller fjern sit eget billede (null eller tom tekst fjerner det).
create or replace function public.save_avatar(p_data text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
  v  text := nullif(p_data, '');
begin
  if v is not null and (char_length(v) > 60000 or v !~ '^data:image/jpeg;base64,[A-Za-z0-9+/=]+$') then
    perform bk.fail('Billedet kunne ikke gemmes. Prøv et andet billede.');
  end if;
  insert into bk.avatars (user_id, data) values (me.id, v)
  on conflict (user_id) do update set data = excluded.data, updated_at = now();
end
$$;

-- Administrator kan fjerne et billede, der ikke hører hjemme i appen.
create or replace function public.admin_clear_avatar(p_user uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  me bk.profiles := bk.me();
begin
  if not me.is_admin then
    perform bk.fail('Kun en administrator kan fjerne andres profilbilleder.');
  end if;
  update bk.avatars set data = null, updated_at = now() where user_id = p_user and data is not null;
  if found then
    perform bk.log(me.id, bk.name_of(me.id) || ' fjernede profilbilledet for ' || bk.name_of(p_user) || '.');
  end if;
end
$$;

-- Rettighederne ligger i 013b_rettigheder.sql (køres i Supabase SQL Editor).
