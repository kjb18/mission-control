// Done and Archive for a Hitlist row. No imports, so `node --test` can load it.

const key = (s) => (s ?? "").trim().toLowerCase();

/**
 * Closes a task everywhere it lives: ClickUp, its work_items row, and today's
 * typed tasks. `kind` is "done" or "archived". Resolves to an undo function.
 * If any write fails, the ones already made are reversed and it throws.
 *
 * deps:
 *   findRows({ workItemIds, clickupId }) -> [{ id, status, clickup_task_id }]
 *   clickup(taskId, change) -> { previous_status, previous_archived }
 *   setRow(id, status)
 *   logTasks() -> current daily_logs.tasks
 *   saveLogTasks(next)
 */
export async function closeTask(deps, item, kind) {
  const flag = kind === "done" ? "done" : "archived";
  const typed = deps.logTasks().filter(
    (t) => t.id === item.id || (t.work_item_id ? t.work_item_id === item.workItemId : key(t.text) === key(item.label))
  );
  const workItemIds = [item.workItemId, ...typed.map((t) => t.work_item_id)].filter(Boolean);
  const rows = await deps.findRows({ workItemIds, clickupId: item.clickupId });
  const clickupId = item.clickupId ?? rows.find((r) => r.clickup_task_id)?.clickup_task_id;
  const before = new Map(typed.map((t) => [t.id, Boolean(t[flag])]));
  const setTyped = (value) =>
    deps.saveLogTasks(deps.logTasks().map((t) => (before.has(t.id) ? { ...t, [flag]: value(t.id) } : t)));

  // Each step that succeeds records how to reverse it.
  const reversals = [];
  const reverse = async () => {
    for (const step of [...reversals].reverse()) await step();
  };
  try {
    if (clickupId) {
      const was = await deps.clickup(clickupId, kind === "done" ? { done: true } : { archived: true });
      reversals.push(() =>
        deps.clickup(clickupId, kind === "done" ? { status: was.previous_status } : { archived: was.previous_archived })
      );
    }
    for (const row of rows) {
      await deps.setRow(row.id, kind);
      reversals.push(() => deps.setRow(row.id, row.status ?? "open"));
    }
    if (before.size) {
      await setTyped(() => true);
      reversals.push(() => setTyped((id) => before.get(id)));
    }
  } catch (e) {
    await reverse().catch((undoError) => console.warn("[hitlist] rollback failed:", undoError.message));
    throw e;
  }
  return reverse;
}

const same = (a, b) =>
  a.id === b.id ||
  Boolean(a.workItemId && a.workItemId === b.workItemId) ||
  Boolean(a.clickupId && a.clickupId === b.clickupId);

/**
 * The merged list with rows being closed applied on top.
 * exits: [{ item, index, phase: "leaving" | "gone" | "restored" }]
 */
export function applyExits(view, exits) {
  let out = view;
  for (const { item, index, phase } of exits) {
    const present = out.some((t) => same(t, item));
    if (phase === "gone") out = out.filter((t) => !same(t, item));
    else if (phase === "restored") {
      if (!present) out = [...out.slice(0, index), item, ...out.slice(index)];
    } else if (present) out = out.map((t) => (same(t, item) ? { ...t, leaving: true } : t));
    else out = [...out.slice(0, index), { ...item, leaving: true }, ...out.slice(index)];
  }
  return out;
}
