import { Button, Card, CardHeader } from "../ui";
import { formatWhen } from "../../lib/agentStatus";

/** evidence: [{ label, value, url }]. Written by agents, so shown as plain text. */
function Evidence({ items }) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return <p className="text-ink-muted">No evidence attached.</p>;
  return (
    <ul className="space-y-1">
      {list.map((e, i) => (
        <li key={i} className="break-words">
          {e?.label && <span className="font-medium text-white">{String(e.label)}: </span>}
          {e?.value != null && <span>{String(e.value)} </span>}
          {typeof e?.url === "string" && e.url.startsWith("https://") && (
            <a href={e.url} target="_blank" rel="noopener noreferrer" className="text-accent">Open source</a>
          )}
        </li>
      ))}
    </ul>
  );
}

export default function ApprovalQueue({ approvals, agents, busy, onDecide }) {
  if (!approvals.length) return null;
  const nameOf = (id) => agents.find((a) => a.id === id)?.name ?? id;
  return (
    <Card noPadding>
      <CardHeader title="Awaiting approval" subtitle="Recorded only. Nothing is sent or run." />
      <ul className="divide-y divide-line px-5 pb-1">
        {approvals.map((a) => (
          <li key={a.id} className="py-3">
            <p className="text-[13px] font-medium text-white break-words">{a.title}</p>
            <p className="text-[11px] text-ink-muted">{nameOf(a.agent_id)} · {formatWhen(a.created_at)}</p>
            <div className="mt-2 grid gap-3 md:grid-cols-2 text-[12px] text-ink-secondary">
              <p className="whitespace-pre-wrap break-words rounded-lg bg-base-800 p-3">{a.proposal}</p>
              <div className="rounded-lg border border-line p-3"><Evidence items={a.evidence} /></div>
            </div>
            <div className="mt-3 flex gap-2">
              <Button className="min-h-[44px]" disabled={busy} onClick={() => onDecide(a.id, "approved")}>Approve</Button>
              <Button variant="secondary" className="min-h-[44px]" disabled={busy} onClick={() => onDecide(a.id, "rejected")}>
                Reject
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
