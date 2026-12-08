// The homepage "Chief of Staff" box: greeting, morning brief, what needs you
// and three counts. Home owns the box and its header; styles are in Home.css.
import { Link } from "react-router-dom";
import { BARRACKS_URL } from "../lib/barracks";
import { buildBriefing, morningBrief, needsYou } from "../lib/chiefOfStaff";

// The Chief of Staff's emblem and the gold on navy are the Barracks' own.
const STAR = "M12 3l2.6 5.6 6 .7-4.5 4.1 1.2 6L12 16.6 6.7 19.4l1.2-6L3.4 9.3l6-.7z";

export function ChiefOfStaffEmblem() {
  return (
    <span className="cos-emblem">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d={STAR} /></svg>
    </span>
  );
}

export function OpenBarracks() {
  return (
    <a className="ch-a" href={BARRACKS_URL} target="_blank" rel="noreferrer" draggable={false}>
      Open Barracks
    </a>
  );
}

/**
 * snapshot: from readSnapshot(). data: from readCommandData().
 * mits: [{ label, done }] from the homepage. greeting is blank while the
 * morning ritual, which greets too, covers the page.
 */
export function ChiefOfStaffBody({ greeting, snapshot, data, mits, formatMoney }) {
  const brief = snapshot ? morningBrief(buildBriefing({ ...snapshot, mits }), snapshot.pulse, formatMoney) : "";
  const needs = snapshot && data
    ? needsYou({ today: snapshot.today, rfqs: snapshot.rfqs, tasks: snapshot.tasks, ...data })
    : null;
  return (
    <div className="cos-body">
      <p className="cos-greet">{greeting}</p>
      <p className="cos-brief" title={brief}>{brief}</p>
      <p className="cos-label">Needs you today</p>
      {needs?.rows.length > 0 && (
        <ul className="cos-needs">
          {needs.rows.map((r) => (
            <li key={r.key} className="cos-need">
              <i className={`cos-dot ${r.tone}`} />
              <span className="cos-need-t" title={r.text}>{r.text}</span>
              <Link className="ch-a" to={r.to}>{r.action}</Link>
            </li>
          ))}
        </ul>
      )}
      {needs?.rows.length === 0 && (
        <p className="cos-clear">{needs.complete ? <><b>✓</b> All clear</> : "–"}</p>
      )}
    </div>
  );
}

export function ChiefOfStaffChips({ snapshot, data }) {
  const chips = [
    ["Awaiting approval", data?.approvals, "/agents"],
    ["Pipeline moves today", data?.moves, "/pipeline"],
    ["RFQs to triage", snapshot?.triagePending, "/triage"],
  ];
  return (
    <div className="cos-chips">
      {chips.map(([label, count, to]) => (
        <Link key={to} to={to} className="cos-chip">
          {label} <b className={count > 0 ? "cos-chip-n hot" : "cos-chip-n"}>{count ?? "–"}</b>
        </Link>
      ))}
    </div>
  );
}
