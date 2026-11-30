-- Schedules for agent monitoring.
-- BEFORE running: deploy dispatch-alerts, and create the Vault secrets
-- project_url and dispatch_secret by hand (Project Settings, Vault). The
-- value of dispatch_secret must equal the DISPATCH_SECRET function secret.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule('agent-check-missed', '*/5 * * * *',
  $$ select public.agent_check_missed(); $$);

select cron.schedule('agent-dispatch-alerts', '* * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
           || '/functions/v1/dispatch-alerts',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-dispatch-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'dispatch_secret')),
    body := '{}'::jsonb)
  where exists (select 1 from public.alerts where delivered_at is null and attempts < 5);
$$);
-- Rollback: select cron.unschedule('agent-check-missed');
--           select cron.unschedule('agent-dispatch-alerts');
