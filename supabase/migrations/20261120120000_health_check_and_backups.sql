-- 1) Health check: alert in Telegram (once a day) when the Codeforces sync is stale or the morning message did not go out.
create or replace function public.health_check(p_test boolean default false) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  tok text; chat text; dash text; last_sync bigint; stale_h numeric; problems text[] := '{}';
  today_almaty date := (now() at time zone 'Asia/Almaty')::date;
  hour_almaty int := extract(hour from now() at time zone 'Asia/Almaty');
  sent_flag text; msg text; morning_ok boolean;
begin
  select value into tok from config where key = 'telegram_token';
  select value into chat from config where key = 'chat_id';
  select value into dash from config where key = 'dashboard_url';
  select value into sent_flag from config where key = 'health_alert_day';
  select (data->'cf'->>'lastSync')::bigint into last_sync from docs where id = 'ext';
  stale_h := round((extract(epoch from now()) - coalesce(last_sync, 0)) / 3600.0, 1);
  if stale_h > 3 then
    problems := problems || ('Codeforces синхрондауы ' || stale_h || ' сағаттан бері жаңармады');
  end if;
  select exists (select 1 from docs, jsonb_array_elements(coalesce(data->'history', '[]'::jsonb)) h
                 where id = 'coach' and h->>'date' = today_almaty::text and h->>'kind' = 'таңғы') into morning_ok;
  if hour_almaty >= 8 and not morning_ok then
    problems := problems || 'бүгінгі 07:00 хабарламасы жіберілмеген'::text;
  end if;
  if p_test then
    msg := '✅ Жүйе тексеруі жұмыс істеп тұр. Ақау болса, күніне бір рет осылай ескертемін.' ||
           case when array_length(problems, 1) > 0 then E'\nҚазір табылғаны: ' || array_to_string(problems, '; ') else E'\nҚазір бәрі қалыпты.' end;
  elsif array_length(problems, 1) > 0 and coalesce(sent_flag, '') <> today_almaty::text then
    msg := E'⚠️ Жаттықтырушы жүйесінде ақау:\n• ' || array_to_string(problems, E'\n• ') ||
           E'\n\nДашбордтағы «Тексеру» батырмасын басып көріңіз. Түзелмесе, Claude-қа «бот жұмыс істемей тұр» деп жазыңыз.' ||
           coalesce(E'\nДашборд: ' || dash, '');
    insert into config(key, value) values ('health_alert_day', today_almaty::text)
      on conflict (key) do update set value = excluded.value;
  end if;
  if msg is not null and tok is not null and chat is not null then
    perform net.http_post(url := 'https://api.telegram.org/bot' || tok || '/sendMessage',
      headers := '{"content-type":"application/json"}'::jsonb,
      body := jsonb_build_object('chat_id', chat, 'text', msg, 'disable_web_page_preview', true),
      timeout_milliseconds := 20000);
  end if;
  return jsonb_build_object('stale_hours', stale_h, 'morning_ok', morning_ok, 'problems', to_jsonb(problems), 'sent', msg is not null);
end $$;
revoke all on function public.health_check(boolean) from public, anon, authenticated;

-- 2) Daily snapshot of every coach document, kept 45 days (restore: copy a row from docs_history back into docs).
create table if not exists public.docs_history (
  day date not null,
  id text not null,
  data jsonb not null,
  primary key (day, id)
);
alter table public.docs_history enable row level security;
revoke all on public.docs_history from anon, authenticated;

create or replace function public.backup_docs() returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into docs_history (day, id, data)
    select (now() at time zone 'Asia/Almaty')::date, id, data from docs
  on conflict (day, id) do update set data = excluded.data;
  get diagnostics n = row_count;
  delete from docs_history where day < (now() at time zone 'Asia/Almaty')::date - 45;
  return n;
end $$;
revoke all on function public.backup_docs() from public, anon, authenticated;

select cron.schedule('coach-health', '20 * * * *', $$select public.health_check()$$);
select cron.schedule('coach-backup', '50 18 * * *', $$select public.backup_docs()$$);
