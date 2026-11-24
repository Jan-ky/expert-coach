-- acmp profile requests for any user (the owner's acmp_request/acmp_parse keep reading config).
create or replace function public.acmp_request_id(aid text) returns bigint language plpgsql security definer set search_path = public, net as $$
begin
  if aid is null or aid !~ '^\d{1,9}$' then return null; end if;
  return net.http_get(url := 'https://acmp.ru/index.asp?main=user&id=' || aid, timeout_milliseconds := 30000);
end $$;

create or replace function public.acmp_parse_rid(rid bigint) returns jsonb language plpgsql security definer set search_path = public, net as $$
declare st int; body text; h text;
begin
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
end $$;

revoke execute on function public.acmp_request_id(text) from public, anon, authenticated;
revoke execute on function public.acmp_parse_rid(bigint) from public, anon, authenticated;
grant execute on function public.acmp_request_id(text) to service_role;
grant execute on function public.acmp_parse_rid(bigint) to service_role;

insert into public.config (key, value) values ('web_url', 'https://expert-coach-ivory.vercel.app') on conflict (key) do nothing;
