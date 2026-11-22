-- Sources for the dashboard's search assistant.
-- cf_request: still only GET requests to an allow-list; adds Wikipedia (kk/ru/en API), cp-algorithms, e-maxx, usaco.guide.
create or replace function public.cf_request(u text) returns bigint language plpgsql security definer set search_path = public, extensions as $$
begin
  if u ~ '^https://acmp\.ru/' then
    return net.http_get(u, timeout_milliseconds := 30000); -- acmp answers 400 to custom headers
  end if;
  if u ~ '^https://(kk|ru|en)\.wikipedia\.org/' then
    return net.http_get(u, headers := '{"user-agent":"ExpertCoachDashboard/1.0 (personal study tool)"}'::jsonb, timeout_milliseconds := 30000);
  end if;
  if u !~ '^https://((mirror\.)?codeforces\.com|cp-algorithms\.com|e-maxx\.ru|usaco\.guide)/' then
    raise exception 'url not allowed';
  end if;
  return net.http_get(u,
    headers := '{"user-agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36","accept-language":"ru,en;q=0.8"}'::jsonb,
    timeout_milliseconds := 30000);
end $$;

-- Readable text of an article page (cp-algorithms, e-maxx, usaco.guide): the <article>/<main> part, without tags.
create or replace function public.web_page_text(rid bigint) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare st int; body text; h text; part text; s int; e int; ttl text;
begin
  select status_code, content into st, body from net._http_response where id = rid;
  if not found then return jsonb_build_object('pending', true); end if;
  if st is distinct from 200 then return jsonb_build_object('status', st, 'error', 'http ' || coalesce(st::text, 'timeout')); end if;
  h := body;
  if left(h, 3000) ~* 'charset=["'']?windows-1251' then h := convert_from(textsend(body), 'WIN1251'); end if;
  ttl := trim(cf_html_text((regexp_match(h, '<title[^>]*>(.*?)</title>', 'is'))[1]));
  s := position('<article' in h);
  if s = 0 then s := position('<main' in h); end if;
  if s = 0 then s := position('<body' in h); end if;
  part := substring(h from greatest(s, 1));
  e := position('</article>' in part);
  if e = 0 then e := position('</main>' in part); end if;
  if e > 0 then part := left(part, e - 1); end if;
  return jsonb_build_object('status', 200, 'title', ttl, 'text', left(cf_html_text(part), 30000));
end $$;

-- Codeforces problemset.problems response, filtered to a rating range and sorted by number of solvers.
create or replace function public.cf_problems(rid bigint, lo int, hi int, n int default 80) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare st int; body text; res jsonb; out jsonb;
begin
  select status_code, content into st, body from net._http_response where id = rid;
  if not found then return jsonb_build_object('pending', true); end if;
  if st is distinct from 200 then return jsonb_build_object('status', st, 'error', 'codeforces ' || coalesce(st::text, 'timeout')); end if;
  begin res := body::jsonb -> 'result'; exception when others then return jsonb_build_object('status', 200, 'error', 'bad json'); end;
  with s as (
    select (x->>'contestId') || (x->>'index') id, (x->>'solvedCount')::int cnt from jsonb_array_elements(res->'problemStatistics') x
  ), p as (
    select (x->>'contestId') || (x->>'index') id, x->>'name' nm, (x->>'rating')::int rating, x->'tags' tags
    from jsonb_array_elements(res->'problems') x
    where x ? 'rating' and (x->>'rating')::int between lo and hi
  ), q as (
    select p.*, coalesce(s.cnt, 0) cnt from p left join s using (id) order by s.cnt desc nulls last limit greatest(1, least(n, 200))
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', nm, 'rating', rating, 'tags', tags, 'cnt', cnt)), '[]'::jsonb) into out from q;
  return jsonb_build_object('status', 200, 'problems', out);
end $$;
