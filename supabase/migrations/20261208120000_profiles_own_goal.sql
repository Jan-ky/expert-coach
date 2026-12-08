-- every registered user's own path: goal rank, deadline (null = estimated by cloud/coach/plan.ts), hours a day, days a week
alter table public.profiles
  add column if not exists goal_rating int not null default 1600,
  add column if not exists goal_date date,
  add column if not exists hours_day numeric(3,1) not null default 3,
  add column if not exists days_week int not null default 6;
alter table public.profiles drop constraint if exists profiles_goal_rating_chk;
alter table public.profiles add constraint profiles_goal_rating_chk check (goal_rating in (1200, 1400, 1600, 1900, 2100));
alter table public.profiles drop constraint if exists profiles_hours_day_chk;
alter table public.profiles add constraint profiles_hours_day_chk check (hours_day between 0.5 and 12);
alter table public.profiles drop constraint if exists profiles_days_week_chk;
alter table public.profiles add constraint profiles_days_week_chk check (days_week between 1 and 7);
-- users who registered before keep the end date they had (start + 286 days)
update public.profiles set goal_date = start_date + 286 where goal_date is null;

create or replace function public.dash_profile_save(p jsonb)
 returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
declare u uuid := public.dash_uid(); sd date; gd date; gr int; hd numeric; dw int; sr int; first boolean;
  cf text := nullif(trim(coalesce(p->>'cf_handle', '')), ''); ac text := nullif(trim(coalesce(p->>'acmp_id', '')), ''); old public.profiles;
begin
  if public.dash_is_owner() then raise exception 'owner_uses_config'; end if;
  if cf is null then raise exception 'cf_handle required'; end if;
  sd := coalesce(nullif(p->>'start_date', '')::date, current_date);
  if sd < current_date - 120 or sd > current_date + 60 then raise exception 'bad_start_date'; end if;
  sr := greatest(0, least(4000, coalesce((p->>'start_rating')::int, 0)));
  gr := coalesce((p->>'goal_rating')::int, 1600);
  if gr not in (1200, 1400, 1600, 1900, 2100) then raise exception 'bad_goal'; end if;
  if gr <= sr then raise exception 'goal_reached'; end if;
  gd := nullif(p->>'goal_date', '')::date;
  if gd is not null and (gd < sd + 28 or gd > sd + 1100) then raise exception 'bad_goal_date'; end if;
  hd := coalesce((p->>'hours_day')::numeric, 3);
  if hd < 0.5 or hd > 12 then raise exception 'bad_hours'; end if;
  dw := coalesce((p->>'days_week')::int, 6);
  if dw < 1 or dw > 7 then raise exception 'bad_days'; end if;
  select * into old from public.profiles where uid = u;
  first := old.uid is null;
  insert into public.profiles as pr (uid, cf_claim, acmp_claim, start_date, start_rating, lang, goal_rating, goal_date, hours_day, days_week)
  values (u, cf, ac, sd, sr, coalesce(p->>'lang', 'kk'), gr, gd, hd, dw)
  on conflict (uid) do update set cf_claim = excluded.cf_claim, acmp_claim = excluded.acmp_claim, start_date = excluded.start_date,
    start_rating = excluded.start_rating, lang = excluded.lang, goal_rating = excluded.goal_rating, goal_date = excluded.goal_date,
    hours_day = excluded.hours_day, days_week = excluded.days_week, updated_at = now(),
    verify = (case when lower(coalesce(old.cf_claim, '')) is distinct from lower(cf) then pr.verify - 'cf' else pr.verify end)
             - (case when coalesce(old.acmp_claim, '') is distinct from coalesce(ac, '') then 'acmp' else '' end),
    acmp_id = case when ac is null then null else pr.acmp_id end;
  return public.dash_me();
end $function$;

create or replace function public.dash_me()
 returns jsonb language plpgsql stable security definer set search_path to 'public', 'vault'
as $function$
declare u uuid := public.dash_uid(); own boolean := public.dash_is_owner(); pr public.profiles;
begin
  select * into pr from public.profiles where uid = u;
  return jsonb_build_object(
    'uid', u, 'owner', own,
    'profile', case when pr.uid is null then null else jsonb_build_object(
      'cf_handle', pr.cf_handle, 'cf_claim', coalesce(pr.cf_claim, pr.cf_handle), 'acmp_id', pr.acmp_id, 'acmp_claim', coalesce(pr.acmp_claim, pr.acmp_id),
      'verify', jsonb_build_object(
        'cf', case when pr.verify ? 'cf' then jsonb_build_object('problem', pr.verify->'cf'->'problem', 'at', pr.verify->'cf'->'at') end,
        'acmp', case when pr.verify ? 'acmp' then jsonb_build_object('problem', pr.verify->'acmp'->'problem', 'at', pr.verify->'acmp'->'at') end),
      'start_date', pr.start_date, 'start_rating', pr.start_rating, 'lang', pr.lang,
      'goal_rating', pr.goal_rating, 'goal_date', pr.goal_date, 'hours_day', pr.hours_day, 'days_week', pr.days_week) end,
    'has_key', exists (select 1 from vault.secrets where name = 'gemini:' || u::text) or own,
    'own_key', exists (select 1 from vault.secrets where name = 'gemini:' || u::text),
    'tg_linked', case when own then (select value from public.config where key = 'chat_id') is not null else pr.tg_chat_id is not null end,
    'bot', (select value from public.config where key = 'bot_username'));
end $function$;
