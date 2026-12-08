// Homepage "Chief of Staff": one row with the greeting, what to do first, four
// counts and the way into the Barracks. Styles are in pages/Home.css.
import { Link } from "react-router-dom";
import { BARRACKS_URL } from "../lib/barracks";
import { briefLine, buildBriefing } from "../lib/chiefOfStaff";

// The Chief of Staff's emblem and the gold on navy are the Barracks' own.
const STAR = "M12 3l2.6 5.6 6 .7-4.5 4.1 1.2 6L12 16.6 6.7 19.4l1.2-6L3.4 9.3l6-.7z";

function Chip({ label, count, to, onClick }) {
  const body = (
    <>
      {label} <b className={count > 0 ? "cos-chip-n hot" : "cos-chip-n"}>{count ?? "–"}</b>
    </>
  );
  return to ? (
    <Link to={to} className="cos-chip">{body}</Link>
  ) : (
    <button type="button" className="cos-chip" onClick={onClick}>{body}</button>
  );
}

/**
 * snapshot: from readSnapshot(). counts: from readStripCounts().
 * mits: [{ label, done }] from the homepage.
 */
export default function ChiefOfStaffPanel({ greeting, snapshot, counts, mits, onShowHitlist }) {
  const brief = briefLine(snapshot && buildBriefing({ ...snapshot, mits }));
  return (
    <section className="cos-strip" aria-label="Chief of Staff">
      <span className="cos-emblem">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d={STAR} /></svg>
      </span>
      <div className="cos-text">
        <p className="cos-greet">{greeting}</p>
        <p className="cos-brief" title={brief}>{brief}</p>
      </div>
      <span className="cos-space" />
      <div className="cos-chips">
        <Chip label="Awaiting approval" count={counts?.approvals} to="/agents" />
        <Chip label="Pipeline moves today" count={counts?.moves} to="/pipeline" />
        <Chip label="RFQs to triage" count={snapshot?.triagePending} to="/triage" />
        <Chip label="Needs you today" count={snapshot?.tasks?.length} onClick={onShowHitlist} />
      </div>
      <a className="cos-open" href={BARRACKS_URL} target="_blank" rel="noreferrer" aria-label="Open Barracks" title="Open Barracks">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5" /></svg>
        <span>Open Barracks</span>
      </a>
    </section>
  );
}
