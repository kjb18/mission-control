// The Hitlist from its three sources. No imports, so `node --test` can load it.
//
// Matching is by ClickUp task id first. Titles are compared only for entries
// that have no id.

const key = (t) => (t ?? "").trim().toLowerCase();
// A typed task and its work_items row are written together.
const SAME_WRITE_MS = 5 * 60 * 1000;

/**
 * clickup: [{ id, label, age, ... }] open tasks from ClickUp (id = task id)
 * mc: [{ id, workItemId, clickupId, label, age, row }] open work_items
 * closed: [{ workItemId, clickupId, title, createdAt }] done, dropped or archived rows
 * logTasks: [{ id, text, createdAt, work_item_id }] typed today (daily_logs)
 * mits: [{ clickupId, workItemId }] today's MITs, shown in their own panel
 */
export function mergeHitlist({ clickup = [], mc = [], closed = [], logTasks = [], mits = [], now = Date.now() }) {
  const hiddenIds = new Set([...closed.map((c) => c.clickupId), ...mits.map((m) => m.clickupId)].filter(Boolean));
  const mitItems = new Set(mits.map((m) => m.workItemId).filter(Boolean));
  const cuById = new Map(clickup.filter((t) => !hiddenIds.has(t.id)).map((t) => [t.id, { ...t, clickupId: t.id }]));
  const rows = mc.filter((t) => !mitItems.has(t.workItemId) && !(t.clickupId && hiddenIds.has(t.clickupId)));

  // Linked rows: one entry each, with the CU badge.
  const linked = rows
    .filter((t) => t.clickupId)
    .map((t) => {
      const theirs = cuById.get(t.clickupId);
      cuById.delete(t.clickupId);
      return { ...t, source: "clickup", age: theirs?.age ?? t.age, clickup: theirs?.clickup };
    });
  const items = [...cuById.values(), ...linked];

  // Rows with no id yet: the title is all there is to match on.
  const byTitle = new Map(items.map((t) => [key(t.label), t]));
  for (const t of rows.filter((r) => !r.clickupId).sort((a, b) => b.age - a.age)) {
    const twin = byTitle.get(key(t.label));
    if (twin) {
      // Remember the row behind a ClickUp entry, so edits reach it.
      if (!twin.workItemId) Object.assign(twin, { workItemId: t.workItemId, row: t.row });
      continue;
    }
    items.push(t);
    byTitle.set(key(t.label), t);
  }

  const rowIds = new Set([...mc, ...closed].map((r) => r.workItemId));
  const typed = logTasks
    .filter((t) => {
      if (t.done || t.archived) return false;
      if (t.work_item_id && rowIds.has(t.work_item_id)) return false;
      if (byTitle.has(key(t.text))) return false;
      const at = Date.parse(t.createdAt);
      return !closed.some((c) => key(c.title) === key(t.text) && Math.abs(Date.parse(c.createdAt) - at) < SAME_WRITE_MS);
    })
    .map((t) => ({
      id: t.id,
      label: t.text,
      age: Math.max(0, Math.floor((now - Date.parse(t.createdAt)) / 86400000)) || 0,
      local: true,
    }));

  return [...items, ...typed].sort((a, b) => b.age - a.age);
}
