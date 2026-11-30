import { test } from "node:test";
import assert from "node:assert/strict";
import {
  latestRun, agentStatus, healthSummary, nextRun, monthCost, monthStartIso, formatWhen, lastResult,
} from "../src/lib/agentStatus.js";

// 2026-12-01 is a Tuesday.
const NOW = new Date("2026-12-01T09:00:00+08:00");
const AGENT = { id: "a", enabled: true, schedule_days: [1, 2, 3, 4, 5], schedule_times: ["08:45:00", "12:45:00", "16:45:00"] };
const run = (status, startedAt, extra = {}) => ({ status, started_at: startedAt, scheduled_for: null, ...extra });
const key = (runs, pending = 0, agent = AGENT) => agentStatus(agent, runs, pending).key;

test("a switched-off agent is grey Paused whatever its runs say", () => {
  const s = agentStatus({ ...AGENT, enabled: false }, [run("failed", "2026-12-01T08:45:00+08:00")], 3);
  assert.deepEqual(s, { key: "paused", label: "Paused", tone: "gray" });
});

test("no runs yet is grey, not healthy", () => {
  assert.deepEqual(agentStatus(AGENT, [], 0), { key: "none", label: "No runs yet", tone: "gray" });
});

test("each run status has its own word and colour", () => {
  const at = "2026-12-01T08:47:00+08:00";
  const got = ["success", "running", "warning", "failed", "missed"].map((s) => {
    const r = agentStatus(AGENT, [run(s, at)], 0);
    return [r.label, r.tone];
  });
  assert.deepEqual(got, [["Healthy", "green"], ["Running", "blue"], ["Warning", "amber"], ["Failed", "red"], ["Missed", "red"]]);
});

test("a late success after a missed slot replaces the red light", () => {
  const slot = "2026-12-01T08:45:00+08:00";
  const missed = run("missed", "2026-12-01T09:35:00+08:00", { scheduled_for: slot });
  const late = run("warning", "2026-12-01T09:50:00+08:00", { scheduled_for: slot });
  assert.equal(key([missed, late]), "warning");
  assert.equal(key([late, missed]), "warning");
});

test("a missed row recorded late does not hide a newer successful run", () => {
  const oldMissed = run("missed", "2026-12-01T09:35:00+08:00", { scheduled_for: "2026-11-30T16:45:00+08:00" });
  const newer = run("success", "2026-12-01T08:47:00+08:00", { scheduled_for: "2026-12-01T08:45:00+08:00" });
  assert.equal(latestRun([oldMissed, newer]), newer);
});

test("paused entries from before the switch came back on are ignored", () => {
  assert.equal(key([run("success", "2026-11-30T16:47:00+08:00"), run("paused", "2026-12-01T08:47:00+08:00")]), "healthy");
  assert.equal(key([run("paused", "2026-12-01T08:47:00+08:00")]), "none");
});

test("awaiting approval replaces healthy but never hides a problem", () => {
  const at = "2026-12-01T08:47:00+08:00";
  assert.equal(key([run("success", at)], 1), "approval");
  assert.equal(key([], 1), "approval");
  assert.equal(key([run("failed", at)], 1), "failed");
  assert.equal(key([run("warning", at)], 1), "warning");
});

test("health counts only agents that are switched on", () => {
  assert.deepEqual(
    healthSummary([{ key: "healthy" }, { key: "approval" }, { key: "running" }, { key: "none" }, { key: "failed" }, { key: "paused" }]),
    { healthy: 3, total: 5 });
});

test("the next run is the next Manila slot on a scheduled weekday", () => {
  assert.equal(nextRun(AGENT, NOW).toISOString(), "2026-12-01T04:45:00.000Z");
  // Friday evening rolls over to Monday morning.
  assert.equal(nextRun(AGENT, new Date("2026-12-04T17:00:00+08:00")).toISOString(), "2026-12-07T00:45:00.000Z");
  assert.equal(nextRun({ ...AGENT, schedule_times: [] }, NOW), null);
  assert.equal(nextRun({ ...AGENT, schedule_days: [] }, NOW), null);
});

test("the month starts at Manila midnight", () => {
  // 1 Dec 07:00 in Manila is still 30 Nov in UTC.
  assert.equal(monthStartIso(new Date("2026-12-01T07:00:00+08:00")), "2026-12-01T00:00:00+08:00");
  assert.equal(monthStartIso(new Date("2026-11-30T23:59:00+08:00")), "2026-11-01T00:00:00+08:00");
});

test("cost is unknown, never zero, when no run reported it", () => {
  assert.deepEqual(monthCost([{ status: "success", cost_usd: null }]), { total: null, unreported: 1 });
  assert.deepEqual(monthCost([]), { total: null, unreported: 0 });
  assert.deepEqual(
    monthCost([{ status: "success", cost_usd: "0.2500" }, { status: "success", cost_usd: 0.5 },
      { status: "warning", cost_usd: null }, { status: "missed", cost_usd: null }, { status: "paused", cost_usd: null }]),
    { total: 0.75, unreported: 1 });
});

test("times are shown in Manila", () => {
  assert.equal(formatWhen("2026-12-01T00:47:00Z", NOW), "Today 8:47 AM");
  assert.equal(formatWhen("2026-11-30T16:45:00+08:00", NOW), "Yesterday 4:45 PM");
  assert.equal(formatWhen("2026-12-02T08:45:00+08:00", NOW), "Tomorrow 8:45 AM");
  assert.equal(formatWhen("2026-12-07T08:45:00+08:00", NOW), "Mon 7 Dec, 8:45 AM");
  assert.equal(formatWhen(null, NOW), "Never");
});

test("the last result is one line, preferring the error", () => {
  assert.equal(lastResult(null), "No result yet");
  assert.equal(lastResult({ status: "success", summary: "2 new\nRFQs" }), "2 new RFQs");
  assert.equal(lastResult({ status: "failed", summary: "partial", error: "Gmail unreachable" }), "Gmail unreachable");
  assert.equal(lastResult({ status: "success" }), "No summary reported");
});
