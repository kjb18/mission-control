// Calls to the clickup-sync Edge Function. Tasks are always saved locally
// first; a push that fails here is retried by the scheduled job, so these never
// throw and never block.
import { supabase } from "./supabaseClient";

async function invoke(body) {
  try {
    const { data, error } = await supabase.functions.invoke("clickup-sync", { body });
    if (error) {
      console.warn("[clickup] sync call failed:", error.message);
      return null;
    }
    return data;
  } catch (e) {
    console.warn("[clickup] sync call failed:", e.message);
    return null;
  }
}

/** Push these work_items rows now. */
export function pushWorkItems(ids) {
  const wanted = ids.filter(Boolean);
  return wanted.length ? invoke({ action: "push", ids: wanted }) : Promise.resolve(null);
}

/** Push today's MITs with these keys. Returns [{ key, clickup_task_id, clickup_url }]. */
export async function pushMits(logDate, keys) {
  if (!keys.length) return [];
  return (await invoke({ action: "push", mit: { log_date: logDate, keys } }))?.mits ?? [];
}

// ---- Settings card -----------------------------------------------------------

/** Like invoke, but the card wants to show what went wrong. */
async function admin(body) {
  const { data, error } = await supabase.functions.invoke("clickup-sync", { body });
  if (error) {
    const detail = await error.context?.json?.().catch(() => null);
    throw new Error(detail?.error ?? error.message);
  }
  return data;
}

export async function syncNow() {
  await admin({ action: "push" });
  return admin({ action: "pull" });
}
/**
 * One change to one ClickUp task: { done: true }, { status } or { archived }.
 * Resolves to what the task was before; throws if ClickUp refuses.
 */
export const updateClickUpTask = (taskId, change) => admin({ action: "update_task", task_id: taskId, ...change });
export const registerWebhook = () => admin({ action: "register_webhook" });
export const previewBackfill = async () => (await admin({ action: "backfill_preview" })).plan;
export const runBackfill = (ids) => admin({ action: "backfill_run", ids });

const COLUMNS = "clickup_sync_enabled, clickup_target_list_id, clickup_done_status, clickup_last_sync, clickup_webhook_id";

export async function fetchSyncState() {
  const head = { count: "exact", head: true };
  const tasks = (status) => supabase.from("work_items").select("id", head).eq("sync_status", status).eq("type", "task");
  const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const [settings, pending, errors, logs] = await Promise.all([
    supabase.from("app_settings").select(COLUMNS).eq("id", true).maybeSingle(),
    tasks("pending"),
    tasks("error"),
    supabase.from("daily_logs").select("mit_meta").gte("log_date", since),
  ]);
  const failed = [settings, pending, errors, logs].find((r) => r.error);
  if (failed) throw new Error(failed.error.message);
  const mits = (logs.data ?? []).flatMap((l) => Object.values(l.mit_meta ?? {}));
  return {
    settings: settings.data,
    pending: (pending.count ?? 0) + mits.filter((m) => m.clickup_sync === "pending").length,
    errors: (errors.count ?? 0) + mits.filter((m) => m.clickup_sync === "error").length,
  };
}

export async function saveSyncSettings(values) {
  const { error } = await supabase.from("app_settings").update(values).eq("id", true);
  if (error) throw new Error(error.message);
}
