-- the sign-up form asks only for the Codeforces handle (the site fetches the rating); acmp is added later in Settings

-- the start date is checked only when it is new or changed, so editing the profile months later still saves
create or replace function public.dash_profile_save(p jsonb)
 returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
declare u uuid := public.dash_uid(); sd date; gd date; gr int; hd numeric; dw int; sr int; first boolean;
  cf text := nullif(trim(coalesce(p->>'cf_handle', '')), ''); ac text := nullif(trim(coalesce(p->>'acmp_id', '')), ''); old public.profiles;
begin
  if public.dash_is_owner() then raise exception 'owner_uses_config'; end if;
  if cf is null then raise exception 'cf_handle required'; end if;
  select * into old from public.profiles where uid = u;
  first := old.uid is null;
  sd := coalesce(nullif(p->>'start_date', '')::date, current_date);
  if (first or sd is distinct from old.start_date) and (sd < current_date - 120 or sd > current_date + 60) then raise exception 'bad_start_date'; end if;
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

-- add, change or remove the acmp profile from Settings (a changed id has to be verified again)
create or replace function public.dash_acmp_set(a text)
 returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
declare u uuid := public.dash_uid(); ac text := nullif(trim(coalesce(a, '')), '');
begin
  if public.dash_is_owner() then raise exception 'owner_uses_config'; end if;
  if ac is not null and ac !~ '^[0-9]{1,9}$' then raise exception 'bad_acmp'; end if;
  update public.profiles set acmp_claim = ac,
    acmp_id = case when ac is not null and acmp_id = ac then acmp_id else null end,
    verify = case when coalesce(acmp_claim, '') is distinct from coalesce(ac, '') then verify - 'acmp' else verify end,
    updated_at = now()
  where uid = u;
  if not found then raise exception 'no_profile'; end if;
  return public.dash_me();
end $function$;
revoke all on function public.dash_acmp_set(text) from public, anon;
grant execute on function public.dash_acmp_set(text) to authenticated;
