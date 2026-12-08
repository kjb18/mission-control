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

// ---- The homepage Chief of Staff box ------------------------------------------

const MAX_ROWS = 3;
const NONE = "\u2013";
// Decisions with no date, or a far one, sit after anything due within 2 days
// and before ordinary work due later.
const DECISION_RANK = SOON_DAYS - 0.5;
// activity_log rows that are a pipeline move; notes and agent tasks are not.
const PIPELINE_ENTITIES = ["deal", "rfq", "purchase_order", "delivery", "pipeline"];
const MOVE_ACTIONS = ["created", "status_change"];

/** Up to three plain sentences. brief: from buildBriefing(); pulse: the snapshot's. */
export function morningBrief(brief, pulse, formatMoney) {
  const { rfqs, tasks } = brief;
  const value = (v, format = String) => (v === null ? NONE : format(v));
  const quoting = rfqs
    ? [`${plural(rfqs.open, "RFQ")} unanswered`, `${rfqs.closingSoon} closing within ${SOON_DAYS} days`, rfqs.pastClosing ? `${rfqs.pastClosing} past closing` : null]
        .filter(Boolean).join(", ")
    : `RFQs: ${NONE}`;
  const orders = pulse.posUndelivered !== null && pulse.pendingPayment !== null
    ? `${plural(pulse.posUndelivered, "PO")} undelivered and ${formatMoney(pulse.pendingPayment)} pending payment`
    : `POs undelivered: ${value(pulse.posUndelivered)}, pending payment: ${value(pulse.pendingPayment, formatMoney)}`;
  const doing = tasks
    ? `${plural(tasks.dueToday, "task")} due today, ${tasks.overdue} overdue, ${plural(tasks.mitsLeft, "MIT")} open`
    : `Tasks: ${NONE}`;
  return `${quoting}. ${orders}. ${doing}.`;
}

const dueWords = (days, verb) =>
  days < 0 ? `${plural(-days, "day")} overdue` : days === 0 ? `${verb} today` : days === 1 ? `${verb} tomorrow` : `${verb} in ${days} days`;
const tone = (days) => (days === null || days > SOON_DAYS - 1 ? "blue" : days > 0 ? "amber" : "red");

/**
 * The "Needs you today" rows. approvals: a count. triage, rfqs (unquoted),
 * tasks (due by today) and upcoming (due later): rows. null means unread.
 */
export function needsYou({ today, approvals, triage, rfqs, tasks, upcoming }) {
  const days = (date) => (date ? dayNumber(date) - dayNumber(today) : null);
  const row = (key, text, due, action, to, rank = due) => ({ key, text, tone: tone(due), action, to, rank });
  const decision = (due) => Math.min(due ?? DECISION_RANK, DECISION_RANK);

  const all = [
    ...(approvals > 0
      ? [row("approvals", `${plural(approvals, "proposal")} ${approvals === 1 ? "awaits" : "await"} your decision`, null, "Approve", "/agents", DECISION_RANK)]
      : []),
    ...(triage ?? []).map((t) => {
      const due = days(t.closing_date);
      const name = t.client_name ? `RFQ from ${t.client_name}${t.rfq_number ? ` (${t.rfq_number})` : ""}` : `RFQ: ${t.rfq_number || t.subject || "untitled"}`;
      return row(`triage-${t.id}`, due === null ? name : `${name} \u00b7 ${dueWords(due, "closes")}`, due, "Triage", "/triage", decision(due));
    }),
    // An RFQ already past closing is not listed; the brief counts it.
    ...(rfqs ?? []).filter((r) => days(r.closing_date) >= 0 && r.closing_date).map((r) => {
      const due = days(r.closing_date);
      return row(`rfq-${r.id}`, `Quote ${r.rfq_number || r.title} \u00b7 ${dueWords(due, "closes")}`, due, "Review", r.deal_id ? `/deals/${r.deal_id}` : "/pipeline");
    }),
    ...[...(tasks ?? []), ...(upcoming ?? [])].filter((t) => t.due_date).map((t) => {
      const due = days(t.due_date);
      return row(`task-${t.id}`, `${t.title} \u00b7 ${dueWords(due, "due")}`, due, "Review", "/planning");
    }),
  ];

  return {
    rows: all.sort((a, b) => a.rank - b.rank).slice(0, MAX_ROWS),
    complete: [approvals, triage, rfqs, tasks, upcoming].every((s) => s !== null),
  };
}

async function read(query, pick) {
  try {
    const result = await query();
    return result.error ? null : pick(result) ?? null;
  } catch {
    return null;
  }
}

/**
 * What the box needs beyond the homepage snapshot, from the tables the Barracks
 * reads. null means unreadable. today is yyyy-mm-dd, Manila.
 */
export async function readCommandData(client, today) {
  const head = { count: "exact", head: true };
  const total = (r) => r.count;
  const rows = (r) => r.data;
  const [approvals, moves, triage, upcoming] = await Promise.all([
    read(() => client.from("agent_approvals").select("id", head).eq("status", "pending"), total),
    read(() =>
      client.from("activity_log").select("id", head)
        .in("entity_type", PIPELINE_ENTITIES)
        .in("action", MOVE_ACTIONS)
        .gte("created_at", new Date(`${today}T00:00:00+08:00`).toISOString()), total),
    read(() =>
      client.from("triage_queue").select("id, client_name, rfq_number, subject, closing_date")
        .eq("status", "pending")
        .order("closing_date", { ascending: true, nullsFirst: false })
        .limit(MAX_ROWS), rows),
    read(() =>
      client.from("work_items").select("id, title, due_date")
        .eq("type", "task")
        .in("status", ["open", "in_progress"])
        .gt("due_date", today)
        .order("due_date", { ascending: true })
        .limit(MAX_ROWS), rows),
  ]);
  return { approvals, moves, triage, upcoming };
}
