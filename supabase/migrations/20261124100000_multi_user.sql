-- Stage 2: open registration. The owner keeps the original storage (docs/config); every other user gets
-- a profile, their own documents (user_docs), their own Gemini key (Vault, encrypted) and their own Telegram chat.
-- All browser access still goes through the dash_* functions, now resolved per signed-in user.

create table if not exists public.profiles (
  uid uuid primary key references auth.users(id) on delete cascade,
  cf_handle text not null check (cf_handle ~ '^[A-Za-z0-9_.-]{2,24}$'),
  acmp_id text check (acmp_id is null or acmp_id ~ '^[0-9]{1,9}$'),
  start_date date not null,
  start_rating int not null default 0 check (start_rating between 0 and 4000),
  lang text not null default 'kk' check (lang in ('kk', 'ru', 'en')),
  tg_chat_id bigint unique,
  tg_code text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.profiles enable row level security;

create table if not exists public.user_docs (
  uid uuid not null references auth.users(id) on delete cascade,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (uid, id)
);
alter table public.user_docs enable row level security;

alter table public.dash_requests add column if not exists uid uuid;

-- ---------- internal helpers (service role / definer only) ----------
create or replace function public.patch_user_state(u uuid, p text[], v jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare result jsonb;
begin
  insert into user_docs (uid, id, data) values (u, 'state', '{"weeks":{},"notes":{},"ratings":[],"log":{},"icpc":{},"words":{},"v":1}'::jsonb)
  on conflict (uid, id) do nothing;
  if v is null or v = 'null'::jsonb then
    update user_docs set data = data #- p, updated_at = now() where uid = u and id = 'state' returning data into result;
  else
    update user_docs set data = jsonb_set(data, p, v, true), updated_at = now() where uid = u and id = 'state' returning data into result;
  end if;
  return result;
end $$;

create or replace function public.user_gemini_key(u uuid) returns text language sql stable security definer set search_path = public, vault as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'gemini:' || u::text limit 1
$$;

-- who is calling: signed-in user id, or an error
create or replace function public.dash_uid() returns uuid language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not_signed_in' using errcode = '42501'; end if;
  return auth.uid();
end $$;

-- ---------- the browser API, per user ----------
create or replace function public.dash_me() returns jsonb language plpgsql stable security definer set search_path = public, vault as $$
declare u uuid := public.dash_uid(); own boolean := public.dash_is_owner(); pr public.profiles;
begin
  select * into pr from public.profiles where uid = u;
  return jsonb_build_object(
    'uid', u, 'owner', own,
    'profile', case when pr.uid is null then null else jsonb_build_object('cf_handle', pr.cf_handle, 'acmp_id', pr.acmp_id,
      'start_date', pr.start_date, 'start_rating', pr.start_rating, 'lang', pr.lang) end,
    'has_key', exists (select 1 from vault.secrets where name = 'gemini:' || u::text) or (own and true),
    'own_key', exists (select 1 from vault.secrets where name = 'gemini:' || u::text),
    'tg_linked', case when own then (select value from public.config where key = 'chat_id') is not null else pr.tg_chat_id is not null end,
    'bot', (select value from public.config where key = 'bot_username'));
end $$;

create or replace function public.dash_profile_save(p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare u uuid := public.dash_uid(); sd date; first boolean;
begin
  if public.dash_is_owner() then raise exception 'owner_uses_config'; end if;
  sd := coalesce(nullif(p->>'start_date', '')::date, current_date);
  if sd < current_date - 120 or sd > current_date + 60 then raise exception 'bad_start_date'; end if;
  first := not exists (select 1 from public.profiles where uid = u);
  insert into public.profiles (uid, cf_handle, acmp_id, start_date, start_rating, lang)
  values (u, trim(p->>'cf_handle'), nullif(trim(coalesce(p->>'acmp_id', '')), ''), sd, coalesce((p->>'start_rating')::int, 0), coalesce(p->>'lang', 'kk'))
  on conflict (uid) do update set cf_handle = excluded.cf_handle, acmp_id = excluded.acmp_id, start_date = excluded.start_date,
    start_rating = excluded.start_rating, lang = excluded.lang, updated_at = now();
  if first then perform public.dash_sync(); end if;
  return public.dash_me();
end $$;

create or replace function public.dash_set_gemini_key(k text) returns jsonb language plpgsql security definer set search_path = public, vault as $$
declare u uuid := public.dash_uid(); sid uuid; nm text := 'gemini:' || u::text;
begin
  select id into sid from vault.secrets where name = nm;
  if k is null or trim(k) = '' then
    if sid is not null then delete from vault.secrets where id = sid; end if;
  else
    if length(trim(k)) < 20 or length(trim(k)) > 200 or trim(k) !~ '^[-A-Za-z0-9_.]+$' then raise exception 'bad_key'; end if;
    if sid is null then perform vault.create_secret(trim(k), nm, 'Gemini key of a dashboard user');
    else perform vault.update_secret(sid, trim(k)); end if;
  end if;
  return public.dash_me();
end $$;

create or replace function public.dash_tg_code() returns jsonb language plpgsql security definer set search_path = public as $$
declare u uuid := public.dash_uid(); c text;
begin
  if not exists (select 1 from public.profiles where uid = u) then raise exception 'no_profile'; end if;
  c := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
  update public.profiles set tg_code = c, updated_at = now() where uid = u;
  return jsonb_build_object('code', c, 'bot', (select value from public.config where key = 'bot_username'));
end $$;

create or replace function public.dash_tg_unlink() returns jsonb language plpgsql security definer set search_path = public as $$
declare u uuid := public.dash_uid();
begin
  update public.profiles set tg_chat_id = null, tg_code = null, updated_at = now() where uid = u;
  return public.dash_me();
end $$;

create or replace function public.dash_load(ids text[]) returns table (id text, data jsonb) language plpgsql security definer set search_path = public as $$
declare u uuid := public.dash_uid();
begin
  if public.dash_is_owner() then
    return query select d.id, d.data from public.docs d where d.id = any(ids) and d.id in ('state','coach','plan','ext','reviews','virtual','helper','notes');
  else
    return query select d.id, d.data from public.user_docs d where d.uid = u and d.id = any(ids) and d.id in ('state','coach','plan','ext','reviews','virtual','helper','notes');
  end if;
end $$;

create or replace function public.dash_patch(ops jsonb) returns void language plpgsql security definer set search_path = public as $$
declare op jsonb; u uuid := public.dash_uid(); own boolean := public.dash_is_owner();
begin
  for op in select * from jsonb_array_elements(ops) loop
    if own then perform public.patch_state(array(select jsonb_array_elements_text(op->0)), op->1);
    else perform public.patch_user_state(u, array(select jsonb_array_elements_text(op->0)), op->1); end if;
  end loop;
end $$;

create or replace function public.dash_doc_set(doc text, k text, v jsonb) returns void language plpgsql security definer set search_path = public as $$
declare u uuid := public.dash_uid();
begin
  if doc not in ('reviews','helper','notes') then raise exception 'doc not allowed'; end if;
  if public.dash_is_owner() then
    insert into public.docs (id, data) values (doc, '{}'::jsonb) on conflict (id) do nothing;
    if v is null or v = 'null'::jsonb then update public.docs set data = data - k, updated_at = now() where id = doc;
    else update public.docs set data = jsonb_set(coalesce(data, '{}'::jsonb), array[k], v, true), updated_at = now() where id = doc; end if;
  else
    insert into public.user_docs (uid, id, data) values (u, doc, '{}'::jsonb) on conflict (uid, id) do nothing;
    if v is null or v = 'null'::jsonb then update public.user_docs set data = data - k, updated_at = now() where uid = u and id = doc;
    else update public.user_docs set data = jsonb_set(coalesce(data, '{}'::jsonb), array[k], v, true), updated_at = now() where uid = u and id = doc; end if;
  end if;
end $$;

create or replace function public.dash_fetch(u text) returns bigint language plpgsql security definer set search_path = public as $$
declare rid bigint; me uuid := public.dash_uid();
begin
  if (select count(*) from public.dash_requests where uid = me and at > now() - interval '1 minute') >= 40 then raise exception 'rate_limited'; end if;
  rid := public.cf_request(u);
  insert into public.dash_requests (id, uid) values (rid, me) on conflict do nothing;
  delete from public.dash_requests where at < now() - interval '1 day';
  return rid;
end $$;

create or replace function public.dash_read(rid bigint, mode text, lo int default 800, hi int default 3500) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.dash_requests where id = rid and uid = public.dash_uid()) then raise exception 'unknown request'; end if;
  if mode = 'page' then return public.web_page_text(rid); end if;
  if mode = 'problems' then return public.cf_problems(rid, lo, hi, 150); end if;
  return public.cf_response(rid, mode);
end $$;

create or replace function public.dash_sync() returns void language plpgsql security definer set search_path = public, extensions as $$
declare u uuid := public.dash_uid();
begin
  perform net.http_post(
    url := 'https://cjsswohhmxsbfdpaevkp.supabase.co/functions/v1/coach/cron?kind=sync&force=1' || case when public.dash_is_owner() then '' else '&uid=' || u::text end,
    headers := jsonb_build_object('content-type','application/json','x-cron-secret',(select value from public.config where key='cron_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 60000);
end $$;

-- the owner's old request rows have no uid: give them the owner's id so dash_read keeps working
update public.dash_requests set uid = (select value::uuid from public.config where key = 'owner_uid') where uid is null;

-- grants: browser (authenticated) gets only the dash_* API; helpers stay internal
revoke execute on function public.patch_user_state(uuid, text[], jsonb) from public, anon, authenticated;
revoke execute on function public.user_gemini_key(uuid) from public, anon, authenticated;
grant execute on function public.patch_user_state(uuid, text[], jsonb) to service_role;
grant execute on function public.user_gemini_key(uuid) to service_role;
revoke execute on function public.dash_uid() from public, anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['dash_me()','dash_profile_save(jsonb)','dash_set_gemini_key(text)','dash_tg_code()','dash_tg_unlink()',
    'dash_load(text[])','dash_patch(jsonb)','dash_doc_set(text,text,jsonb)','dash_fetch(text)','dash_read(bigint,text,int,int)','dash_sync()'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;
