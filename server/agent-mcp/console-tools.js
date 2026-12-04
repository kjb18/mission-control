// Owner tools for the Barracks console connector (/api/console-mcp).
// Scheduled agents never receive this connector: the database admits only
// clients on the console list, and never a client that is also on the agent list.
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { AGENT_ID, callFunction, refusal, reply } from "./tools.js";

export function buildConsoleServer(context) {
  const server = new McpServer({ name: "mission-control-barracks", version: "1.0.0" });
  const tool = (name, description, inputSchema, fn, args) =>
    server.registerTool(name, { description, inputSchema }, async (input) => {
      const { data, failure } = await callFunction(context, fn, args(input));
      return failure ? refusal(failure) : reply(data);
    });

  tool("get_barracks",
    "The whole roster: every agent with its unit, switch, last run and what waits for the owner.",
    z.object({}), "console_get_barracks", () => ({}));

  tool("get_agent_detail",
    "One agent: its last 20 runs, standing orders history, messages and pending proposals.",
    z.object({ agent_id: AGENT_ID }), "console_get_agent", ({ agent_id }) => ({ p_agent_id: agent_id }));

  tool("set_orders",
    "Replace an agent's standing orders. The agent reads them at the start of its next run. History is kept.",
    z.object({ agent_id: AGENT_ID, orders: z.string().max(8000) }),
    "console_set_orders", ({ agent_id, orders }) => ({ p_agent_id: agent_id, p_body: orders }));

  tool("send_message",
    "Send a message to an agent. It reads and answers it on its next run.",
    z.object({ agent_id: AGENT_ID, body: z.string().min(1).max(4000) }),
    "console_send_message", ({ agent_id, body }) => ({ p_agent_id: agent_id, p_body: body }));

  tool("set_enabled",
    "Switch an agent on or off. A switched-off agent logs a paused run and changes nothing.",
    z.object({ agent_id: AGENT_ID, enabled: z.boolean() }),
    "console_set_enabled", ({ agent_id, enabled }) => ({ p_agent_id: agent_id, p_enabled: enabled }));

  tool("decide_approval",
    "Approve or reject a pending agent proposal.",
    z.object({ approval_id: z.uuid(), decision: z.enum(["approved", "rejected"]), note: z.string().max(1000).optional() }),
    "console_decide_approval",
    ({ approval_id, decision, note }) => ({ p_approval_id: approval_id, p_decision: decision, p_note: note ?? null }));

  tool("get_pipeline_movements",
    "Recent changes to the pipeline and who made them, newest first.",
    z.object({ limit: z.number().int().min(1).max(100).optional() }),
    "console_get_movements", ({ limit }) => ({ p_limit: limit ?? 30 }));

  tool("revert_change",
    "Undo a pipeline status change by its change-log id. Only status changes can be undone.",
    z.object({ activity_id: z.uuid() }),
    "console_revert_activity", ({ activity_id }) => ({ p_activity_id: activity_id }));

  return server;
}
