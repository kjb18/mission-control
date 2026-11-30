# Gate G1: prove the agent connection

Do these in order. **If any check fails, stop** and decide what to do before going on.
Nothing here turns on monitoring, push alerts or the Agents page: those come after this gate.

Replace `<app>` with your production Mission Control address.

## 1. Lock down owner access
1. Supabase, SQL Editor: run `supabase/migrations/0029_agent_access.sql`.
2. Reload Mission Control. You must still see your Pipeline and Triage data.
   If you do not, run `supabase/migrations/0002_update_owner_email.sql` to roll back.

## 2. Update the Edge Functions
From the repo folder on branch `feat/agents-phase-1`, run each line.
If a function was first deployed with special flags, keep using them.

```bash
supabase functions deploy clickup-proxy
supabase functions deploy google-calendar-proxy
supabase functions deploy google-calendar-auth
supabase functions deploy parse-rfq
supabase functions deploy render-quotation
supabase functions deploy send-invoice
supabase functions deploy generate-learning-module
```

Then in the app check: the calendar loads, the ClickUp Hitlist loads, and Intake can parse pasted text.

## 3. Add the monitoring tables
SQL Editor: run `0030_agent_monitoring.sql`, then `0031_agent_functions.sql`.
Do **not** run 0032 yet.

## 4. Publish the app
Merging the branch into `main` publishes the consent page and `/api/mcp` through Cloudflare Pages.
Then open `<app>/.well-known/oauth-protected-resource/api/mcp`.
It must show JSON whose `resource` is exactly `<app>/api/mcp`.

## 5. Turn on the Supabase OAuth server
Supabase, Authentication:
1. **URL Configuration:** the Site URL must be `<app>`. Note the old value first, because sign-in emails use it.
2. **OAuth Server:** turn it on. Authorization path: `/oauth/consent`. Leave **dynamic client registration off**.

Do not change the token signing keys. If sign-in later fails with a signing key error, stop and ask first.

## 6. Security check with a temporary client
1. Authentication, OAuth Apps, Add a new client: name `Gate G1 temporary`, type **Public**,
   redirect URI `http://localhost:8976/callback`. Copy its client ID.
   Do **not** add it to the allowlist.
2. In Terminal, from the repo folder (the anon key is the public one from Supabase, Project Settings, API):

```bash
SUPABASE_URL=https://vshayupzatxuawikcsio.supabase.co SUPABASE_ANON_KEY=paste-anon-key GATE_CLIENT_ID=paste-client-id node scripts/gate-g1.mjs
```

3. Open the printed address, sign in with your **password** (an emailed link loses your place), and approve.
   The page warns you about this client. That is expected here.
4. Every line should say PASS. A FAIL under "Account API" means any connector token could try that
   account change, including Claude's. Stop and decide before going on.
5. **Delete the temporary client**, whatever the result.

## 7. Connect Claude
1. Supabase, OAuth Apps: add a client named `Claude`, type **Confidential**,
   redirect URI `https://claude.ai/api/mcp/auth_callback`. Copy the ID and the secret.
   The secret is shown once. Paste it only into Claude.
2. SQL Editor, using that client ID:

```sql
insert into public.agent_oauth_clients (client_id, label)
values ('paste-claude-client-id', 'Claude');
```

3. Claude, Settings, Connectors, Add custom connector: name `Mission Control`, URL `<app>/api/mcp`,
   sign in now, **use your own OAuth client**, paste the ID and secret.
4. On the consent page there should be **no** warning. Approve.

## 8. Prove it works
1. In a new Claude chat with the connector: "Call get_agent_config for monitoring-test, then
   log_run for monitoring-test with status success and summary Gate test."
2. SQL Editor: `select status, summary, started_at from public.agent_runs order by started_at desc limit 3;`
3. **Unattended:** at least 2 hours later (tokens normally expire after 1), have a one-time scheduled
   task in Claude make the same two calls while you are away. Check the same query.
   If it asks you to sign in again, the gate has **failed**.
4. **Kill switch:** delete the `Claude` row from `agent_oauth_clients`, call again and confirm it is
   refused, then insert the row again.

Report back what passed. If everything did, the next steps are push and ClickUp delivery,
schedules (0032), the Agents page and the homepage panel.

Note for those next steps: test runs that failed before delivery exists leave undelivered rows in
`alerts`. They must be marked delivered before 0032 is applied, so old tests do not send pushes.
