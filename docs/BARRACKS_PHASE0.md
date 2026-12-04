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
