import { test } from "node:test";
import assert from "node:assert/strict";
import { secretMatches, deliverAlert } from "../supabase/functions/dispatch-alerts/deliver.ts";

const NOW = new Date("2026-12-01T09:35:00+08:00");
const ENV = { NTFY_TOPIC: "topic-123", NTFY_TOKEN: "tk_abc", CLICKUP_API_KEY: "pk_x", APP_URL: "https://mc.example/" };
const MAP = { critical: ["ntfy", "clickup"], important: [], info: [], clickup: { list_id: "901", assignee_id: "42" } };
const ALERT = {
  id: "a1", tier: "critical", title: "RFQ Triage: run missed",
  body_short: "01 Dec, 08:45 AM Manila. Open Mission Control.",
  link: "/agents?agent=rfq-triage", channels_sent: {}, created_at: "2026-12-01T09:34:00+08:00",
};

function recorder(responses = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const host = new URL(url).host;
    return responses[host] ? responses[host]() : Response.json({ id: "task-9" });
  };
  return { calls, fetchImpl };
}
const deliver = (alert, r, { map = MAP, env = ENV } = {}) => deliverAlert(alert, map, env, r.fetchImpl, NOW);

test("the dispatch secret must match exactly and must be set", () => {
  assert.equal(secretMatches("s3cret", "s3cret"), true);
  for (const [given, expected] of [["s3cre", "s3cret"], ["s3cretx", "s3cret"], ["", ""], [null, undefined], ["x", ""]]) {
    assert.equal(secretMatches(given, expected), false, `${given} / ${expected}`);
  }
});

test("a critical alert goes to ntfy and ClickUp with only the alert text and a link", async () => {
  const r = recorder();
  const out = await deliver(ALERT, r);
  assert.equal(out.delivered, true);
  assert.equal(out.last_error, null);

  const [push, task] = r.calls;
  assert.equal(push.url, "https://ntfy.sh/");
  assert.equal(push.init.headers.Authorization, "Bearer tk_abc");
  assert.deepEqual(push.body, {
    topic: "topic-123", title: ALERT.title, message: ALERT.body_short,
    click: "https://mc.example/agents?agent=rfq-triage", priority: 5, tags: ["rotating_light"],
  });
  assert.equal(task.url, "https://api.clickup.com/api/v2/list/901/task");
  assert.equal(task.init.headers.Authorization, "pk_x");
  assert.deepEqual(task.body, {
    name: ALERT.title,
    description: `${ALERT.body_short}\nhttps://mc.example/agents?agent=rfq-triage`,
    assignees: [42], notify_all: true, priority: 1,
  });
  assert.equal(out.channels_sent.clickup, "task task-9");
  assert.equal(out.channels_sent.ntfy, NOW.toISOString());
});

test("ntfy works without a token", async () => {
  const r = recorder();
  await deliver(ALERT, r, { env: { ...ENV, NTFY_TOKEN: undefined } });
  assert.equal(r.calls[0].init.headers.Authorization, undefined);
});

test("one failing channel keeps the alert open, and a retry sends only that channel", async () => {
  const first = recorder({ "api.clickup.com": () => new Response("no", { status: 500 }) });
  const out = await deliver(ALERT, first);
  assert.equal(out.delivered, false);
  assert.equal(out.last_error, "clickup: HTTP 500");
  assert.ok(out.channels_sent.ntfy);
  assert.equal(out.channels_sent.clickup, undefined);

  const retry = recorder();
  const again = await deliver({ ...ALERT, channels_sent: out.channels_sent }, retry);
  assert.deepEqual(retry.calls.map((c) => new URL(c.url).host), ["api.clickup.com"]);
  assert.equal(again.delivered, true);
});

test("ClickUp is skipped, not retried, until a list is chosen", async () => {
  const r = recorder();
  const out = await deliver(ALERT, r, { map: { ...MAP, clickup: { list_id: null, assignee_id: null } } });
  assert.equal(out.delivered, true);
  assert.equal(out.channels_sent.clickup, "skipped: no list chosen");
  assert.equal(r.calls.length, 1);
});

test("a missing ntfy topic or key is an error, never a silent success", async () => {
  const out = await deliver(ALERT, recorder(), { env: { APP_URL: ENV.APP_URL } });
  assert.equal(out.delivered, false);
  assert.equal(out.last_error, "ntfy: NTFY_TOPIC is not set; clickup: CLICKUP_API_KEY is not set");
});

test("without the app address nothing is sent, so no push carries a broken link", async () => {
  const r = recorder();
  const out = await deliver(ALERT, r, { env: { ...ENV, APP_URL: undefined } });
  assert.equal(out.delivered, false);
  assert.equal(out.last_error, "ntfy: APP_URL is not set; clickup: APP_URL is not set");
  assert.equal(r.calls.length, 0);
});

test("network errors are recorded without addresses that could reveal the topic", async () => {
  const r = { fetchImpl: async () => { throw new TypeError("failed to fetch https://ntfy.sh/topic-123"); } };
  const out = await deliver(ALERT, r);
  assert.equal(out.delivered, false);
  assert.doesNotMatch(out.last_error, /topic-123|https/);
});

test("tiers with no channels are closed without sending", async () => {
  const r = recorder();
  const out = await deliver({ ...ALERT, tier: "info" }, r);
  assert.equal(out.delivered, true);
  assert.equal(r.calls.length, 0);
});

test("alerts older than a day are closed without sending", async () => {
  const r = recorder();
  const out = await deliver({ ...ALERT, created_at: "2026-11-29T09:00:00+08:00" }, r);
  assert.equal(out.delivered, true);
  assert.equal(out.channels_sent.skipped, "older than 24 hours");
  assert.equal(r.calls.length, 0);
});
