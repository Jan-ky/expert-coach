-- Allow acmp.ru task pages in cf_request and parse them in cf_response(mode => 'acmp').
create or replace function public.cf_request(u text) returns bigint language plpgsql security definer set search_path = public, extensions as $$
begin
  if u !~ '^https://((mirror\.)?codeforces\.com|acmp\.ru)/' then raise exception 'only codeforces.com and acmp.ru urls are allowed'; end if;
  return net.http_get(u,
    headers := '{"user-agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36","accept-language":"ru,en;q=0.8"}'::jsonb,
    timeout_milliseconds := 30000);
end $$;

-- acmp pages are windows-1251; the statement sits between <h1> and the first <h4>.
create or replace function public.acmp_task_text(rid bigint) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare st int; body text; h text; s int; part text; e int;
begin
  select status_code, content into st, body from net._http_response where id = rid;
  if not found then return jsonb_build_object('pending', true); end if;
  if st is distinct from 200 then return jsonb_build_object('status', st, 'error', 'acmp ' || coalesce(st::text, 'timeout')); end if;
  h := replace(convert_from(textsend(body), 'WIN1251'), E'\r', '');
  s := position('<h1>' in h);
  if s = 0 then return jsonb_build_object('status', 200, 'error', 'statement not found'); end if;
  part := substring(h from s);
  e := position('<h4>' in part);
  if e > 0 then part := left(part, e - 1); end if;
  part := regexp_replace(part, '<!(--|––)[^>]*>', '', 'g');
  part := regexp_replace(part, '<sup>', '^', 'gi');
  part := regexp_replace(part, '<sub>', '_', 'gi');
  part := regexp_replace(part, '</t[dh]>', ' | ', 'gi');
  return jsonb_build_object('status', 200, 'statement', left(cf_html_text(part), 20000),
    'title', trim(cf_html_text((regexp_match(h, '<h1>(.*?)</h1>'))[1])));
end $$;

-- cf_response gains mode 'acmp' (delegates to acmp_task_text); other modes as in 20261115193143_cf_fetch_helpers.sql
create or replace function public.cf_response(rid bigint, mode text default 'json') returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare r record; s int; part text; ed text; names jsonb;
begin
  if mode = 'acmp' then return public.acmp_task_text(rid); end if;
  select status_code, content, error_msg, timed_out into r from net._http_response where id = rid;
  if not found then return jsonb_build_object('pending', true); end if;
  if r.status_code is null or r.status_code <> 200 then
    return jsonb_build_object('status', r.status_code, 'error', coalesce(r.error_msg, left(r.content, 300)));
  end if;
  if mode = 'json' then
    begin return jsonb_build_object('status', 200, 'data', r.content::jsonb); exception when others then return jsonb_build_object('status', 200, 'error', 'bad json'); end;
  elsif mode = 'statement' then
    s := position('class="problem-statement"' in r.content);
    if s = 0 then return jsonb_build_object('status', 200, 'error', 'statement not found'); end if;
    part := substring(r.content from s);
    part := left(part, greatest(position('<script' in part) - 1, 1000));
    select m[1] into ed from regexp_matches(r.content, 'href="(/blog/entry/[0-9]+)"[^>]*>[^<]*(Разбор|Tutorial|Editorial|разбор)', 'gi') m limit 1;
    return jsonb_build_object('status', 200, 'statement', left(cf_html_text('<div ' || part), 20000), 'editorial', ed);
  elsif mode = 'blog' then
    s := position('class="ttypography"' in r.content);
    if s = 0 then return jsonb_build_object('status', 200, 'error', 'blog text not found'); end if;
    part := substring(r.content from s);
    part := left(part, greatest(position('class="comments"' in part) - 1, 1000));
    return jsonb_build_object('status', 200, 'text', left(cf_html_text('<div ' || part), 60000));
  elsif mode = 'contest' then
    select coalesce(jsonb_agg(jsonb_build_object('index', idx, 'name', nm) order by idx), '[]'::jsonb) into names from (
      select m[1] idx, max(case when m[2] ~ '^[A-Z][0-9]?$' then null else trim(m[2]) end) nm
      from regexp_matches(r.content, 'href="/contest/[0-9]+/problem/([A-Z][0-9]?)"[^>]*>\s*(?:<!--\s*-->)?\s*([^<]+?)\s*(?:<!--\s*-->)?\s*</a>', 'g') m
      group by m[1]) q;
    select m[1] into ed from regexp_matches(r.content, 'href="(/blog/entry/[0-9]+)"[^>]*>[^<]*(Разбор|Tutorial|Editorial|разбор)', 'gi') m limit 1;
    return jsonb_build_object('status', 200, 'problems', names, 'editorial', ed,
      'title', trim((regexp_match(r.content, '<title>([^<]*)</title>'))[1]));
  end if;
  return jsonb_build_object('error', 'unknown mode');
end $$;
