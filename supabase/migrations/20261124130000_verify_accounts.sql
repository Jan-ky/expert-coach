-- Account ownership: what a user types is only a claim (cf_claim / acmp_claim). cf_handle / acmp_id hold the
-- verified account and are what the coach syncs. Proof: a compilation-error submission to a random problem
-- from that account (checked by the 'verify' Edge Function). A verified account belongs to one user only.

alter table public.profiles alter column cf_handle drop not null;
alter table public.profiles add column if not exists cf_claim text check (cf_claim is null or cf_claim ~ '^[A-Za-z0-9_.-]{2,24}$');
alter table public.profiles add column if not exists acmp_claim text check (acmp_claim is null or acmp_claim ~ '^[0-9]{1,9}$');
alter table public.profiles add column if not exists verify jsonb not null default '{}'::jsonb;
-- profiles saved before this change were never checked: move their accounts back to claims
update public.profiles set cf_claim = coalesce(cf_claim, cf_handle), acmp_claim = coalesce(acmp_claim, acmp_id), cf_handle = null, acmp_id = null
  where cf_handle is not null or acmp_id is not null;
create unique index if not exists profiles_cf_verified_uniq on public.profiles (lower(cf_handle)) where cf_handle is not null;
create unique index if not exists profiles_acmp_verified_uniq on public.profiles (acmp_id) where acmp_id is not null;

-- acmp submissions of one member (fetched by the database: acmp refuses Edge Functions)
create or replace function public.acmp_status_request(aid text) returns bigint language plpgsql security definer set search_path = public, net as $$
begin
  if aid is null or aid !~ '^\d{1,9}$' then return null; end if;
  return net.http_get(url := 'https://acmp.ru/index.asp?main=status&id_mem=' || aid, timeout_milliseconds := 30000);
end $$;
create or replace function public.acmp_status_parse(rid bigint) returns jsonb language plpgsql security definer set search_path = public, net as $$
declare st int; body text; h text; out jsonb := '[]'::jsonb; ch text; sid text; task text; res text;
begin
  if rid is null then return null; end if;
  select status_code, content into st, body from net._http_response where id = rid;
  if not found then return jsonb_build_object('pending', true); end if;
  if st is distinct from 200 then return jsonb_build_object('status', st); end if;
  h := convert_from(textsend(body), 'WIN1251');
  for ch in select regexp_split_to_table(h, '<tr class=') loop
    sid := substring(ch from '<td>(\d{5,})</td>');
    task := substring(ch from 'id_task=(\d+)');
    res := substring(ch from '<span class=[a-z]+>([^<]+)</span>');
    if sid is not null and task is not null then out := out || jsonb_build_array(jsonb_build_object('id', sid::bigint, 'task', task::int, 'res', res)); end if;
  end loop;
  return jsonb_build_object('status', 200, 'rows', out);
end $$;
revoke execute on function public.acmp_status_request(text) from public, anon, authenticated;
revoke execute on function public.acmp_status_parse(bigint) from public, anon, authenticated;
grant execute on function public.acmp_status_request(text) to service_role;
grant execute on function public.acmp_status_parse(bigint) to service_role;

create or replace function public.dash_me() returns jsonb language plpgsql stable security definer set search_path = public, vault as $$
declare u uuid := public.dash_uid(); own boolean := public.dash_is_owner(); pr public.profiles;
begin
  select * into pr from public.profiles where uid = u;
  return jsonb_build_object(
    'uid', u, 'owner', own,
    'profile', case when pr.uid is null then null else jsonb_build_object(
      'cf_handle', pr.cf_handle, 'cf_claim', coalesce(pr.cf_claim, pr.cf_handle), 'acmp_id', pr.acmp_id, 'acmp_claim', coalesce(pr.acmp_claim, pr.acmp_id),
      'verify', jsonb_build_object(
        'cf', case when pr.verify ? 'cf' then jsonb_build_object('problem', pr.verify->'cf'->'problem', 'at', pr.verify->'cf'->'at') end,
        'acmp', case when pr.verify ? 'acmp' then jsonb_build_object('problem', pr.verify->'acmp'->'problem', 'at', pr.verify->'acmp'->'at') end),
      'start_date', pr.start_date, 'start_rating', pr.start_rating, 'lang', pr.lang) end,
    'has_key', exists (select 1 from vault.secrets where name = 'gemini:' || u::text) or own,
    'own_key', exists (select 1 from vault.secrets where name = 'gemini:' || u::text),
    'tg_linked', case when own then (select value from public.config where key = 'chat_id') is not null else pr.tg_chat_id is not null end,
    'bot', (select value from public.config where key = 'bot_username'));
end $$;

-- the profile form saves claims; a changed claim drops its pending check (the verified account stays until a new one is verified)
create or replace function public.dash_profile_save(p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare u uuid := public.dash_uid(); sd date; first boolean; cf text := nullif(trim(coalesce(p->>'cf_handle', '')), ''); ac text := nullif(trim(coalesce(p->>'acmp_id', '')), ''); old public.profiles;
begin
  if public.dash_is_owner() then raise exception 'owner_uses_config'; end if;
  if cf is null then raise exception 'cf_handle required'; end if;
  sd := coalesce(nullif(p->>'start_date', '')::date, current_date);
  if sd < current_date - 120 or sd > current_date + 60 then raise exception 'bad_start_date'; end if;
  select * into old from public.profiles where uid = u;
  first := old.uid is null;
  insert into public.profiles as pr (uid, cf_claim, acmp_claim, start_date, start_rating, lang)
  values (u, cf, ac, sd, coalesce((p->>'start_rating')::int, 0), coalesce(p->>'lang', 'kk'))
  on conflict (uid) do update set cf_claim = excluded.cf_claim, acmp_claim = excluded.acmp_claim, start_date = excluded.start_date,
    start_rating = excluded.start_rating, lang = excluded.lang, updated_at = now(),
    verify = (case when lower(coalesce(old.cf_claim, '')) is distinct from lower(cf) then pr.verify - 'cf' else pr.verify end)
             - (case when coalesce(old.acmp_claim, '') is distinct from coalesce(ac, '') then 'acmp' else '' end),
    acmp_id = case when ac is null then null else pr.acmp_id end;
  return public.dash_me();
end $$;
