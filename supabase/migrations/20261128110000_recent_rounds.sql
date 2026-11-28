-- Rounds of the last days reach problemset.problems (and so the nightly table) only after final testing.
-- Upsolve needs them the same evening, so every 10 minutes a small job finds recently finished rounds that are
-- not in public.cf_problems yet and reads their problem list from the round's page (no ratings yet; the nightly
-- rebuild later fills them in). One step per run: contest list -> round pages -> rows.
create or replace function public.rounds_recent() returns text language plpgsql security definer set search_path = public, extensions as $$
declare c record; st int; body text; lst jsonb; pages jsonb := '{}'::jsonb; x record; r jsonb; n int := 0;
begin
  insert into public.cf_cache (key) values ('recent') on conflict do nothing;
  select * into c from public.cf_cache where key = 'recent';
  -- a step that never finished is dropped after 15 minutes
  if c.req is not null and c.req_at < now() - interval '15 minutes' then
    update public.cf_cache set req = null where key = 'recent'; return 'reset';
  end if;
  if c.req is null then
    update public.cf_cache set req_at = now(), req = jsonb_build_object('list', public.cf_request('https://codeforces.com/api/contest.list?gym=false'))
    where key = 'recent';
    return 'list requested';
  end if;
  if c.req ? 'list' then
    select status_code, content into st, body from net._http_response where id = (c.req->>'list')::bigint;
    if not found then return 'waiting for list'; end if;
    if st is distinct from 200 then update public.cf_cache set req = null where key = 'recent'; return 'list failed'; end if;
    begin lst := body::jsonb -> 'result'; exception when others then update public.cf_cache set req = null where key = 'recent'; return 'bad list'; end;
    for x in
      select (e->>'id')::int cid, e->>'name' nm, (e->>'startTimeSeconds')::bigint t
      from jsonb_array_elements(lst) e
      where e->>'phase' in ('FINISHED', 'PENDING_SYSTEM_TEST', 'SYSTEM_TEST')
        and (e->>'startTimeSeconds')::bigint > extract(epoch from now())::bigint - 5 * 86400
        and not exists (select 1 from public.cf_problems p where p.cid = (e->>'id')::int)
      order by (e->>'startTimeSeconds')::bigint desc limit 8
    loop
      pages := pages || jsonb_build_object(x.cid::text, jsonb_build_object('rid', public.cf_request('https://codeforces.com/contest/' || x.cid), 'name', x.nm, 't', x.t));
    end loop;
    if pages = '{}'::jsonb then update public.cf_cache set req = null, at = now() where key = 'recent'; return 'nothing new'; end if;
    update public.cf_cache set req = jsonb_build_object('pages', pages), req_at = now() where key = 'recent';
    return 'pages requested: ' || (select count(*) from jsonb_object_keys(pages));
  end if;
  -- pages: wait until every page has answered, then store what parsed
  for x in select key k, value v from jsonb_each(c.req->'pages') loop
    if not exists (select 1 from net._http_response where id = (x.v->>'rid')::bigint) then return 'waiting for pages'; end if;
  end loop;
  for x in select key k, value v from jsonb_each(c.req->'pages') loop
    r := public.cf_response((x.v->>'rid')::bigint, 'contest');
    if r ? 'problems' and jsonb_array_length(r->'problems') > 0 then
      insert into public.cf_problems (id, cid, idx, name, rating, cnt, tags, div, contest, t)
      select x.k || (q->>'index'), x.k::int, q->>'index', coalesce(nullif(q->>'name', ''), q->>'index'), null, 0, '[]'::jsonb,
             public.round_div(x.v->>'name'), x.v->>'name', (x.v->>'t')::bigint
      from jsonb_array_elements(r->'problems') q
      where q->>'index' is not null
      on conflict (id) do nothing;
      n := n + 1;
    end if;
  end loop;
  update public.cf_cache set req = null, at = now(), data = jsonb_build_object('rounds', n) where key = 'recent';
  return 'stored rounds: ' || n;
end $$;
revoke execute on function public.rounds_recent() from public, anon, authenticated;
select cron.schedule('rounds-recent', '*/10 * * * *', 'select public.rounds_recent()');
