// Compact live agent status for the homepage. Also the way into /agents from
// the homepage on iPhone, whose bottom bar has no "More" button.
import { Link } from "react-router-dom";
import StatusLight from "./StatusLight";
import { healthSummary } from "../../lib/agentStatus";
import { useAgents } from "../../lib/useAgents";

const CHIP = "inline-flex items-center gap-1.5 min-h-[36px] rounded-lg border border-line bg-base-900 px-3 text-[12px]";

export default function AgentStatusPanel() {
  const { loaded, agents, error } = useAgents();
  // Stays out of the way until the agent tables exist.
  if (!loaded) return null;
  const health = healthSummary(agents.map((a) => a.status));
  return (
    <nav aria-label="Agent status" className="shrink-0 flex flex-wrap items-center gap-2 px-3 pt-2">
      <Link to="/agents" className={`${CHIP} font-medium text-white`}>
        Agents: {health.healthy} of {health.total} healthy
      </Link>
      {agents.map((a) => (
        <Link key={a.id} to={`/agents?agent=${a.id}`} className={`${CHIP} text-ink-secondary min-w-0`}>
          <StatusLight tone={a.status.tone} />
          <span className="truncate max-w-[180px]">{a.name}</span>
          <span className="text-white">{a.status.label}</span>
        </Link>
      ))}
      {error && <span role="alert" className="text-[11px] text-red-700">Not updating. Open Agents to check.</span>}
    </nav>
  );
}
