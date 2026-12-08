import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBriefing, morningBrief, needsYou, readCommandData } from "../src/lib/chiefOfStaff.js";

const TODAY = "2026-12-01";
const rfq = (rfq_number, closing_date, extra = {}) => ({ id: rfq_number, rfq_number, title: rfq_number, closing_date, deal_id: null, ...extra });
const task = (title, due_date, due_time = null) => ({ id: title, title, due_date, due_time });
const build = (over = {}) => buildBriefing({ today: TODAY, rfqs: [], tasks: [], mits: [], triagePending: 0, ...over });
const texts = (b) => b.priorities.map((p) => `${p.title} | ${p.detail}`);

test("RFQs closing today or tomorrow come first", () => {
  const b = build({
    rfqs: [rfq("B", "2026-12-02"), rfq("A", "2026-12-01")],
    tasks: [task("Old task", "2026-11-20")],
    mits: [{ label: "Call client", done: false }],
  });
  assert.deepEqual(texts(b), [
    "Quote A | Closes today",
    "Quote B | Closes tomorrow",
    "Call client | Most important task",
  ]);
});

test("then unfinished MITs, overdue tasks, tasks due today and triage", () => {
  const parts = {
    mits: [{ label: "Done one", done: true }, { label: "Open one", done: false }],
    tasks: [task("Today late", TODAY, "17:00:00"), task("Today early", TODAY, "09:00:00"), task("Overdue", "2026-11-28")],
    triagePending: 2,
  };
  assert.deepEqual(texts(build(parts)), [
    "Open one | Most important task",
    "Overdue | 3 days overdue",
    "Today early | Due today 9:00 AM",
  ]);
  assert.deepEqual(texts(build({ triagePending: 1 })), ["Decide on 1 RFQ in Triage | Waiting for your decision"]);
});

test("RFQs closing within three days fill any space left; later ones do not", () => {
  const b = build({ rfqs: [rfq("SOON", "2026-12-04"), rfq("LATER", "2026-12-05")] });
  assert.deepEqual(texts(b), ["Quote SOON | Closes in 3 days"]);
});

test("a MIT that repeats a task is listed once", () => {
  const b = build({ mits: [{ label: "Send TDS ", done: false }], tasks: [task("send tds", "2026-11-30")] });
  assert.equal(b.priorities.length, 1);
});

test("RFQs link to their deal, otherwise to Pipeline", () => {
  const b = build({ rfqs: [rfq("A", TODAY, { deal_id: "d1" }), rfq("B", TODAY)] });
  assert.deepEqual(b.priorities.map((p) => p.to), ["/deals/d1", "/pipeline"]);
});

test("RFQs and tasks are counted, and long-past RFQs are counted but never urged", () => {
  const b = build({
    rfqs: [rfq("past", "2026-10-01"), rfq("soon", "2026-12-03"), rfq("far", "2027-01-01"), rfq("none", null)],
    tasks: [task("a", "2026-11-30"), task("b", TODAY), task("future", "2026-12-09"), task("undated", null)],
    mits: [{ label: "x", done: false }, { label: "y", done: true }, { label: "  ", done: false }],
    triagePending: 3,
  });
  assert.deepEqual(b.rfqs, { open: 4, closingSoon: 1, pastClosing: 1, waiting: 3 });
  assert.deepEqual(b.tasks, { dueToday: 1, overdue: 1, mitsLeft: 1 });
  assert.ok(!b.priorities.some((p) => p.title.includes("past")));
});

test("a source that could not be read is unknown, never zero", () => {
  const b = build({ rfqs: null, tasks: null, triagePending: null });
  assert.equal(b.rfqs, null);
  assert.equal(b.tasks, null);
  assert.equal(b.complete, false);
  assert.equal(build().complete, true);
});

test("a failed triage count does not hide the RFQ counts", () => {
  const b = build({ triagePending: null, rfqs: [rfq("A", TODAY)] });
  assert.equal(b.rfqs.open, 1);
  assert.equal(b.rfqs.waiting, null);
  assert.equal(b.complete, false);
});

// ---- The homepage Chief of Staff box --------------------------------------------
const money = (n) => `P${n}`;
const pulse = { posUndelivered: 2, pendingPayment: 500 };

test("the morning brief is three sentences from the same figures", () => {
  const b = build({
    rfqs: [rfq("A", "2026-12-02"), rfq("B", "2026-11-01")],
    tasks: [task("x", "2026-12-01"), task("y", "2026-11-20")],
    mits: [{ label: "Call", done: false }],
  });
  assert.equal(morningBrief(b, pulse, money),
    "2 RFQs unanswered, 1 closing within 3 days, 1 past closing. 2 POs undelivered and P500 pending payment. 1 task due today, 1 overdue, 1 MIT open.");
});

