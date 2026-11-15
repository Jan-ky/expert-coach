-- Fetch Codeforces pages/API through pg_net for the dashboard (the page itself cannot reach codeforces.com).
create or replace function public.cf_html_text(h text) returns text language sql immutable as $$
  select trim(both E'\n ' from regexp_replace(regexp_replace(
    replace(replace(replace(replace(replace(replace(
      regexp_replace(regexp_replace(h, '<(script|style)[^>]*>.*?</\1>', '', 'gis'),
        '<br\s*/?>|</p>|</div>|</li>|</pre>|</h[1-6]>|<pre[^>]*>|<h[1-6][^>]*>', E'\n', 'gi'),
      '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&#39;', ''''), '&nbsp;', ' '), '&amp;', '&'),
    '<[^>]+>', '', 'g'), E'\n[ \t]*\n([ \t]*\n)+', E'\n\n', 'g'))
$$;

create or replace function public.cf_request(u text) returns bigint language plpgsql security definer set search_path = public, extensions as $$
begin
  if u !~ '^https://(mirror\.)?codeforces\.com/' then raise exception 'only codeforces.com urls are allowed'; end if;
  return net.http_get(u,
    headers := '{"user-agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36","accept-language":"ru,en;q=0.8"}'::jsonb,
    timeout_milliseconds := 30000);
end $$;

-- mode: 'json' (API), 'statement' (problem page), 'blog' (editorial entry), 'contest' (contest page -> problem list)
create or replace function public.cf_response(rid bigint, mode text default 'json') returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare r record; s int; part text; ed text; names jsonb;
begin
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

insert into public.docs (id, data) values ('reviews', '{}'::jsonb) on conflict (id) do nothing;
