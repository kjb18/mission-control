# The Barracks: Phase 0 plan

Owner: Khalil Joseph Banares. Prepared 2026-12-05. Status: for review. Nothing in this plan is applied until Khalil approves it.

## 1. What already exists (audited on commit 9af29a3)

| Piece | Where | State |
|---|---|---|
| Agent tables: agents, agent_runs, agent_instruction_history, agent_messages, agent_approvals, alerts | supabase/migrations/0030 | Built |
| Agent functions: agent_get_config, agent_log_run, missed-run check, alert claiming | 0031, 0032 | Built |
| Alert dispatch to push and email | 0033, supabase/functions/dispatch-alerts | Built |
| Agent MCP server with get_agent_config, log_run, add_triage_rfq | server/agent-mcp, functions/api/mcp.js | Built, live, used by RFQ Triage |
| Trust boundary: agent tokens carry an OAuth client_id; is_owner() refuses them | 0029 | Built |
| Agents page and Chief of Staff panel | src/pages/Agents.jsx, src/components/ChiefOfStaffPanel.jsx | Built, basic |
| Deals with payment_terms and payment_due_date; quotations, purchase_orders, deliveries, invoices | 0001, 0024 | Built |

Phase 0 therefore fills gaps; it does not rebuild.

## 2. Key design decision: two connectors

Agents and the Barracks must not share one connector. Scheduled agents read untrusted email; if they could reach owner tools (set orders, approve proposals), a malicious email could steer one agent to give orders to the others.

1. **Agent connector** (existing, /api/mcp). Agent tools only. Unchanged trust rules.
2. **Console connector** (new, /api/console-mcp, its own OAuth client). Owner tools for the Barracks: read every agent, set standing orders, send messages, switch agents on and off, decide proposals, read pipeline movements. Attached only to Khalil's own Claude account for use by the Barracks artifact and the Chief of Staff chat. Never attached to a scheduled task.

The database enforces this: console tools require a console client_id; agent tools require an agent client_id. Neither can call the other's functions.

## 3. Migration 0035_barracks.sql (draft to review)

1. agents: add unit (hq, sales, procurement, finance, marketing), emblem (icon key), sort_order. Seed the 16 agents of the Barracks roster disabled and unmonitored, except rfq-triage, morning-brief and weekly-summary, which run today.
2. activity_log, the audit trail: actor (owner, or an agent id), entity_type, entity_id, action, before, after, reversible, reverted_at, created_at. Owner-only RLS. Written only by security definer functions and triggers.
3. Trigger on deals, quotations, purchase_orders, deliveries and rfqs: every insert and every status or stage change writes activity_log, whoever made it. This feeds "Pipeline movement" and the Chief of Staff reports.
4. Urgent push: activity_log rows for PO received, a client chaser and an RFQ closing within 2 days raise an alert through the existing alerts table and dispatcher.
5. console_oauth_clients table and is_console_client() function, mirroring 0029.

## 4. New agent tools (agent connector)

Each tool is a security definer function that checks is_agent_client(), that the agent is enabled, and that its autonomy level allows the action. Every write lands in activity_log.

| Tool | Effect | Limit |
|---|---|---|
| advance_status | Moves a deal or quotation forward, for example quoted to po | Forward only, never backward, never delete |
| add_note | Adds a note to a deal, company or contact | Add only |
| add_task | Creates a work item assigned to Khalil | Owner only as assignee |
| propose_change | Files a proposal in agent_approvals: prices, new clients, anything else | Changes nothing until approved |
| record_delivery | Doc Maker records a DR: number, date, deal or PO reference | Starts the Collections clock |

## 5. Console tools (console connector)

get_barracks, get_agent_detail, set_orders, send_message, set_enabled, set_autonomy, decide_approval, get_pipeline_movements, revert_activity. Each requires is_console_client().

## 6. Acceptance tests for Phase 0

1. A test agent token cannot call any console tool, and a console token cannot call any agent tool.
2. advance_status refuses a backward move and logs a forward one in activity_log.
3. A test PO received raises exactly one urgent alert.
4. propose_change creates a pending approval and changes nothing else.
5. record_delivery sets the deal's payment_due_date from its payment_terms.
6. Lint, build and the existing test suite pass.

## 7. Khalil's steps after approval

1. Review and approve migration 0035 before it is applied to Supabase.
2. Add the console connector in claude.ai settings with the URL given at that time.
3. Nothing else changes for RFQ Triage, which keeps working throughout.

## 8. Built on this branch (2026-12-05), awaiting review

| Piece | File |
|---|---|
| Migration: roster of 17 agents with units, emblems and explicit allowed_actions; activity_log; deal and pipeline triggers; urgent alerts (PO received, client chaser, RFQ closing within 2 days, hourly check); agent actions; console allow-list and console functions | supabase/migrations/0035_barracks.sql |
| Agent tools: advance_status, add_note, add_task, propose_change, record_delivery, report_chaser | server/agent-mcp/tools.js |
| Console tools: get_barracks, get_agent_detail, set_orders, send_message, set_enabled, decide_approval, get_pipeline_movements, revert_change | server/agent-mcp/console-tools.js, functions/api/console-mcp.js |
| Sign-in metadata for both endpoints | server/agent-mcp/auth.js, server/agent-mcp/handler.js |
| Consent page recognises Barracks clients | src/pages/OAuthConsent.jsx, src/lib/oauthConsent.js |
| Tests: 18 new, 140 total, all passing; lint has no errors; production build succeeds | tests/db/barracks.test.js, tests/consoleMcp.test.js |

Decisions encoded:

1. Each agent may take only the actions in its allowed_actions list; every other write is refused. Prices and new clients always go through propose_change. No agent can delete anything.
2. Status moves are forward only (intake, sourcing, quoted, awarded, delivered, invoiced). Declined and rejected stay owner-only.
3. Alert text is fixed and never carries client names, prices or RFQ details.
4. record_delivery reads "30 days", "Net 45" and "COD" from the deal's payment terms. Other wording leaves the due date unset and says so.
5. New agents are seeded switched off and unmonitored, so no missed-run alerts fire until each is built.

## 9. Khalil's steps to go live (after approving this branch)

1. Merge barracks/phase-0 into main. Cloudflare Pages deploys /api/console-mcp.
2. Supabase, SQL Editor: run supabase/migrations/0035_barracks.sql.
3. Supabase, Authentication, OAuth Apps: add a second client named `Claude Barracks`, type Confidential, redirect URI `https://claude.ai/api/mcp/auth_callback`, Token Endpoint Auth Method `client_secret_post`. Paste the secret only into Claude.
4. SQL Editor, with that client ID:

```sql
insert into public.console_oauth_clients (client_id, label)
values ('paste-barracks-client-id', 'Claude Barracks');
```

5. Claude, Settings, Connectors, Add custom connector: name `Mission Control Barracks`, URL `https://mission-control-37t.pages.dev/api/console-mcp`, use your own OAuth client, paste the ID and secret. The consent page should describe the Barracks console and show no warning.
6. Never attach `Mission Control Barracks` to a scheduled task. Scheduled tasks keep using `Mission Control`.
