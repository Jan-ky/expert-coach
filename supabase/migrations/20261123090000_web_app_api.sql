-- Web app (Vercel): the browser signs in with Supabase Auth and reaches the data only through these owner-checked functions.
-- The publishable key is public in a web page, so nothing else may be callable by anon/authenticated.

-- 1. close the raw helpers (they were executable by anon and PUBLIC)
revoke execute on function public.cf_request(text) from public, anon, authenticated;
revoke execute on function public.cf_response(bigint, text) from public, anon, authenticated;
revoke execute on function public.cf_problems(bigint, int, int, int) from public, anon, authenticated;
revoke execute on function public.web_page_text(bigint) from public, anon, authenticated;
revoke execute on function public.acmp_task_text(bigint) from public, anon, authenticated;

-- 2. who may use the web app: config 'owner_uid' (stage 1: one owner; stage 2 adds per-user data)
create or replace function public.dash_is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select auth.uid() is not null and auth.uid()::text = (select value from public.config where key = 'owner_uid')
$$;
create or replace function public.dash_guard() returns void language plpgsql stable security definer set search_path = public as $$
begin
  if not public.dash_is_owner() then raise exception 'not_owner' using errcode = '42501'; end if;
end $$;

-- 3. the web app's API (mirrors what the claude.ai artifact does through the connector)
create or replace function public.dash_load(ids text[]) returns table (id text, data jsonb) language plpgsql security definer set search_path = public as $$
begin
  perform public.dash_guard();
  return query select d.id, d.data from public.docs d where d.id = any(ids) and d.id in ('state','coach','plan','ext','reviews','virtual','helper','notes');
end $$;

create or replace function public.dash_patch(ops jsonb) returns void language plpgsql security definer set search_path = public as $$
declare op jsonb;
begin
  perform public.dash_guard();
  for op in select * from jsonb_array_elements(ops) loop
    perform public.patch_state(array(select jsonb_array_elements_text(op->0)), op->1);
  end loop;
end $$;

create or replace function public.dash_doc_set(doc text, k text, v jsonb) returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.dash_guard();
  if doc not in ('reviews','helper','notes') then raise exception 'doc not allowed'; end if;
  insert into public.docs (id, data) values (doc, '{}'::jsonb) on conflict (id) do nothing;
  if v is null or v = 'null'::jsonb then
    update public.docs set data = data - k, updated_at = now() where id = doc;
  else
    update public.docs set data = jsonb_set(coalesce(data, '{}'::jsonb), array[k], v, true), updated_at = now() where id = doc;
  end if;
end $$;

-- only responses to requests made through dash_fetch/cf_request are readable (other pg_net responses stay private)
create table if not exists public.dash_requests (id bigint primary key, at timestamptz not null default now());
alter table public.dash_requests enable row level security;
create or replace function public.dash_fetch(u text) returns bigint language plpgsql security definer set search_path = public as $$
declare rid bigint;
begin
  perform public.dash_guard();
  rid := public.cf_request(u);
  insert into public.dash_requests (id) values (rid) on conflict do nothing;
  delete from public.dash_requests where at < now() - interval '1 day';
  return rid;
end $$;

create or replace function public.dash_read(rid bigint, mode text, lo int default 800, hi int default 3500) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.dash_guard();
  if not exists (select 1 from public.dash_requests where id = rid) then raise exception 'unknown request'; end if;
  if mode = 'page' then return public.web_page_text(rid); end if;
  if mode = 'problems' then return public.cf_problems(rid, lo, hi, 150); end if;
  return public.cf_response(rid, mode);
end $$;

create or replace function public.dash_sync() returns void language plpgsql security definer set search_path = public, extensions as $$
begin
  perform public.dash_guard();
  perform net.http_post(url := 'https://cjsswohhmxsbfdpaevkp.supabase.co/functions/v1/coach/cron?kind=sync&force=1',
    headers := jsonb_build_object('content-type','application/json','x-cron-secret',(select value from public.config where key='cron_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 60000);
end $$;

-- 4. AI usage per user per day (the Gemini key lives only in the 'ai' Edge Function)
create table if not exists public.ai_usage (uid uuid not null, day date not null, n int not null default 0, primary key (uid, day));
alter table public.ai_usage enable row level security;

revoke execute on function public.dash_is_owner() from public, anon;
revoke execute on function public.dash_guard() from public, anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['dash_load(text[])','dash_patch(jsonb)','dash_doc_set(text,text,jsonb)','dash_fetch(text)','dash_read(bigint,text,int,int)','dash_sync()'] loop
    execute 'revoke execute on function public.' || f || ' from public, anon';
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;
grant execute on function public.dash_is_owner() to authenticated;