test("the morning brief never shows an unread figure as zero", () => {
  const b = build({ rfqs: null, tasks: null });
  assert.equal(morningBrief(b, { posUndelivered: null, pendingPayment: null }, money),
    "RFQs: \u2013. POs undelivered: \u2013, pending payment: \u2013. Tasks: \u2013.");
});

const needs = (over = {}) => needsYou({ today: TODAY, approvals: 0, triage: [], rfqs: [], tasks: [], upcoming: [], ...over });
const lines = (n) => n.rows.map((r) => `${r.tone} | ${r.text} | ${r.action} ${r.to}`);

test("needs you today: three rows, most urgent first, coloured by due date", () => {
  const n = needs({
    approvals: 2,
    triage: [{ id: "t1", client_name: "PGPC", rfq_number: "R-9", closing_date: "2026-12-03" }],
    rfqs: [rfq("Q-1", "2026-12-01", { deal_id: "d1" }), rfq("Old", "2026-10-01")],
    tasks: [task("Send DR", "2026-11-29")],
    upcoming: [task("Renew permit", "2026-12-20")],
  });
  assert.deepEqual(lines(n), [
    "red | Send DR \u00b7 2 days overdue | Review /planning",
    "red | Quote Q-1 \u00b7 closes today | Review /deals/d1",
    "amber | RFQ from PGPC (R-9) \u00b7 closes in 2 days | Triage /triage",
  ]);
});

test("decisions without a date rank above work due later", () => {
  const n = needs({
    approvals: 1,
    triage: [{ id: "t1", client_name: null, rfq_number: null, subject: "Bearings", closing_date: null }],
    upcoming: [task("Renew permit", "2026-12-20")],
  });
  assert.deepEqual(lines(n), [
    "blue | 1 proposal awaits your decision | Approve /agents",
    "blue | RFQ: Bearings | Triage /triage",
    "blue | Renew permit \u00b7 due in 19 days | Review /planning",
  ]);
});

test("all clear only when every source was read", () => {
  assert.deepEqual(needs(), { rows: [], complete: true });
  assert.equal(needs({ approvals: null }).complete, false);
  assert.equal(needs({ triage: null }).complete, false);
  assert.equal(needs({ tasks: null }).complete, false);
});

/** Records each filter, so the test can see what was counted. */
function countingClient(results) {
  const calls = [];
  return {
    calls,
    from(table) {
      const call = { table, filters: [] };
      calls.push(call);
      const query = new Proxy({}, {
        get: (_, name) => name === "then"
          ? (ok, bad) => Promise.resolve(results[table]).then(ok, bad)
          : (...args) => (call.filters.push([name, ...args]), query),
      });
      return query;
    },
  };
}

test("command data: counts from Manila midnight, nearest triage items and upcoming tasks", async () => {
  const client = countingClient({
    agent_approvals: { count: 2, error: null }, activity_log: { count: 5, error: null },
    triage_queue: { data: [{ id: "t" }], error: null }, work_items: { data: [], error: null },
  });
  assert.deepEqual(await readCommandData(client, "2026-12-08"), { approvals: 2, moves: 5, triage: [{ id: "t" }], upcoming: [] });
  const by = Object.fromEntries(client.calls.map((c) => [c.table, c.filters.slice(1)]));
  assert.deepEqual(by.agent_approvals, [["eq", "status", "pending"]]);
  assert.deepEqual(by.activity_log, [
    ["in", "entity_type", ["deal", "rfq", "purchase_order", "delivery", "pipeline"]],
    ["in", "action", ["created", "status_change"]],
    ["gte", "created_at", "2026-12-07T16:00:00.000Z"],
  ]);
  assert.deepEqual(by.triage_queue, [["eq", "status", "pending"], ["order", "closing_date", { ascending: true, nullsFirst: false }], ["limit", 3]]);
  assert.deepEqual(by.work_items, [
    ["eq", "type", "task"], ["in", "status", ["open", "in_progress"]], ["gt", "due_date", "2026-12-08"],
    ["order", "due_date", { ascending: true }], ["limit", 3],
  ]);
});

test("a table that cannot be read gives null for that part only", async () => {
  const client = countingClient({
    agent_approvals: { count: null, error: { message: "" } }, activity_log: { count: 0, error: null },
    triage_queue: { data: null, error: { message: "missing" } }, work_items: { data: [], error: null },
  });
  assert.deepEqual(await readCommandData(client, "2026-12-08"), { approvals: null, moves: 0, triage: null, upcoming: [] });
  const broken = { from: () => { throw new Error("offline"); } };
  assert.deepEqual(await readCommandData(broken, "2026-12-08"), { approvals: null, moves: null, triage: null, upcoming: null });
});
