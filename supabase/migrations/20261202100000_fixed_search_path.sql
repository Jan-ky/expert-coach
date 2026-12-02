-- security advisor: functions without a fixed search_path
alter function public.cf_html_text(text) set search_path = public;
alter function public.profiles_guard_verified() set search_path = public;
alter function public.round_div(text) set search_path = public;
