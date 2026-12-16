-- Supabase SQL Editor me chalao. Vercel Hobby me har-minute cron nahi chalta, isliye Supabase khud app ke
-- /api/v1/cron/* ko call karega (pg_cron + pg_net). Web push isi se jaata hai (dispatch-outbox).
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
declare
  app_url text := 'https://YOUR-APP.vercel.app';   -- <- apna URL
  secret  text := 'YOUR_CRON_SECRET';              -- <- .env wala CRON_SECRET
  j record;
begin
  for j in select * from (values
    ('dispatch-outbox',                 '* * * * *'),
    ('dispatch-announcements',          '*/5 * * * *'),
    ('generate-monthly-dues',           '30 * * * *'),
    ('apply-late-fees',                 '30 * * * *'),
    ('fee-reminders',                   '0 * * * *'),
    ('birthday-digest',                 '0 * * * *'),
    ('monthly-close',                   '0 * * * *'),
    ('materialize-recurring-expenses',  '0 * * * *')
  ) as t(name, sched)
  loop
    perform cron.schedule('erp-' || j.name, j.sched, format(
      $f$select net.http_get(url := %L, headers := jsonb_build_object('Authorization', %L))$f$,
      app_url || '/api/v1/cron/' || j.name, 'Bearer ' || secret));
  end loop;
end $$;
-- Band karna ho: select cron.unschedule(jobid) from cron.job where jobname like 'erp-%';
