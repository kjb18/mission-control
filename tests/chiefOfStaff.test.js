import { test } from "node:test";
import assert from "node:assert/strict";
import { briefLine, buildBriefing, readStripCounts } from "../src/lib/chiefOfStaff.js";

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

// ---- The one-row homepage strip ------------------------------------------------
test("the brief line lists what to do first, in order", () => {
  const brief = {
    complete: true,
    priorities: [{ title: "Quote RFQ-1", detail: "Closes today" }, { title: "Call PGPC", detail: "Most important task" }],
  };
  assert.equal(briefLine(brief), "Do first: Quote RFQ-1 (Closes today) · Call PGPC (Most important task)");
});

test("an incomplete read is never presented as all clear", () => {
  assert.equal(briefLine({ complete: true, priorities: [] }), "Nothing urgent in Mission Control.");
  assert.equal(briefLine({ complete: false, priorities: [] }), "Some information could not be read.");
  assert.match(briefLine({ complete: false, priorities: [{ title: "A", detail: "B" }] }), /^Do first: A \(B\) · Some information could not be read\.$/);
  assert.equal(briefLine(null), "");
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

test("strip counts: pending approvals and today's pipeline moves from Manila midnight", async () => {
  const client = countingClient({ agent_approvals: { count: 2, error: null }, activity_log: { count: 5, error: null } });
  assert.deepEqual(await readStripCounts(client, "2026-12-08"), { approvals: 2, moves: 5 });
  const [approvals, moves] = client.calls;
  assert.deepEqual(approvals.filters, [["select", "id", { count: "exact", head: true }], ["eq", "status", "pending"]]);
  assert.deepEqual(moves.filters.slice(1), [
    ["in", "entity_type", ["deal", "rfq", "purchase_order", "delivery", "pipeline"]],
    ["in", "action", ["created", "status_change"]],
    ["gte", "created_at", "2026-12-07T16:00:00.000Z"],
  ]);
});

test("a table that cannot be read gives null for that count only", async () => {
  const client = countingClient({ agent_approvals: { count: null, error: { message: "" } }, activity_log: { count: 0, error: null } });
  assert.deepEqual(await readStripCounts(client, "2026-12-08"), { approvals: null, moves: 0 });
  const broken = { from: () => { throw new Error("offline"); } };
  assert.deepEqual(await readStripCounts(broken, "2026-12-08"), { approvals: null, moves: null });
});
