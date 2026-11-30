import { useCallback, useEffect, useState } from "react";
import { Badge, Button, SectionLabel } from "../ui";
import StatusLight from "./StatusLight";
import { fetchInstructionHistory, fetchMessages, saveInstructions, sendMessage } from "../../lib/agents";
import { TONES, formatWhen } from "../../lib/agentStatus";

const RUN_TONE = { success: "green", running: "blue", warning: "amber", failed: "red", missed: "red", paused: "gray" };
const MESSAGE_BADGE = { pending: "amber", read: "blue", answered: "green" };
// 16px stops iPhone Safari zooming in when the field gets focus.
const FIELD = "w-full rounded-lg border border-line bg-base-800 p-3 text-[16px] sm:text-[13px] text-white";

function switchHelp(agent) {
  if (agent.runner !== "claude_routine") return "While off, Mission Control accepts only a paused entry for new runs.";
  return "This does not turn off the schedule in Claude. The routine still starts, checks this switch first, logs Paused by owner and stops. This relies on the routine following its instructions. While off, Mission Control accepts only a paused entry for new runs.";
}

function RunList({ runs }) {
  if (!runs.length) return <p className="text-[12px] text-ink-muted">No runs recorded yet.</p>;
  return (
    <ul className="divide-y divide-line">
      {runs.map((r) => (
        <li key={r.id} className="py-2 text-[12px]">
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className={`w-2 h-2 rounded-full ${TONES[RUN_TONE[r.status]]}`} />
            <span className="font-medium text-white capitalize">{r.status}</span>
            {r.late && <Badge variant="amber">Late</Badge>}
            <span className="ml-auto text-ink-muted">{formatWhen(r.started_at)}</span>
          </div>
          {r.summary && <p className="mt-1 text-ink-secondary break-words">{r.summary}</p>}
          {r.error && <p className="mt-1 text-red-700 break-words">{r.error}</p>}
          <p className="mt-1 text-ink-muted">
            {r.items_processed ?? "–"} processed, {r.items_flagged ?? "–"} flagged, cost{" "}
            {r.cost_usd == null ? "not reported" : `$${Number(r.cost_usd).toFixed(2)}`}
            {r.output_url?.startsWith("https://") && (
              <>
                {" · "}
                <a href={r.output_url} target="_blank" rel="noopener noreferrer" className="text-accent">Output</a>
              </>
            )}
          </p>
        </li>
      ))}
    </ul>
  );
}

export default function AgentDrawer({ agent, version, onClose, onDone, onError }) {
  const [draft, setDraft] = useState(null); // null: showing the saved text
  const [message, setMessage] = useState("");
  const [messages, setMessages] = useState([]);
  const [history, setHistory] = useState([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [m, h] = await Promise.all([fetchMessages(agent.id), fetchInstructionHistory(agent.id)]);
      setMessages(m);
      setHistory(h);
    } catch (e) {
      onError(`Couldn't load details: ${e.message}`);
    }
  }, [agent.id, onError]);

  useEffect(() => {
    load();
  }, [load, version]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function act(work, doneText, after) {
    setBusy(true);
    try {
      await work();
      after();
      onDone(doneText);
      await load();
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const text = draft ?? agent.standing_instructions;
  const dirty = draft !== null && draft !== agent.standing_instructions;

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/40" onClick={onClose} aria-hidden="true" />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`${agent.name} details`}
        className="fixed inset-y-0 right-0 z-[55] w-full sm:w-[480px] bg-base-900 border-l border-line overflow-y-auto overscroll-contain"
        style={{ paddingBottom: "calc(24px + env(safe-area-inset-bottom, 0px))" }}
      >
        <header
          className="sticky top-0 bg-base-900 border-b border-line px-4 pb-3 flex items-center gap-2"
          style={{ paddingTop: "calc(12px + env(safe-area-inset-top, 0px))" }}
        >
          <StatusLight tone={agent.status.tone} />
          <div className="min-w-0">
            <h2 className="text-[15px] font-medium text-white truncate">{agent.name}</h2>
            <p className="text-[11px] text-ink-secondary">{agent.status.label}</p>
          </div>
          <Button variant="secondary" className="ml-auto min-h-[44px]" onClick={onClose}>Close</Button>
        </header>

        <div className="px-4 py-4 space-y-6">
          <section>
            <SectionLabel>About the switch</SectionLabel>
            <p className="mt-2 text-[12px] text-ink-secondary">{switchHelp(agent)}</p>
            <p className="mt-1 text-[12px] text-ink-muted">
              {agent.schedule_text || "No schedule"}
              {agent.model ? ` · ${agent.model}` : ""}
            </p>
          </section>

          <section>
            <SectionLabel>Last 20 runs</SectionLabel>
            <div className="mt-2"><RunList runs={agent.runs} /></div>
          </section>

          <section>
            <SectionLabel>Standing instructions</SectionLabel>
            <textarea
              className={`mt-2 min-h-[120px] ${FIELD}`}
              aria-label="Standing instructions"
              placeholder="Rules this agent should follow on every run."
              maxLength={4000}
              value={text}
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className="mt-2 flex gap-2">
              <Button
                className="min-h-[44px]"
                disabled={busy || !dirty}
                onClick={() => act(() => saveInstructions(agent.id, draft), "Instructions saved", () => setDraft(null))}
              >
                Save
              </Button>
              {dirty && (
                <Button variant="secondary" className="min-h-[44px]" onClick={() => setDraft(null)}>Discard changes</Button>
              )}
            </div>
            {history.length > 0 && (
              <details className="mt-3">
                <summary className="cursor-pointer text-[12px] text-accent py-2">Version history ({history.length})</summary>
                <ul className="divide-y divide-line">
                  {history.map((h) => (
                    <li key={h.id} className="py-2">
                      <div className="flex items-center gap-2 text-[11px] text-ink-muted">
                        <span>Version {h.version}</span>
                        <span>{formatWhen(h.created_at)}</span>
                        <button type="button" className="ml-auto text-accent py-2 px-1" onClick={() => setDraft(h.body)}>
                          Use this text
                        </button>
                      </div>
                      <p className="text-[12px] text-ink-secondary whitespace-pre-wrap break-words">{h.body || "(empty)"}</p>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>

          <section>
            <SectionLabel>Messages</SectionLabel>
            <textarea
              className={`mt-2 min-h-[72px] ${FIELD}`}
              aria-label="Message the agent"
              placeholder="The agent reads this on its next run."
              maxLength={4000}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
            <Button
              className="mt-2 min-h-[44px]"
              disabled={busy || !message.trim()}
              onClick={() => act(() => sendMessage(agent.id, message.trim()), "Message queued", () => setMessage(""))}
            >
              Send
            </Button>
            <ul className="mt-3 space-y-3">
              {messages.map((m) => (
                <li key={m.id} className="rounded-lg border border-line p-3 text-[12px]">
                  <div className="flex items-center gap-2">
                    <Badge variant={MESSAGE_BADGE[m.status]}>{m.status}</Badge>
                    <span className="ml-auto text-ink-muted">{formatWhen(m.created_at)}</span>
                  </div>
                  <p className="mt-2 text-white whitespace-pre-wrap break-words">{m.body}</p>
                  {m.response && (
                    <p className="mt-2 border-l-2 border-line-strong pl-2 text-ink-secondary whitespace-pre-wrap break-words">
                      {m.response}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </div>
      </aside>
    </>
  );
}
