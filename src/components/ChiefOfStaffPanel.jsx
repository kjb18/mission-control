// Homepage "Chief of Staff": what to do first, from the same snapshot as
// Business Pulse. Items can be dragged onto the weekly plan, or scheduled with
// the button (iPhone). Nothing is added to the calendar without that action.
import { useState } from "react";
import { Link } from "react-router-dom";
import { buildBriefing } from "../lib/chiefOfStaff";
import { createCalendarEvent } from "../lib/calendarEvents";
import { manilaToday } from "../lib/dateUtils";

const DEFAULT_TIME = "15:00";
const EVENT_MINUTES = 30;
const REMINDER_MINUTES = 30;

function Fact({ label, to, children }) {
  return (
    <div className="cos-fact">
      {to ? <Link to={to} className="cos-fact-l">{label}</Link> : <span className="cos-fact-l">{label}</span>}
      <span className="cos-fact-v">{children}</span>
    </div>
  );
}

const rfqText = (r) =>
  [
    `${r.open} unanswered`,
    r.waiting === null ? "triage unavailable" : `${r.waiting} to triage`,
    `${r.closingSoon} closing in 3 days`,
    r.pastClosing ? `${r.pastClosing} past closing` : null,
  ].filter(Boolean).join(" · ");

function moneyText(pulse, formatMoney) {
  const pos = pulse.posUndelivered === null ? "POs unavailable" : `${pulse.posUndelivered} POs undelivered`;
  const pending = pulse.pendingPayment === null ? "payments unavailable" : `${formatMoney(pulse.pendingPayment)} pending`;
  return `${pos} · ${pending}`;
}

function ScheduleForm({ title, onClose }) {
  const [date, setDate] = useState(manilaToday);
  const [time, setTime] = useState(DEFAULT_TIME);
  const [state, setState] = useState({ busy: false, message: null, done: false });

  async function submit(e) {
    e.preventDefault();
    setState({ busy: true, message: null, done: false });
    const result = await createCalendarEvent({
      title, date, time, durationMinutes: EVENT_MINUTES, reminderMinutes: REMINDER_MINUTES,
      description: "Added from Mission Control, Chief of Staff.",
    });
    setState(result.ok
      ? { busy: false, message: "Added to Google Calendar.", done: true }
      : { busy: false, message: `Not added: ${result.error}`, done: false });
  }

  return (
    <form className="cos-form" onSubmit={submit}>
      <input type="date" aria-label="Date" required value={date} onChange={(e) => setDate(e.target.value)} />
      <input type="time" aria-label="Time, Manila" required value={time} onChange={(e) => setTime(e.target.value)} />
      {!state.done && (
        <button type="submit" className="cos-btn primary" disabled={state.busy}>
          {state.busy ? "Adding…" : "Add"}
        </button>
      )}
      <button type="button" className="cos-btn" onClick={onClose}>{state.done ? "Close" : "Cancel"}</button>
      {state.message && <p className={state.done ? "cos-ok" : "cos-warn"} role="status">{state.message}</p>}
    </form>
  );
}

/** snapshot: from readSnapshot(). mits: [{ label, done }] from the homepage. */
export default function ChiefOfStaffPanel({ snapshot, mits, formatMoney }) {
  const [scheduling, setScheduling] = useState(null);

  if (!snapshot) return <div className="cos"><p className="cos-empty">Loading…</p></div>;
  const brief = buildBriefing({ ...snapshot, mits });

  return (
    <div className="cos">
      <p className="cos-h">Do first</p>
      {brief.priorities.length > 0 ? (
        <ol className="cos-list">
          {brief.priorities.map((p, i) => (
            <li
              key={p.key}
              className="cos-li"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData("text/plain", p.title);
                e.dataTransfer.setData("source", "cos");
              }}
            >
              <div className="cos-row">
                <span className="cos-n">{i + 1}</span>
                <div className="cos-main">
                  {p.to ? <Link to={p.to} className="cos-t">{p.title}</Link> : <span className="cos-t">{p.title}</span>}
                  <span className={`cos-d${p.urgent ? " hot" : ""}`}>{p.detail}</span>
                </div>
                <button
                  type="button"
                  className="cos-btn"
                  aria-expanded={scheduling === p.key}
                  aria-label={`Schedule ${p.title}`}
                  onClick={() => setScheduling(scheduling === p.key ? null : p.key)}
                >
                  Schedule
                </button>
              </div>
              {scheduling === p.key && <ScheduleForm title={p.title} onClose={() => setScheduling(null)} />}
            </li>
          ))}
        </ol>
      ) : (
        <p className="cos-empty">{brief.complete ? "Nothing urgent in Mission Control." : "Nothing to show yet."}</p>
      )}
      {brief.priorities.length > 0 && <p className="cos-hint">Drag onto a day, or press Schedule.</p>}
      {!brief.complete && <p className="cos-warn" role="alert">Some information could not be read, so this may be incomplete.</p>}

      <div className="cos-facts">
        <Fact label="RFQs" to="/pipeline">{brief.rfqs ? rfqText(brief.rfqs) : "Unavailable"}</Fact>
        <Fact label="Orders" to="/ledger">{moneyText(snapshot.pulse, formatMoney)}</Fact>
        <Fact label="Tasks" to="/planning">
          {brief.tasks
            ? `${brief.tasks.dueToday} due today · ${brief.tasks.overdue} overdue · ${brief.tasks.mitsLeft} MITs open`
            : "Unavailable"}
        </Fact>
        <Fact label="Emails">Not connected yet</Fact>
      </div>
    </div>
  );
}
