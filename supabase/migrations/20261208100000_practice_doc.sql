-- the "practice" doc: easier swaps, "solved with help" marks, sprints, the contest picked for the week
create or replace function public.dash_doc_set(doc text, k text, v jsonb)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare u uuid := public.dash_uid();
begin
  if doc not in ('reviews','helper','notes','schedule','practice') then raise exception 'doc not allowed'; end if;
  if public.dash_is_owner() then
    insert into public.docs (id, data) values (doc, '{}'::jsonb) on conflict (id) do nothing;
    if v is null or v = 'null'::jsonb then update public.docs set data = data - k, updated_at = now() where id = doc;
    else update public.docs set data = jsonb_set(coalesce(data, '{}'::jsonb), array[k], v, true), updated_at = now() where id = doc; end if;
  else
    insert into public.user_docs (uid, id, data) values (u, doc, '{}'::jsonb) on conflict (uid, id) do nothing;
    if v is null or v = 'null'::jsonb then update public.user_docs set data = data - k, updated_at = now() where uid = u and id = doc;
    else update public.user_docs set data = jsonb_set(coalesce(data, '{}'::jsonb), array[k], v, true), updated_at = now() where uid = u and id = doc; end if;
  end if;
end $function$;

create or replace function public.dash_load(ids text[])
 returns table(id text, data jsonb)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare u uuid := public.dash_uid();
begin
  if public.dash_is_owner() then
    return query select d.id, d.data from public.docs d where d.id = any(ids) and d.id in ('state','coach','plan','ext','reviews','virtual','helper','notes','schedule','practice');
  else
    return query select d.id, d.data from public.user_docs d where d.uid = u and d.id = any(ids) and d.id in ('state','coach','plan','ext','reviews','virtual','helper','notes','schedule','practice');
  end if;
end $function$;
