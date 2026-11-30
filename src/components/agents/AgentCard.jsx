import { Badge, Button, Card } from "../ui";
import StatusLight from "./StatusLight";
import AgentSwitch from "./AgentSwitch";
import { formatWhen, latestRun, lastResult, nextRun } from "../../lib/agentStatus";

const AUTONOMY = { 1: "1 Read", 2: "2 Draft", 3: "3 Act with approval", 4: "4 Autonomous" };

function Row({ label, children }) {
  return (
    <div className="flex gap-3 text-[12px]">
      <dt className="w-24 shrink-0 text-ink-muted">{label}</dt>
      <dd className="min-w-0 text-ink-secondary">{children}</dd>
    </div>
  );
}

function nextLabel(agent) {
  if (!agent.enabled) return "Paused";
  const next = nextRun(agent);
  return next ? formatWhen(next) : "No schedule";
}

export default function AgentCard({ agent, busy, onToggle, onOpen }) {
  const last = latestRun(agent.runs);
  const unmonitored = agent.schedule_times?.length > 0 && !agent.monitor_from;
  return (
    <Card className="flex flex-col gap-3 min-w-0">
      <div className="flex items-center gap-2">
        <StatusLight tone={agent.status.tone} />
        <p className="text-[12px] font-medium text-white" role="status">{agent.status.label}</p>
        <div className="ml-auto -my-2">
          <AgentSwitch
            checked={agent.enabled}
            disabled={busy}
            label={`${agent.name} is ${agent.enabled ? "on" : "off"}`}
            onChange={(next) => onToggle(agent, next)}
          />
        </div>
      </div>
      <div>
        <h2 className="text-[15px] font-medium text-white break-words">{agent.name}</h2>
        <p className="text-[12px] text-ink-secondary mt-0.5">{agent.description}</p>
      </div>
      <dl className="space-y-1">
        <Row label="Last run">{formatWhen(last?.started_at)}</Row>
        <Row label="Next expected">{nextLabel(agent)}</Row>
        <Row label="Last result">
          <span className="block truncate" title={lastResult(last)}>{lastResult(last)}</span>
        </Row>
      </dl>
      {unmonitored && (
        <p className="text-[11px] text-amber-800 bg-amber-100 rounded-lg px-3 py-2">
          Missed-run checks are not on yet for this agent.
        </p>
      )}
      <div className="flex items-center gap-2 mt-auto">
        <Badge variant="gray">{AUTONOMY[agent.autonomy_level]}</Badge>
        {agent.pending > 0 && <Badge variant="purple">{agent.pending} awaiting approval</Badge>}
        <Button variant="secondary" className="ml-auto min-h-[44px]" onClick={() => onOpen(agent.id)}>
          Details
        </Button>
      </div>
    </Card>
  );
}
