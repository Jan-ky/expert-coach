create table if not exists public.docs (
  id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create table if not exists public.config (
  key text primary key,
  value text not null
);
alter table public.docs enable row level security;
alter table public.config enable row level security;
revoke all on public.docs from anon, authenticated;
revoke all on public.config from anon, authenticated;

insert into public.docs (id, data) values
  ('state', '{"weeks":{},"notes":{},"ratings":[],"log":{},"icpc":{},"words":{},"v":1}'::jsonb),
  ('coach', '{}'::jsonb),
  ('plan', '{}'::jsonb)
on conflict (id) do nothing;

create or replace function public.patch_state(p text[], v jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare result jsonb;
begin
  insert into docs(id, data) values ('state', '{"weeks":{},"notes":{},"ratings":[],"log":{},"icpc":{},"words":{},"v":1}'::jsonb)
  on conflict (id) do nothing;
  if v is null or v = 'null'::jsonb then
    update docs set data = data #- p, updated_at = now() where id = 'state' returning data into result;
  else
    update docs set data = jsonb_set(data, p, v, true), updated_at = now() where id = 'state' returning data into result;
  end if;
  return result;
end
$$;
revoke all on function public.patch_state(text[], jsonb) from public, anon, authenticated;

create extension if not exists pg_cron;
create extension if not exists pg_net;
