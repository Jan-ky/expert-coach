create or replace function public.acmp_request()
returns bigint
language plpgsql
security definer
set search_path = public, net
as $$
declare aid text; rid bigint;
begin
  select value into aid from config where key = 'acmp_id';
  if aid is null or aid !~ '^\d+$' then return null; end if;
  rid := net.http_get(url := 'https://acmp.ru/index.asp?main=user&id=' || aid, timeout_milliseconds := 30000);
  insert into config(key, value) values ('acmp_req', rid::text)
  on conflict (key) do update set value = excluded.value;
  return rid;
end
$$;

create or replace function public.acmp_parse()
returns jsonb
language plpgsql
security definer
set search_path = public, net
as $$
declare rid bigint; st int; body text; h text;
begin
  select value::bigint into rid from config where key = 'acmp_req';
  if rid is null then return null; end if;
  select status_code, content into st, body from net._http_response where id = rid;
  if not found then return jsonb_build_object('req', rid, 'pending', true); end if;
  if st is distinct from 200 then return jsonb_build_object('req', rid, 'status', st); end if;
  h := convert_from(textsend(body), 'WIN1251');
  return jsonb_build_object(
    'req', rid, 'status', 200,
    'solved', (regexp_match(h, 'Решенные задачи \((\d+)\)'))[1]::int,
    'unsolved', (regexp_match(h, 'Нерешенные задачи \((\d+)\)'))[1]::int,
    'place', array_to_string(regexp_match(h, 'Место:\s*([\d\s]+?)\s*/\s*([\d\s]+?)\s*<'), ' / '),
    'rating', array_to_string(regexp_match(h, 'Рейтинг:\s*([\d\s]+?)\s*/\s*([\d\s]+?)\s*<'), ' / ')
  );
end
$$;

revoke all on function public.acmp_request() from public, anon, authenticated;
revoke all on function public.acmp_parse() from public, anon, authenticated;
grant execute on function public.acmp_request() to service_role;
grant execute on function public.acmp_parse() to service_role;
