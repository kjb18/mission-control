// Agents data access (migrations 0030 and 0031). Owner-only through RLS.
import { supabase } from "./supabaseClient";
import { monthStartIso } from "./agentStatus";

const RUNS_SHOWN = 20;
const TABLES = ["agents", "agent_runs", "agent_messages", "agent_approvals", "alerts"];

const unwrap = ({ data, error }) => {
  if (error) throw error;
  return data;
};

/** True when the error only means the agent migrations are not applied yet. */
export const isMissingSetup = (error) => ["42P01", "PGRST205"].includes(error?.code);

/** Agents with their latest runs, pending approvals and this month's costs. */
export async function fetchOverview() {
  const [agents, approvals, monthRuns] = await Promise.all([
    supabase.from("agents").select("*").is("retired_at", null).order("created_at").order("id").then(unwrap),
    supabase.from("agent_approvals").select("*").eq("status", "pending").order("created_at").then(unwrap),
    supabase.from("agent_runs").select("status, cost_usd").gte("started_at", monthStartIso()).limit(1000).then(unwrap),
  ]);
  const runs = await Promise.all(
    agents.map((a) =>
      supabase
        .from("agent_runs")
        .select("*")
        .eq("agent_id", a.id)
        .order("started_at", { ascending: false })
        .limit(RUNS_SHOWN)
        .then(unwrap)
    )
  );
  return { agents: agents.map((a, i) => ({ ...a, runs: runs[i] })), approvals, monthRuns };
}

export async function fetchAccessAndAlerts() {
  const [clients, alerts] = await Promise.all([
    supabase.from("agent_oauth_clients").select("*").order("created_at").then(unwrap),
    supabase.from("alerts").select("*").is("acknowledged_at", null).order("created_at", { ascending: false }).limit(10).then(unwrap),
  ]);
  return { clients, alerts };
}

export const fetchMessages = (agentId) =>
  supabase.from("agent_messages").select("*").eq("agent_id", agentId).order("created_at", { ascending: false }).limit(20).then(unwrap);

export const fetchInstructionHistory = (agentId) =>
  supabase.from("agent_instruction_history").select("*").eq("agent_id", agentId).order("version", { ascending: false }).limit(20).then(unwrap);

export const setAgentEnabled = (id, enabled) =>
  supabase.from("agents").update({ enabled }).eq("id", id).then(unwrap);

/** The database trigger versions the text and keeps the history. */
export const saveInstructions = (id, body) =>
  supabase.from("agents").update({ standing_instructions: body }).eq("id", id).then(unwrap);

export const sendMessage = (agentId, body) =>
  supabase.from("agent_messages").insert({ agent_id: agentId, body }).then(unwrap);

/** Records the decision only. Nothing is executed in Phase 1. */
export const decideApproval = (id, status) =>
  supabase
    .from("agent_approvals")
    .update({ status, decided_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "pending")
    .then(unwrap);

/** Takes effect on the client's next call. */
export const revokeClient = (clientId) =>
  supabase.from("agent_oauth_clients").delete().eq("client_id", clientId).then(unwrap);

export const sendTestAlert = () =>
  supabase
    .from("alerts")
    .insert({
      tier: "critical",
      kind: "test",
      title: "Mission Control: test alert",
      body_short: "This is a test. Open Mission Control.",
    })
    .then(unwrap);

export const acknowledgeAlert = (id) =>
  supabase.from("alerts").update({ acknowledged_at: new Date().toISOString() }).eq("id", id).then(unwrap);

let channelCount = 0;

/** Calls onChange on any agent table change. Returns an unsubscribe function. */
export function subscribeToAgents(onChange) {
  channelCount += 1;
  // The homepage panel and the page can both be subscribed, so names are unique.
  const channel = supabase.channel(`agents-${channelCount}`);
  for (const table of TABLES) {
    channel.on("postgres_changes", { event: "*", schema: "public", table }, onChange);
  }
  channel.subscribe();
  return () => supabase.removeChannel(channel);
}
