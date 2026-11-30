import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBriefing } from "../src/lib/chiefOfStaff.js";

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
