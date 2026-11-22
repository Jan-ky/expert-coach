# Expert-ке жол

Codeforces-те **Expert (1600) деңгейіне 29.08.2027 дейін** жетуге арналған жеке жаттықтырушы жүйесі.

## Не бар

| Бөлік | Қайда | Не істейді |
|---|---|---|
| Дашборд | `expert_jolu.html` (claude.ai артефакті) | Бүгінгі миссия, рейтинг сатысы, болжам, жарыстан кейінгі разбор, AI тренер, іздеу көмекшісі (жадынама, Codeforces, cp-algorithms, e-maxx, Wikipedia), прогресс, 41 апталық жоспар |
| Бұлттағы бот | `cloud/coach/` (Supabase Edge Function `coach`) | Telegram хабарламалары 07:00 / 15:00 / 19:00, апталық жоспар, Codeforces + acmp синхрондау, жарыс ескертулері |
| Қосымша жұмыстар | `cloud/coach-extra/` (Edge Function `coach-extra`) | Сейсенбі/жұма виртуал жарыс ұсынысы, жексенбі қателер мен жылдамдық қорытындысы, күн сайын 07:05 қайталау (жадынама + қайта шығару + кешегі жарыстың upsolve) |
| Дерекқор | `supabase/migrations/`, `supabase/cron_jobs.sql` | `docs` / `config` кестелері, `patch_state`, acmp және Codeforces-ті pg_net арқылы алу, pg_cron кестесі |
| Дашборд көзі | `tools/build/` | `dash_tpl.html` + `build_dash.py` → `expert_jolu.html` (аударма сөздігі `i18n_dict.json`, тест үшін `mk_mock2.py`) |
| Белгішелер | `tools/make_shortcuts.py` | Жұмыс үстелі / Start / автоіске қосу белгішелері (Chrome-да жеке терезе) |
| Жаттықтырушы ережелері | `docs/COACH_playbook.md` | Мақсат, оқу бағдарламасы, қайта жоспарлау ережелері |
| ICPC есептері | `ICPC_2026_*` | 14 есептің қазақша және орысша аудармасы |

## Қалай жұмыс істейді

```
Codeforces API / acmp.ru ──► Supabase (Edge Functions + pg_cron + pg_net) ──► Telegram бот
                                        │
                                        └──► public.docs (state, coach, plan, ext, reviews, virtual)
                                                       │
                                     claude.ai артефакті (Supabase коннекторы арқылы оқиды/жазады)
```

- Күнделікті хабарламалар мен синхрондау Claude токенін жұмсамайды, бәрі Supabase-те жүреді.
- Дашбордтағы AI тренер (разбор, кодты талдау) пайдаланушының Claude аккаунтын қолданады.

## Қауіпсіздік торы

- `health_check()` (pg_cron `coach-health`, сағат сайын): Codeforces синхрондауы 3 сағаттан ескірсе немесе 07:00 хабарламасы кетпесе, Telegram-ға күніне бір рет ескерту жібереді.
- `backup_docs()` (pg_cron `coach-backup`, күн сайын 23:50 Алматы): барлық `docs` жолдарының көшірмесі `docs_history` кестесінде 45 күн сақталады.

## Қайта орнату

1. Supabase жобасын құрып, `supabase/migrations/` ішіндегі SQL файлдарды ретімен орындаңыз.
2. `public.config` кестесіне кілттерді қосыңыз: `cron_secret`, `setup_key`, `webhook_secret`, `telegram_token`, `chat_id`, `cf_handle`, `acmp_id`, `dashboard_url`.
3. `cloud/coach` және `cloud/coach-extra` функцияларын `verify_jwt = false` күйінде орналастырыңыз.
4. `supabase/cron_jobs.sql` ішіндегі `<PROJECT_REF>` орнына жоба идентификаторын қойып, орындаңыз.

**Құпия кілттер (бот токені, cron_secret және т.б.) бұл репозиторийде жоқ және болмауы керек.**
