// One read of Mission Control for the homepage. Business Pulse and Chief of
// Staff both use it, so their numbers cannot disagree. No imports, so
// `node --test` can load it.

/** Every status before a quotation has gone to the client. */
export const UNQUOTED_STATUSES = ["intake_confirmed", "sourcing", "sourced"];

/** null means "could not be read", which must never be shown as zero. */
export function buildPulse({ rfqs, undeliveredPos, unpaidInvoices, completed }) {
  return {
    rfqsUnanswered: rfqs === null ? null : rfqs.length,
    posUndelivered: undeliveredPos,
    pendingPayment: unpaidInvoices === null ? null : unpaidInvoices.reduce((sum, i) => sum + Number(i.amount ?? 0), 0),
    completedThisYear: completed,
  };
}

async function run(query, pick) {
  try {
    const result = await query;
    if (result.error) {
      console.warn("[snapshot] read failed:", result.error.message);
      return null;
    }
    return pick(result);
  } catch (e) {
    console.warn("[snapshot] read failed:", e.message);
    return null;
  }
}

const rows = (r) => r.data ?? [];
const total = (r) => r.count ?? 0;
const HEAD = { count: "exact", head: true };

/** today is yyyy-mm-dd in Asia/Manila. */
export async function readSnapshot(client, { today, countTriage }) {
  const year = Number(today.slice(0, 4));
  const yearStart = (y) => new Date(`${y}-01-01T00:00:00+08:00`).toISOString();
  const [rfqs, undeliveredPos, unpaidInvoices, completed, tasks, triagePending] = await Promise.all([
    run(client.from("rfqs").select("id, rfq_number, title, closing_date, deal_id")
      .in("status", UNQUOTED_STATUSES).limit(1000), rows),
    run(client.from("purchase_orders").select("id", HEAD).neq("status", "delivered"), total),
    // Same definition of unpaid as the Pending Invoices drawer.
    run(client.from("invoices").select("amount").neq("status", "paid").not("status", "is", null), rows),
    run(client.from("rfqs").select("id", HEAD).eq("status", "delivered")
      .gte("created_at", yearStart(year)).lt("created_at", yearStart(year + 1)), total),
    run(client.from("work_items").select("id, title, due_date, due_time")
      .in("status", ["open", "in_progress"]).eq("type", "task").lte("due_date", today).limit(500), rows),
    countTriage().catch(() => null),
  ]);
  return {
    today,
    rfqs,
    tasks,
    triagePending,
    pulse: buildPulse({ rfqs, undeliveredPos, unpaidInvoices, completed }),
  };
}
