-- Only the 'verify' Edge Function (through profile_set_verified) may put an account into cf_handle / acmp_id.
-- Any other write of a new account there (the bot's /acmp command, a future bug) is turned into a claim.
create or replace function public.profiles_guard_verified() returns trigger language plpgsql as $$
begin
  if coalesce(current_setting('app.verified_write', true), '') = 'yes' then return new; end if;
  if tg_op = 'INSERT' then
    new.cf_claim := coalesce(new.cf_claim, new.cf_handle); new.acmp_claim := coalesce(new.acmp_claim, new.acmp_id);
    new.cf_handle := null; new.acmp_id := null;
    return new;
  end if;
  if new.cf_handle is not null and new.cf_handle is distinct from old.cf_handle then new.cf_claim := new.cf_handle; new.cf_handle := old.cf_handle; end if;
  if new.acmp_id is not null and new.acmp_id is distinct from old.acmp_id then new.acmp_claim := new.acmp_id; new.acmp_id := old.acmp_id; end if;
  return new;
end $$;
drop trigger if exists profiles_guard_verified on public.profiles;
create trigger profiles_guard_verified before insert or update on public.profiles for each row execute function public.profiles_guard_verified();

create or replace function public.profile_set_verified(u uuid, kind text, val text, ver jsonb) returns void language plpgsql security definer set search_path = public as $$
begin
  perform set_config('app.verified_write', 'yes', true);
  if kind = 'cf' then update public.profiles set cf_handle = val, verify = ver, updated_at = now() where uid = u;
  elsif kind = 'acmp' then update public.profiles set acmp_id = val, verify = ver, updated_at = now() where uid = u;
  else raise exception 'bad kind'; end if;
  perform set_config('app.verified_write', '', true);
end $$;
revoke execute on function public.profile_set_verified(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.profile_set_verified(uuid, text, text, jsonb) to service_role;
