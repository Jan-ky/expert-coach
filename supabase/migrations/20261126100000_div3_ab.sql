-- Div. 3 A and B problems of every finished round, shared by all users.
-- Built in the database from two Codeforces API answers (contest.list + problemset.problems), kept for a day.
create table if not exists public.cf_cache (
  key text primary key,
  data jsonb,
  at timestamptz,
  req jsonb,            -- pending pg_net request ids while a refresh runs
  req_at timestamptz
);
alter table public.cf_cache enable row level security;  -- no policies: reached only through the functions below

create or replace function public.div3_build() returns boolean language plpgsql security definer set search_path = public, extensions as $$
declare c record; rc bigint; rp bigint; sc int; sp int; bc text; bp text; contests jsonb; probs jsonb; out jsonb;
begin
  select * into c from public.cf_cache where key = 'div3ab';
  if c.req is null then return false; end if;
  rc := (c.req->>'contests')::bigint; rp := (c.req->>'problems')::bigint;
  select status_code, content into sc, bc from net._http_response where id = rc;
  if not found then return false; end if;
  select status_code, content into sp, bp from net._http_response where id = rp;
  if not found then return false; end if;
  if sc is distinct from 200 or sp is distinct from 200 then
    update public.cf_cache set req = null where key = 'div3ab'; return false;
  end if;
  begin contests := bc::jsonb -> 'result'; probs := bp::jsonb -> 'result';
  exception when others then update public.cf_cache set req = null where key = 'div3ab'; return false; end;
  with d as (
    select (x->>'id')::int cid, x->>'name' cname, (x->>'startTimeSeconds')::bigint t
    from jsonb_array_elements(contests) x
    where x->>'phase' = 'FINISHED' and x->>'name' ~* 'div\.?\s*3'
  ), s as (
    select (x->>'contestId')::int cid, x->>'index' idx, (x->>'solvedCount')::int cnt from jsonb_array_elements(probs->'problemStatistics') x
  ), p as (
    select (x->>'contestId')::int cid, x->>'index' idx, x->>'name' nm, (x->>'rating')::int rating, x->'tags' tags
    from jsonb_array_elements(probs->'problems') x
    where x->>'index' in ('A', 'B')
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', p.cid || p.idx, 'idx', p.idx, 'name', p.nm, 'rating', p.rating, 'tags', p.tags,
           'cnt', coalesce(s.cnt, 0), 'contest', d.cname, 't', d.t) order by d.t desc, p.idx), '[]'::jsonb)
    into out
    from p join d using (cid) left join s using (cid, idx);
  update public.cf_cache set data = out, at = now(), req = null where key = 'div3ab';
  return true;
end $$;

create or replace function public.div3_refresh() returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.cf_cache (key) values ('div3ab') on conflict do nothing;
  update public.cf_cache set req_at = now(), req = jsonb_build_object(
    'contests', public.cf_request('https://codeforces.com/api/contest.list?gym=false'),
    'problems', public.cf_request('https://codeforces.com/api/problemset.problems'))
  where key = 'div3ab';
end $$;

-- what the page calls: the list (maybe a day old) and whether a refresh is running; call again while pending
create or replace function public.div3_get() returns jsonb language plpgsql security definer set search_path = public as $$
declare c record;
begin
  perform public.div3_build();
  select * into c from public.cf_cache where key = 'div3ab';
  if c is null or ((c.at is null or c.at < now() - interval '1 day') and (c.req_at is null or c.req_at < now() - interval '3 minutes')) then
    perform public.div3_refresh();
    select * into c from public.cf_cache where key = 'div3ab';
  end if;
  return jsonb_build_object('list', coalesce(c.data, '[]'::jsonb), 'at', extract(epoch from c.at)::bigint, 'pending', c.req is not null);
end $$;
create or replace function public.dash_div3() returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.dash_uid();
  return public.div3_get();
end $$;

revoke execute on function public.div3_get() from public, anon, authenticated;
revoke execute on function public.div3_build() from public, anon, authenticated;
revoke execute on function public.div3_refresh() from public, anon, authenticated;
revoke execute on function public.dash_div3() from public, anon;
grant execute on function public.dash_div3() to authenticated;
