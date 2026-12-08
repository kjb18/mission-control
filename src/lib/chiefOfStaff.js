// What the Chief of Staff panel says. Plain rules over Mission Control data:
// no AI and no email yet. Dates are yyyy-mm-dd in Asia/Manila.

const MAX_PRIORITIES = 3;
const URGENT_DAYS = 1; // today or tomorrow
const SOON_DAYS = 3;

const dayNumber = (iso) => Date.parse(`${iso}T00:00:00Z`) / 86400000;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const same = (text) => text.trim().toLowerCase();

function clock(time) {
  const [h, m] = time.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

const closesText = (days) => (days === 0 ? "Closes today" : days === 1 ? "Closes tomorrow" : `Closes in ${days} days`);

const rfqItem = ({ r, days }) => ({
  key: `rfq-${r.id}`,
  title: `Quote ${r.rfq_number || r.title}`,
  detail: closesText(days),
  to: r.deal_id ? `/deals/${r.deal_id}` : "/pipeline",
  urgent: days <= URGENT_DAYS,
});

/**
 * rfqs: unquoted RFQs. tasks: open tasks. Pass null for anything that could
 * not be read, so the panel says so instead of showing zero.
 */
export function buildBriefing({ today, rfqs, tasks, mits, triagePending }) {
  const now = dayNumber(today);
  const dated = (rfqs ?? [])
    .filter((r) => r.closing_date)
    .map((r) => ({ r, days: dayNumber(r.closing_date) - now }))
    .sort((a, b) => a.days - b.days);
  const closing = (from, to) => dated.filter((d) => d.days >= from && d.days <= to);

  const due = (tasks ?? []).filter((t) => t.due_date && dayNumber(t.due_date) <= now);
  const overdue = due.filter((t) => t.due_date < today).sort((a, b) => a.due_date.localeCompare(b.due_date));
  const dueToday = due
    .filter((t) => t.due_date === today)
    .sort((a, b) => (a.due_time ?? "99").localeCompare(b.due_time ?? "99"));
  const openMits = (mits ?? []).filter((m) => !m.done && m.label?.trim());

  const candidates = [
    ...closing(0, URGENT_DAYS).map(rfqItem),
    ...openMits.map((m) => ({ key: `mit-${m.label}`, title: m.label.trim(), detail: "Most important task", name: m.label })),
    ...overdue.map((t) => ({
      key: `task-${t.id}`, title: t.title, name: t.title, to: "/planning", urgent: true,
      detail: `${plural(now - dayNumber(t.due_date), "day")} overdue`,
    })),
    ...dueToday.map((t) => ({
      key: `task-${t.id}`, title: t.title, name: t.title, to: "/planning",
      detail: t.due_time ? `Due today ${clock(t.due_time)}` : "Due today",
    })),
    ...(triagePending > 0
      ? [{ key: "triage", title: `Decide on ${plural(triagePending, "RFQ")} in Triage`, detail: "Waiting for your decision", to: "/triage" }]
      : []),
    ...closing(URGENT_DAYS + 1, SOON_DAYS).map(rfqItem),
  ];

  const seen = new Set();
  const priorities = candidates
    .filter((c) => {
      if (!c.name) return true;
      const id = same(c.name);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .slice(0, MAX_PRIORITIES);

  return {
    priorities,
    rfqs: rfqs && {
      open: rfqs.length,
      closingSoon: closing(0, SOON_DAYS).length,
      pastClosing: dated.filter((d) => d.days < 0).length,
      waiting: triagePending,
    },
    tasks: tasks && { dueToday: dueToday.length, overdue: overdue.length, mitsLeft: openMits.length },
    complete: rfqs !== null && tasks !== null && triagePending !== null,
  };
}

// ---- The one-row homepage strip ----------------------------------------------

const UNREAD = "Some information could not be read.";
// activity_log rows that are a pipeline move; notes and agent tasks are not.
const PIPELINE_ENTITIES = ["deal", "rfq", "purchase_order", "delivery", "pipeline"];
const MOVE_ACTIONS = ["created", "status_change"];

/** The strip's single line under the greeting; its title attribute shows it whole. */
export function briefLine(brief) {
  if (!brief) return "";
  if (!brief.priorities.length) return brief.complete ? "Nothing urgent in Mission Control." : UNREAD;
  const first = `Do first: ${brief.priorities.map((p) => `${p.title} (${p.detail})`).join(" · ")}`;
  return brief.complete ? first : `${first} · ${UNREAD}`;
}

async function countOf(query) {
  try {
    const { count, error } = await query();
    return error ? null : count ?? null;
  } catch {
    return null;
  }
}

/**
 * The two strip counts the homepage snapshot does not already hold, from the
 * tables the Barracks reads. null means unreadable. today is yyyy-mm-dd, Manila.
 */
export async function readStripCounts(client, today) {
  const head = { count: "exact", head: true };
  const [approvals, moves] = await Promise.all([
    countOf(() => client.from("agent_approvals").select("id", head).eq("status", "pending")),
    countOf(() =>
      client.from("activity_log").select("id", head)
        .in("entity_type", PIPELINE_ENTITIES)
        .in("action", MOVE_ACTIONS)
        .gte("created_at", new Date(`${today}T00:00:00+08:00`).toISOString())
    ),
  ]);
  return { approvals, moves };
}
