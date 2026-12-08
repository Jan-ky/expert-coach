-- the owner's "Users" screen: every registered account with its goal, deadline, rating and progress (owner only)
create or replace function public.dash_admin_users()
 returns jsonb language plpgsql stable security definer set search_path to 'public', 'auth', 'vault'
as $function$
declare own uuid := nullif((select value from public.config where key = 'owner_uid'), '')::uuid;
begin
  if not public.dash_is_owner() then raise exception 'not_owner' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(x order by x->>'registered' desc) from (
    select jsonb_build_object(
      'email', u.email, 'registered', u.created_at, 'last_sign_in', u.last_sign_in_at, 'confirmed', u.email_confirmed_at is not null,
      'profile', p.uid is not null,
      'cf', coalesce(p.cf_handle, p.cf_claim), 'cf_ok', p.cf_handle is not null, 'acmp', coalesce(p.acmp_id, p.acmp_claim), 'acmp_ok', p.acmp_id is not null,
      'start_date', p.start_date, 'start_rating', p.start_rating, 'goal_rating', p.goal_rating, 'goal_date', p.goal_date,
      'hours_day', p.hours_day, 'days_week', p.days_week, 'lang', p.lang,
      'tg', p.tg_chat_id is not null, 'key', exists (select 1 from vault.secrets s where s.name = 'gemini:' || u.id::text),
      'rating', e.data->'cf'->'rating', 'solved_total', e.data->'cf'->'solvedTotal',
      'week', (select coalesce(sum(greatest(
                  case when jsonb_typeof(l.v->'s') = 'number' then (l.v->>'s')::numeric else 0 end,
                  (case when jsonb_typeof(l.v->'cf') = 'number' then (l.v->>'cf')::numeric else 0 end) +
                  (case when jsonb_typeof(l.v->'acmp') = 'number' then (l.v->>'acmp')::numeric else 0 end))), 0)
               from jsonb_each(case when jsonb_typeof(st.data->'log') = 'object' then st.data->'log' else '{}'::jsonb end) as l(k, v)
               where jsonb_typeof(l.v) = 'object' and l.k >= to_char(current_date - 6, 'YYYY-MM-DD')),
      'last_active', (select max(l.k)
               from jsonb_each(case when jsonb_typeof(st.data->'log') = 'object' then st.data->'log' else '{}'::jsonb end) as l(k, v)
               where jsonb_typeof(l.v) = 'object' and (
                 (jsonb_typeof(l.v->'s') = 'number' and (l.v->>'s')::numeric > 0) or (jsonb_typeof(l.v->'cf') = 'number' and (l.v->>'cf')::numeric > 0) or
                 (jsonb_typeof(l.v->'acmp') = 'number' and (l.v->>'acmp')::numeric > 0) or (jsonb_typeof(l.v->'h') = 'number' and (l.v->>'h')::numeric > 0) or
                 (jsonb_typeof(l.v->'ha') = 'number' and (l.v->>'ha')::numeric > 0)))
    ) x
    from auth.users u
    left join public.profiles p on p.uid = u.id
    left join public.user_docs e on e.uid = u.id and e.id = 'ext'
    left join public.user_docs st on st.uid = u.id and st.id = 'state'
    where own is null or u.id <> own
  ) t), '[]'::jsonb);
end $function$;
revoke all on function public.dash_admin_users() from public, anon;
grant execute on function public.dash_admin_users() to authenticated;
