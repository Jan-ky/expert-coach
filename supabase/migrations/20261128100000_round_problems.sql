-- Practice on past rounds: every Codeforces problem with its round, letter and division (Div. 4 / 3 / 2).
-- Built once a day in the database from contest.list + problemset.problems; read by the coach (daily picks,
-- upsolve) and by the page (problem bank). Replaces the Div. 3 A/B cache.
create table if not exists public.cf_problems (
  id text primary key,          -- 2050C
  cid int not null,
  idx text not null,            -- C, E1
  name text not null,
  rating int,
  cnt int not null default 0,   -- solved count
  tags jsonb,
  div text,                     -- '4', '3', '2' (Educational counts as Div. 2); null for other rounds
  contest text,
  t bigint                      -- round start, unix seconds
);
create index if not exists cf_problems_div_idx on public.cf_problems (div, idx, t desc);
create index if not exists cf_problems_cid on public.cf_problems (cid);
alter table public.cf_problems enable row level security;  -- no policies: reached through the functions below / service role

create table if not exists public.cf_cache (key text primary key, data jsonb, at timestamptz, req jsonb, req_at timestamptz);
alter table public.cf_cache enable row level security;

create or replace function public.round_div(n text) returns text language sql immutable as $$
  select case
    when n ~* 'div\.?\s*4' then '4'
    when n ~* 'div\.?\s*3' then '3'
    when n ~* 'div\.?\s*2' and n !~* 'div\.?\s*1' then '2'
    else null end
$$;

create or replace function public.rounds_refresh() returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.cf_cache (key) values ('rounds') on conflict do nothing;
  update public.cf_cache set req_at = now(), req = jsonb_build_object(
    'contests', public.cf_request('https://codeforces.com/api/contest.list?gym=false'),
    'problems', public.cf_request('https://codeforces.com/api/problemset.problems'))
  where key = 'rounds';
end $$;

-- called every few minutes: does nothing unless a refresh is waiting and both answers have arrived
create or replace function public.rounds_build() returns int language plpgsql security definer set search_path = public, extensions as $$
declare c record; sc int; sp int; bc text; bp text; contests jsonb; probs jsonb; n int;
begin
  select * into c from public.cf_cache where key = 'rounds';
  if c.req is null then return 0; end if;
  select status_code, content into sc, bc from net._http_response where id = (c.req->>'contests')::bigint;
  if not found then
    if c.req_at < now() - interval '10 minutes' then update public.cf_cache set req = null where key = 'rounds'; end if;
    return 0;
  end if;
  select status_code, content into sp, bp from net._http_response where id = (c.req->>'problems')::bigint;
  if not found then
    if c.req_at < now() - interval '10 minutes' then update public.cf_cache set req = null where key = 'rounds'; end if;
    return 0;
  end if;
  if sc is distinct from 200 or sp is distinct from 200 then update public.cf_cache set req = null where key = 'rounds'; return -1; end if;
  begin contests := bc::jsonb -> 'result'; probs := bp::jsonb -> 'result';
  exception when others then update public.cf_cache set req = null where key = 'rounds'; return -1; end;
  if jsonb_array_length(coalesce(probs->'problems', '[]'::jsonb)) < 1000 then update public.cf_cache set req = null where key = 'rounds'; return -1; end if;
  with d as (
    select (x->>'id')::int cid, x->>'name' cname, (x->>'startTimeSeconds')::bigint t
    from jsonb_array_elements(contests) x where x->>'phase' = 'FINISHED'
  ), s as (
    select (x->>'contestId')::int cid, x->>'index' idx, (x->>'solvedCount')::int cnt from jsonb_array_elements(probs->'problemStatistics') x
  ), p as (
    select (x->>'contestId')::int cid, x->>'index' idx, x->>'name' nm, (x->>'rating')::int rating, x->'tags' tags
    from jsonb_array_elements(probs->'problems') x where x ? 'contestId'
  )
  insert into public.cf_problems (id, cid, idx, name, rating, cnt, tags, div, contest, t)
  select p.cid || p.idx, p.cid, p.idx, p.nm, p.rating, coalesce(s.cnt, 0), p.tags, public.round_div(d.cname), d.cname, d.t
  from p join d using (cid) left join s using (cid, idx)
  on conflict (id) do update set name = excluded.name, rating = excluded.rating, cnt = excluded.cnt, tags = excluded.tags,
    div = excluded.div, contest = excluded.contest, t = excluded.t;
  get diagnostics n = row_count;
  update public.cf_cache set req = null, at = now(), data = jsonb_build_object('rows', n) where key = 'rounds';
  return n;
end $$;

-- the problem bank of one division, compact: rounds once, problems as rows (newest round first)
create or replace function public.bank_get(d text) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'div', d,
    'contests', coalesce((select jsonb_object_agg(cid::text, jsonb_build_array(contest, t)) from (
       select distinct cid, contest, t from public.cf_problems where div = d) q), '{}'::jsonb),
    'rows', coalesce((select jsonb_agg(jsonb_build_array(cid, idx, name, rating, cnt) order by t desc, idx) from public.cf_problems
       where div = d and left(idx, 1) <= case d when '4' then 'G' when '3' then 'F' else 'D' end), '[]'::jsonb),
    'at', (select extract(epoch from at)::bigint from public.cf_cache where key = 'rounds'))
$$;
create or replace function public.dash_bank(d text) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.dash_uid();
  if d not in ('4', '3', '2') then raise exception 'bad division'; end if;
  return public.bank_get(d);
end $$;

-- the Div. 3 A/B cache is replaced by the bank
drop function if exists public.dash_div3();
drop function if exists public.div3_get();
drop function if exists public.div3_build();
drop function if exists public.div3_refresh();
delete from public.cf_cache where key = 'div3ab';

revoke execute on function public.rounds_refresh() from public, anon, authenticated;
revoke execute on function public.rounds_build() from public, anon, authenticated;
revoke execute on function public.bank_get(text) from public, anon, authenticated;
revoke execute on function public.dash_bank(text) from public, anon;
grant execute on function public.dash_bank(text) to authenticated;

-- refresh at 01:00 Astana, build a few minutes later (the job is a no-op while nothing is waiting)
select cron.schedule('rounds-refresh', '0 20 * * *', 'select public.rounds_refresh()');
select cron.schedule('rounds-build', '*/5 * * * *', 'select public.rounds_build()');
