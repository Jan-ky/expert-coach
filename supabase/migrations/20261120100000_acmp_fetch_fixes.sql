-- acmp.ru (IIS) answers "400 Invalid Header" to browser-like headers: request acmp pages without custom headers.
create or replace function public.cf_request(u text) returns bigint language plpgsql security definer set search_path = public, extensions as $$
begin
  if u ~ '^https://acmp\.ru/' then
    return net.http_get(u, timeout_milliseconds := 30000);
  end if;
  if u !~ '^https://(mirror\.)?codeforces\.com/' then raise exception 'only codeforces.com and acmp.ru urls are allowed'; end if;
  return net.http_get(u,
    headers := '{"user-agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36","accept-language":"ru,en;q=0.8"}'::jsonb,
    timeout_milliseconds := 30000);
end $$;

-- Keep bare "<" from acmp text, strip tags before decoding entities, decode numeric entities (&#215; → ×).
create or replace function public.acmp_task_text(rid bigint) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare st int; body text; h text; s int; part text; e int; m text[];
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
  part := regexp_replace(part, '<(?!/?(p|br|h[1-6]|table|tbody|thead|tr|td|th|i|b|u|em|strong|center|sup|sub|div|span|a|img|font|ul|ol|li|pre|code|tt|small|big)\y)', '&lt;', 'gi');
  part := regexp_replace(part, '<sup>', '^', 'gi');
  part := regexp_replace(part, '<sub>', '_', 'gi');
  part := regexp_replace(part, '</t[dh]>', ' | ', 'gi');
  part := regexp_replace(part, '<br\s*/?>|</p>|</div>|</li>|</tr>|</h[1-6]>|<h[1-6][^>]*>', E'\n', 'gi');
  part := regexp_replace(part, '<[^>]+>', '', 'g');
  part := replace(replace(replace(replace(replace(replace(part,
    '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&#39;', ''''), '&nbsp;', ' '), '&amp;', '&');
  for m in select regexp_matches(part, '&#([0-9]+);', 'g') loop
    part := replace(part, '&#' || m[1] || ';', chr(m[1]::int));
  end loop;
  part := trim(both E'\n ' from regexp_replace(part, E'\n[ \t]*\n([ \t]*\n)+', E'\n\n', 'g'));
  return jsonb_build_object('status', 200, 'statement', left(part, 20000),
    'title', trim(cf_html_text((regexp_match(h, '<h1>(.*?)</h1>'))[1])));
end $$;
