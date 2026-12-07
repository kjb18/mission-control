import { useCallback, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { EmptyState, PageHeader, StatCard } from "../components/ui";
import { BARRACKS_URL } from "../lib/barracks";
import AgentCard from "../components/agents/AgentCard";
import BarracksLink from "../components/agents/BarracksLink";
import AgentDrawer from "../components/agents/AgentDrawer";
import ApprovalQueue from "../components/agents/ApprovalQueue";
import AccessAndAlerts from "../components/agents/AccessAndAlerts";
import Toast, { useToast } from "../components/Toast";
import { decideApproval, isMissingSetup, setAgentEnabled } from "../lib/agents";
import { healthSummary, monthCost } from "../lib/agentStatus";
import { useAgents } from "../lib/useAgents";

export default function Agents() {
  const { loaded, agents, approvals, monthRuns, error, version, refresh } = useAgents();
  // Alerts link here as /agents?agent=<id>.
  const [params, setParams] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [toast, showToast] = useToast();
  const done = useCallback((m) => showToast(m), [showToast]);
  const failed = useCallback((m) => showToast(m, "error"), [showToast]);
  const close = useCallback(() => setParams({}, { replace: true }), [setParams]);

  async function act(work, doneText) {
    setBusy(true);
    try {
      await work();
      done(doneText);
      await refresh();
    } catch (e) {
      failed(e.message);
    } finally {
      setBusy(false);
    }
  }

  const health = healthSummary(agents.map((a) => a.status));
  const cost = monthCost(monthRuns);
  const open = agents.find((a) => a.id === params.get("agent"));

  if (error && isMissingSetup(error)) {
    return (
      <EmptyState
        title="Agent monitoring is not set up yet"
        subtitle="Apply database migrations 0030 and 0031, then reload this page."
      />
    );
  }

  return (
    <>
      <div className="space-y-4">
        <PageHeader title="Agents" subtitle="What is running, what failed and what needs you." />
        <a
          href={BARRACKS_URL}
          target="_blank"
          rel="noreferrer"
          className="flex items-center justify-between gap-3 rounded-xl border border-line bg-base-900 px-4 py-3 text-[13px] text-white hover:border-line-strong"
        >
          <span>
            <span className="font-medium">Open the Barracks</span>
            <span className="text-ink-secondary"> · talk to the Chief of Staff and every agent, give orders, approve proposals</span>
          </span>
          <span aria-hidden="true">↗</span>
        </a>
        <BarracksLink />
        {error && (
          <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-[13px] text-red-700">
            Couldn&apos;t refresh agents: {error.message}. Anything shown below may be out of date.
          </p>
        )}
        {!loaded && !error && <p className="text-[13px] text-ink-secondary">Loading agents…</p>}
        {loaded && (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              <StatCard
                label="Health"
                value={`${health.healthy} of ${health.total}`}
                sub="agents healthy"
                color={health.healthy === health.total ? "green" : "amber"}
              />
              <StatCard label="Awaiting approval" value={approvals.length} />
              <StatCard
                label="Cost this month"
                value={cost.total === null ? "Not reported" : `$${cost.total.toFixed(2)}`}
                sub={cost.unreported ? `${cost.unreported} run${cost.unreported === 1 ? "" : "s"} did not report cost` : undefined}
              />
            </div>
            {!agents.length && <EmptyState title="No agents yet" subtitle="Migration 0031 adds the first two." />}
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {agents.map((a) => (
                <AgentCard
                  key={a.id}
                  agent={a}
                  busy={busy}
                  onToggle={(agent, on) => act(() => setAgentEnabled(agent.id, on), `${agent.name} switched ${on ? "on" : "off"}`)}
                  onOpen={(id) => setParams({ agent: id })}
                />
              ))}
            </div>
            <ApprovalQueue
              approvals={approvals}
              agents={agents}
              busy={busy}
              onDecide={(id, status) => act(() => decideApproval(id, status), `Marked ${status}`)}
            />
            <AccessAndAlerts version={version} onDone={done} onError={failed} />
          </>
        )}
      </div>
      {open && (
        <AgentDrawer key={open.id} agent={open} version={version} onClose={close} onDone={done} onError={failed} />
      )}
      <Toast toast={toast} />
    </>
  );
}
