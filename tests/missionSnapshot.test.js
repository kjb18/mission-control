import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPulse, UNQUOTED_STATUSES, readSnapshot } from "../src/lib/missionSnapshot.js";
import { buildBriefing } from "../src/lib/chiefOfStaff.js";

const rfqs = [
  { id: "1", rfq_number: "A", closing_date: "2026-12-01" },
  { id: "2", rfq_number: "B", closing_date: null },
];

test("unquoted means every status before a quotation is sent, including sourcing", () => {
  assert.deepEqual(UNQUOTED_STATUSES, ["intake_confirmed", "sourcing", "sourced"]);
});

test("Business Pulse and Chief of Staff count the same RFQs", () => {
  const pulse = buildPulse({ rfqs, undeliveredPos: 3, unpaidInvoices: [], completed: 0 });
  const brief = buildBriefing({ today: "2026-12-01", rfqs, tasks: [], mits: [], triagePending: 0 });
  assert.equal(pulse.rfqsUnanswered, brief.rfqs.open);
});

test("pending payment adds up unpaid invoices, treating blank amounts as zero", () => {
  const pulse = buildPulse({
    rfqs: [], undeliveredPos: 0, completed: 4,
    unpaidInvoices: [{ amount: "1000.50" }, { amount: 200 }, { amount: null }],
  });
  assert.deepEqual(pulse, { rfqsUnanswered: 0, posUndelivered: 0, pendingPayment: 1200.5, completedThisYear: 4 });
});

test("anything that could not be read is unknown, never zero", () => {
  assert.deepEqual(buildPulse({ rfqs: null, undeliveredPos: null, unpaidInvoices: null, completed: null }),
    { rfqsUnanswered: null, posUndelivered: null, pendingPayment: null, completedThisYear: null });
});

/** A stand-in query builder: records filters, answers by table. */
function fakeClient(answers) {
  const calls = [];
  return {
    calls,
    from(table) {
      const call = { table, filters: [] };
      calls.push(call);
      const builder = new Proxy({}, {
        get(_, name) {
          if (name === "then") return (res, rej) => Promise.resolve(answers(call)).then(res, rej);
          return (...args) => {
            call.filters.push([name, ...args]);
            return builder;
          };
        },
      });
      return builder;
    },
  };
}

test("one read feeds both panels, with the pay drawer's definition of unpaid", async () => {
  const client = fakeClient(({ table, filters }) => {
    if (table === "rfqs" && filters.some((f) => f[1] === "status" && f[2] === "delivered")) return { count: 7, error: null };
    if (table === "rfqs") return { data: rfqs, error: null };
    if (table === "purchase_orders") return { count: 3, error: null };
    if (table === "invoices") return { data: [{ amount: 50 }], error: null };
    return { data: [], error: null };
  });
  const snap = await readSnapshot(client, { today: "2026-12-01", countTriage: async () => 2 });
  assert.deepEqual(snap.pulse, { rfqsUnanswered: 2, posUndelivered: 3, pendingPayment: 50, completedThisYear: 7 });
  assert.equal(snap.rfqs, rfqs);
  assert.equal(snap.triagePending, 2);
  assert.equal(snap.today, "2026-12-01");
  const invoice = client.calls.find((c) => c.table === "invoices").filters;
  assert.ok(invoice.some((f) => f[0] === "neq" && f[2] === "paid"));
  assert.ok(invoice.some((f) => f[0] === "not" && f[1] === "status"));
});

test("a failed read leaves that figure unknown and keeps the rest", async () => {
  const client = fakeClient(({ table }) =>
    table === "invoices" ? { data: null, error: { message: "boom" } } : { data: [], count: 0, error: null });
  const snap = await readSnapshot(client, { today: "2026-12-01", countTriage: async () => { throw new Error("x"); } });
  assert.equal(snap.pulse.pendingPayment, null);
  assert.equal(snap.pulse.posUndelivered, 0);
  assert.equal(snap.triagePending, null);
});
