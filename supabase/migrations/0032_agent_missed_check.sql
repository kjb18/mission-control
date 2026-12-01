-- Missed-run check, every 5 minutes. Delivers nothing: phone alerts are
-- scheduled separately in 0033.
create extension if not exists pg_cron;

select cron.schedule('agent-check-missed', '*/5 * * * *',
  $$ select public.agent_check_missed(); $$);
-- Rollback: select cron.unschedule('agent-check-missed');
