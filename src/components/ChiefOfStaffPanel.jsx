// Homepage "Chief of Staff": what to do first, from Mission Control data.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { supabase } from "../lib/supabaseClient";
import { countPendingTriage } from "../lib/triage";
import { manilaToday } from "../lib/dateUtils";
import { buildBriefing } from "../lib/chiefOfStaff";

// Every status before a quotation has gone to the client.
const UNQUOTED = ["intake_confirmed", "sourcing", "sourced"];

/** null means the read failed, which must not look like "nothing to do". */
async function read(query) {
  const { data, error } = await query;
  if (error) {
    console.warn("[ChiefOfStaff] read failed:", error.message);
    return null;
  }
  return data ?? [];
}

async function load(today) {
  const [rfqs, tasks, triagePending] = await Promise.all([
    read(supabase.from("rfqs").select("id, rfq_number, title, closing_date, deal_id").in("status", UNQUOTED).limit(1000)),
    read(supabase
      .from("work_items")
      .select("id, title, due_date, due_time")
      .in("status", ["open", "in_progress"])
      .eq("type", "task")
      .lte("due_date", today)
      .limit(500)),
    countPendingTriage().catch(() => null),
  ]);
  return { rfqs, tasks, triagePending };
}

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
    r.waiting === null ? "triage unavailable" : `${r.waiting} to triage`,
    `${r.closingSoon} closing in 3 days`,
    r.pastClosing ? `${r.pastClosing} past closing, not quoted` : null,
  ].filter(Boolean).join(" · ");

/** mits: [{ label, done }] from the homepage. refreshKey changes on each sync. */
export default function ChiefOfStaffPanel({ mits, refreshKey }) {
  const [data, setData] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const today = manilaToday();
    load(today).then((next) => !cancelled && setData({ ...next, today }));
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  if (!data) return <div className="cos"><p className="cos-empty">Loading…</p></div>;
  const brief = buildBriefing({ ...data, mits });

  return (
    <div className="cos">
      <p className="cos-h">Do first</p>
      {brief.priorities.length > 0 ? (
        <ol className="cos-list">
          {brief.priorities.map((p, i) => {
            const body = (
              <>
                <span className="cos-n">{i + 1}</span>
                <span className="cos-t" title={p.title}>{p.title}</span>
                <span className={`cos-d${p.urgent ? " hot" : ""}`}>{p.detail}</span>
              </>
            );
            return (
              <li key={p.key}>
                {p.to ? <Link to={p.to} className="cos-item">{body}</Link> : <div className="cos-item">{body}</div>}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="cos-empty">{brief.complete ? "Nothing urgent in Mission Control." : "Nothing to show yet."}</p>
      )}
      {!brief.complete && <p className="cos-warn" role="alert">Some information could not be read, so this may be incomplete.</p>}

      <div className="cos-facts">
        <Fact label="RFQs" to="/pipeline">{brief.rfqs ? rfqText(brief.rfqs) : "Unavailable"}</Fact>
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
