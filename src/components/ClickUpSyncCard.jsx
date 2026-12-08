import { useCallback, useEffect, useState } from "react";
import { Card, CardHeader, Badge, Button } from "./ui";
import {
  fetchSyncState, saveSyncSettings, syncNow, registerWebhook, previewBackfill, runBackfill,
} from "../lib/clickupSync";

const ACTION_LABEL = { link: "Link to existing", create: "Create", skip: "Skip (same title)" };

export default function ClickUpSyncCard() {
  const [state, setState] = useState(null);
  const [form, setForm] = useState({ listId: "", doneStatus: "" });
  const [busy, setBusy] = useState(null);
  const [message, setMessage] = useState(null);
  const [plan, setPlan] = useState(null);

  const load = useCallback(async () => {
    try {
      const next = await fetchSyncState();
      setState(next);
      setForm({
        listId: next.settings?.clickup_target_list_id ?? "",
        doneStatus: next.settings?.clickup_done_status ?? "",
      });
    } catch (e) {
      setMessage({ error: true, text: e.message });
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const run = async (name, work, done) => {
    setBusy(name);
    setMessage(null);
    try {
      const result = await work();
      await load();
      if (done) setMessage({ text: done(result) });
    } catch (e) {
      setMessage({ error: true, text: e.message });
    } finally {
      setBusy(null);
    }
  };

  const save = (e) => {
    e.preventDefault();
    const listId = form.listId.trim();
    const doneStatus = form.doneStatus.trim();
    if (!/^\d+$/.test(listId) || !doneStatus) {
      setMessage({ error: true, text: "Enter a numeric list id and a status name." });
      return;
    }
    const movedList = listId !== state.settings?.clickup_target_list_id;
    run(
      "save",
      () => saveSyncSettings({
        clickup_target_list_id: listId,
        clickup_done_status: doneStatus,
        // The webhook watches one list, so it must be registered again.
        ...(movedList ? { clickup_webhook_id: null } : {}),
      }),
      () => (movedList ? "Saved. Register the webhook again for the new list." : "Saved.")
    );
  };

  const s = state?.settings;
  const registered = Boolean(s?.clickup_webhook_id);
  const counts = plan?.reduce((c, p) => ({ ...c, [p.action]: (c[p.action] ?? 0) + 1 }), {}) ?? {};

  return (
    <Card noPadding>
      <CardHeader
        title={
          <span className="inline-flex items-center gap-2">
            ClickUp sync
            {state?.errors > 0 && (
              <span className="inline-block h-2 w-2 rounded-full bg-amber-500" role="img" aria-label="Sync errors" title="Some tasks failed to sync" />
            )}
          </span>
        }
        action={<Badge variant={s?.clickup_sync_enabled ? "green" : "gray"}>{s?.clickup_sync_enabled ? "On" : "Off"}</Badge>}
      />
      <div className="px-5 py-4 space-y-4">
        <label className="flex items-center gap-2 text-sm text-ink-secondary">
          <input
            type="checkbox"
            checked={Boolean(s?.clickup_sync_enabled)}
            disabled={!s || Boolean(busy)}
            onChange={(e) => run("toggle", () => saveSyncSettings({ clickup_sync_enabled: e.target.checked }))}
          />
          Sync tasks and MITs with ClickUp
        </label>

        <form onSubmit={save} className="flex flex-wrap items-end gap-2">
          <label className="block">
            <span className="block text-xs text-ink-secondary mb-1">Target list id</span>
            <input value={form.listId} onChange={(e) => setForm({ ...form, listId: e.target.value })} className="input w-44" />
          </label>
          <label className="block">
            <span className="block text-xs text-ink-secondary mb-1">Done status name</span>
            <input value={form.doneStatus} onChange={(e) => setForm({ ...form, doneStatus: e.target.value })} className="input w-36" />
          </label>
          <Button type="submit" variant="primary" disabled={!s || Boolean(busy)}>
            Save
          </Button>
        </form>

        <p className="text-xs text-ink-secondary">
          Last sync:{" "}
          {s?.clickup_last_sync
            ? new Date(s.clickup_last_sync).toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short" })
            : "not yet"}
          {" · "}Pending: {state?.pending ?? "–"} · Errors: {state?.errors ?? "–"}
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            disabled={!s?.clickup_sync_enabled || Boolean(busy)}
            onClick={() => run("sync", syncNow, (r) => `Synced. ${r.completed ?? 0} completed in ClickUp.`)}
          >
            {busy === "sync" ? "Syncing…" : "Sync now"}
          </Button>
          <Button variant="secondary" disabled={!s || Boolean(busy)} onClick={() => run("webhook", registerWebhook)}>
            {busy === "webhook" ? "Registering…" : "Register webhook"}
          </Button>
          <span className="text-xs text-ink-secondary">{registered ? "Registered" : "Not registered"}</span>
        </div>

        <div className="border-t border-line pt-3">
          <p className="text-xs text-ink-secondary mb-2">
            One time: send the open tasks that existed before sync. A task with the same title in the list is linked, not copied.
          </p>
          {!plan ? (
            <Button
              variant="secondary"
              disabled={!s?.clickup_sync_enabled || Boolean(busy)}
              onClick={() => run("preview", async () => setPlan(await previewBackfill()))}
            >
              {busy === "preview" ? "Checking…" : "Push existing open tasks"}
            </Button>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-ink-secondary">
                {counts.create ?? 0} to create · {counts.link ?? 0} to link · {counts.skip ?? 0} skipped
              </p>
              <ul className="max-h-56 overflow-y-auto space-y-1">
                {plan.map((p) => (
                  <li key={p.id} className="flex justify-between gap-3 text-xs text-ink-secondary">
                    <span className="truncate">{p.title}</span>
                    <span className="shrink-0">{ACTION_LABEL[p.action]}</span>
                  </li>
                ))}
                {plan.length === 0 && <li className="text-xs text-ink-muted">Nothing left to push.</li>}
              </ul>
              <div className="flex gap-2">
                {plan.length > 0 && (
                  <Button
                    variant="primary"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      run(
                        "backfill",
                        async () => {
                          const result = await runBackfill(plan.map((p) => p.id));
                          setPlan(null);
                          return result;
                        },
                        (r) => `${r.linked} linked, ${r.queued} queued to create, ${r.skipped} skipped.`
                      )
                    }
                  >
                    {busy === "backfill" ? "Pushing…" : "Confirm and push"}
                  </Button>
                )}
                <Button variant="secondary" disabled={Boolean(busy)} onClick={() => setPlan(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>

        {message && <p className={`text-xs ${message.error ? "text-red-600" : "text-emerald-700"}`}>{message.text}</p>}
      </div>
    </Card>
  );
}
