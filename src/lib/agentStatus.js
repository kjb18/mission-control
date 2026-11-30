// Pure rules behind the Agents page and the homepage panel. All dates and
// times are Asia/Manila, which has no daylight saving.

const DAY_MS = 86400000;
const HEALTHY_KEYS = ["healthy", "running", "approval"];

export const TONES = {
  green: "bg-emerald-500",
  blue: "bg-blue-500",
  amber: "bg-amber-500",
  red: "bg-red-500",
  violet: "bg-violet-600",
  gray: "bg-slate-400",
};

const STATUS = {
  paused: { key: "paused", label: "Paused", tone: "gray" },
  none: { key: "none", label: "No runs yet", tone: "gray" },
  success: { key: "healthy", label: "Healthy", tone: "green" },
  running: { key: "running", label: "Running", tone: "blue" },
  warning: { key: "warning", label: "Warning", tone: "amber" },
  failed: { key: "failed", label: "Failed", tone: "red" },
  missed: { key: "missed", label: "Missed", tone: "red" },
  approval: { key: "approval", label: "Awaiting approval", tone: "violet" },
};

const time = (iso) => new Date(iso).getTime();
// A run belongs to the slot it covers, so a "missed" row written later never
// outranks a newer run.
const orderOf = (r) => time(r.scheduled_for ?? r.started_at);

export function latestRun(runs) {
  let best = null;
  for (const r of runs) {
    const newer = !best || orderOf(r) > orderOf(best) ||
      (orderOf(r) === orderOf(best) && time(r.started_at) > time(best.started_at));
    if (newer) best = r;
  }
  return best;
}

export function agentStatus(agent, runs, pendingApprovals) {
  if (!agent.enabled) return STATUS.paused;
  const latest = latestRun(runs.filter((r) => r.status !== "paused"));
  const status = latest ? STATUS[latest.status] : STATUS.none;
  const calm = status === STATUS.success || status === STATUS.none;
  return pendingApprovals > 0 && calm ? STATUS.approval : status;
}

/** statuses: one agentStatus() result per agent. */
export function healthSummary(statuses) {
  const on = statuses.filter((s) => s.key !== "paused");
  return { healthy: on.filter((s) => HEALTHY_KEYS.includes(s.key)).length, total: on.length };
}

const manilaDay = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(date);
const manilaInstant = (day, hhmm) => new Date(`${day}T${hhmm}:00+08:00`);
/** 1 = Monday to 7 = Sunday, for a yyyy-mm-dd day. */
const isoWeekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay() || 7;

/** The next scheduled slot Mission Control expects, or null. */
export function nextRun(agent, now = new Date()) {
  const times = (agent.schedule_times ?? []).map((t) => t.slice(0, 5)).sort();
  const days = agent.schedule_days ?? [];
  if (!times.length || !days.length) return null;
  for (let offset = 0; offset <= 7; offset++) {
    const day = manilaDay(new Date(now.getTime() + offset * DAY_MS));
    if (!days.includes(isoWeekday(day))) continue;
    for (const t of times) {
      const slot = manilaInstant(day, t);
      if (slot > now) return slot;
    }
  }
  return null;
}

export const monthStartIso = (now = new Date()) => `${manilaDay(now).slice(0, 7)}-01T00:00:00+08:00`;

/** runs: this month's rows. total is null when nothing reported a cost. */
export function monthCost(runs) {
  const reported = runs.filter((r) => r.cost_usd !== null && r.cost_usd !== undefined);
  return {
    total: reported.length ? reported.reduce((sum, r) => sum + Number(r.cost_usd), 0) : null,
    // Missed and paused entries did no work, so they have no cost to report.
    unreported: runs.filter((r) => r.cost_usd == null && !["missed", "paused", "running"].includes(r.status)).length,
  };
}

const manilaParts = (date, options) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Manila", ...options }).format(date);

/** "Today 8:47 AM", "Yesterday 4:45 PM", "Mon 7 Dec, 8:45 AM". */
export function formatWhen(value, now = new Date()) {
  if (!value) return "Never";
  const date = new Date(value);
  const clock = manilaParts(date, { hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ");
  const day = manilaDay(date);
  for (const [offset, word] of [[0, "Today"], [-1, "Yesterday"], [1, "Tomorrow"]]) {
    if (day === manilaDay(new Date(now.getTime() + offset * DAY_MS))) return `${word} ${clock}`;
  }
  const short = (options) => manilaParts(date, options);
  return `${short({ weekday: "short" })} ${short({ day: "numeric" })} ${short({ month: "short" })}, ${clock}`;
}

export function lastResult(run) {
  if (!run) return "No result yet";
  const text = run.error || run.summary;
  return text ? text.replace(/\s+/g, " ").trim() : "No summary reported";
}
