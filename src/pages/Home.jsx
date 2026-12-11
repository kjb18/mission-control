import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import homeCss from "./Home.css?raw";
import { supabase } from "../lib/supabaseClient";
import { useAuth } from "../lib/AuthContext";
import { useCheckIn } from "../lib/CheckInContext";
import { countPendingTriage } from "../lib/triage";
import { logHomeTouchpoint } from "../lib/companies";
import { fetchAdminBacklogTasks, CLICKUP_WORKSPACE_ID } from "../lib/clickup";
import { createEvent, isGoogleCalendarConfigured } from "../lib/googleCalendar";
import { getAccessToken, adoptAccessToken } from "../lib/googleAuth";
import { fetchTodayModule } from "../lib/learningModules";
import TaskPanel from "../components/TaskPanel";
import { pushDueEventIfChanged } from "../lib/calendarEvents";
import { pickFields } from "../lib/taskFields";
import { useHierarchy } from "../lib/hierarchy";
import { ChiefOfStaffBody, ChiefOfStaffChips, ChiefOfStaffEmblem, OpenBarracks } from "../components/ChiefOfStaffPanel";
import { readSnapshot } from "../lib/missionSnapshot";
import { readCommandData } from "../lib/chiefOfStaff";
import { manilaToday } from "../lib/dateUtils";
import { mergeHitlist } from "../lib/hitlistMerge";
import { pushMits, pushWorkItems, updateClickUpTask } from "../lib/clickupSync";
import { applyExits, closeTask } from "../lib/hitlistActions";

/* =============================================================================
   Self-contained homepage — a direct port of the approved reference artifact
   (https://claude.ai/artifact/WEazPHCVf63UUggMXkSqYK). Home.css is a verbatim
   copy of that file's <style> block. It is imported raw and mounted as a
   <style> tag that lives and dies with this page, because the reference's
   :root / * / body rules would otherwise leak onto every Layout route.
   This page renders its own sidebar and topbar and uses no shared components.
   ============================================================================= */

// ---------------------------------------------------------------------------
// Dates — everything is Asia/Manila wall-clock time.
// ---------------------------------------------------------------------------
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYNAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const pad = (n) => String(n).padStart(2, "0");

// ---------------------------------------------------------------------------
// Google Calendar reads, always through the google-calendar-proxy Edge
// Function. When Google Calendar is connected (Settings), the proxy reads
// as the owner and refreshes the access token itself; otherwise it falls
// back to its API key, which only sees public calendars. Each response says
// which happened (token_state), which drives the banner / Connect link.
// Raw events are mapped here so their fields can be inspected in DevTools.
// ---------------------------------------------------------------------------
const CALENDAR_ID = import.meta.env.VITE_GOOGLE_CALENDAR_ID;

// "valid" | "expired" | "none", reported to the page via onCalendarState.
let onCalendarState = () => {};

async function fetchCalendarRaw({ timeMin, timeMax }) {
  const { data, error } = await supabase.functions.invoke("google-calendar-proxy", {
    body: { calendarId: CALENDAR_ID, timeMin: timeMin.toISOString(), timeMax: timeMax.toISOString() },
  });
  if (data?.token_state) {
    onCalendarState(data.token_state === "valid" ? "valid" : data.token_state === "refresh_failed" ? "expired" : "none");
  }
  // Lets pushes from this page (createEvent) use the owner's token.
  if (data?.access_token) adoptAccessToken(data.access_token, data.expiry);
  return data ?? { ok: false, error: error?.message ?? "google-calendar-proxy failed" };
}

// Returns [{ title, start }]. title is null when Google sent no name — the
// usual cause is a calendar shared publicly as "free/busy only", which
// strips summaries from API-key reads.
async function fetchCalendarEvents(range) {
  if (!CALENDAR_ID) return [];
  const raw = await fetchCalendarRaw(range);
  console.log("Google Calendar proxy response keys:", Object.keys(raw ?? {}));
  const items =
    [raw?.items, raw?.events, raw?.data?.items].find((a) => Array.isArray(a) && a.length > 0) ?? [];
  if (!items.length && raw?.error) console.warn("[Home] Google Calendar:", raw.error?.message ?? raw.error);
  if (items.length) console.log("Google Calendar event fields:", JSON.stringify(items[0]));
  return items
    .map((ev) => {
      const startRaw = ev.start?.dateTime ?? ev.start?.date;
      const endRaw = ev.end?.dateTime ?? ev.end?.date;
      return {
        title: ev.summary || ev.title || ev.name || null,
        start: startRaw ? new Date(startRaw) : null,
        end: endRaw ? new Date(endRaw) : null,
        allDay: Boolean(ev.start?.date && !ev.start?.dateTime),
      };
    })
    .filter((ev) => ev.start);
}

// Cap the wait on Google so a slow or failing Calendar request can't hold
// back the weekly plan and calendar, which also render Supabase and
// localStorage data.
function fetchCalendarEventsWithTimeout(range, ms = 8000) {
  return Promise.race([
    fetchCalendarEvents(range).catch((err) => {
      console.warn("[Home] Google Calendar:", err.message);
      return [];
    }),
    new Promise((resolve) => setTimeout(() => resolve([]), ms)),
  ]);
}

function getManilaDate() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Manila" }));
}
function toManila(date) {
  return new Date(date.toLocaleString("en-US", { timeZone: "Asia/Manila" }));
}
// The reference used toISOString() here, which shifts Manila dates back a
// day before 08:00. Read the wall-clock fields instead.
function isoDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
// dayOffset: days the 7-day window is shifted from the Sunday anchor (-7 = last week's Sunday).
function getWeekDates(dayOffset = 0) {
  const d = getManilaDate();
  const sun = new Date(d);
  sun.setDate(d.getDate() - d.getDay() + dayOffset);
  return Array.from({ length: 7 }, (_, i) => {
    const dd = new Date(sun);
    dd.setDate(sun.getDate() + i);
    return dd;
  });
}
const manilaClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** "HH:MM", Manila time. */
function manilaHM(date) {
  return manilaClock.format(date);
}
function manilaInstant(iso, time = "00:00:00") {
  return new Date(`${iso}T${time}+08:00`);
}
function daysAgo(iso) {
  if (!iso) return null;
  return Math.round((manilaInstant(isoDate(getManilaDate())) - manilaInstant(iso)) / 86400000);
}
function greetingWord() {
  const h = getManilaDate().getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}
function formatPeso(n) {
  if (n == null) return "–";
  if (n >= 1e6) return `₱${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `₱${Math.round(n / 1e3)}K`;
  return `₱${Math.round(n)}`;
}

const TASK_DOT_COLOR = "#0d9488";
const pesoFull = (n) =>
  `₱${Number(n ?? 0).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
function dayOfYear(d) {
  return Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(d.getFullYear(), 0, 0)) / 86400000);
}
function readSession(key) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeSession(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

// learning_topics has no cover column today; pick one up if it's ever added.
const COVER_FIELDS = ["cover_image_url", "image_url", "cover_url"];
function topicCoverUrl(topic) {
  if (!topic) return null;
  const key = COVER_FIELDS.find((k) => k in topic) ?? Object.keys(topic).find((k) => /image|cover/i.test(k));
  const url = key ? topic[key] : null;
  return typeof url === "string" && url.trim() ? url : null;
}

// Split on sentence ends: "." or "!" followed by a space or the end of the text.
function sentences(text) {
  return (text ?? "")
    .trim()
    .split(/(?<=[.!])(?:\s+|$)/)
    .map((x) => x.trim())
    .filter(Boolean);
}
const RITUAL_KEY = "mc_morning_dismissed";
const ZONE_ORDER_KEY = "mc_zone_order";
const WEEKLY_DROPS_KEY = "mc_weekly_drops";
const DEFAULT_ZONE_ORDER = ["pulse", "weekly", "work", "focus", "calendar"];
// Zones from earlier layouts. Their content now lives in the Today row ("work")
// or the Focus Engine; a saved order naming them is migrated in loadZoneOrder.
const RETIRED_ZONES = ["crosshairs", "hitlist", "brewing", "growth"];
// Command row: two boxes, reorderable (mc_cmd_order).
const CMD_ORDER_KEY = "mc_cmd_order";
const CMD_PANELS = ["cos", "pulse"];
// Today row: three panels, reorderable (mc_row_order) with width presets (mc_work_widths).
const ROW_ORDER_KEY = "mc_row_order";
const WIDTHS_KEY = "mc_work_widths";
const ROW_PANELS = ["mit", "hitlist", "brewing"];
const WIDTH_PRESETS = {
  balanced: { label: "Balanced", flex: { mit: 36, hitlist: 40, brewing: 24 } },
  equal: { label: "Equal", flex: { mit: 1, hitlist: 1, brewing: 1 } },
  "hitlist-wide": { label: "Hitlist wide", flex: { mit: 25, hitlist: 50, brewing: 25 } },
};
/** A saved panel order is used only if it names every panel exactly once. */
function loadPanelOrder(key, ids) {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    const valid =
      Array.isArray(saved) &&
      saved.length === ids.length &&
      new Set(saved).size === ids.length &&
      saved.every((id) => ids.includes(id));
    return valid ? saved : ids;
  } catch {
    return ids;
  }
}
function loadWidthPreset() {
  try {
    const saved = localStorage.getItem(WIDTHS_KEY);
    return saved in WIDTH_PRESETS ? saved : "balanced";
  } catch {
    return "balanced";
  }
}
// The weekly plan is frozen in the second slot; only the other zones reorder.
const FIXED_ZONE = "weekly";
const FIXED_ZONE_INDEX = 1;
function withFixedZone(movable) {
  const order = movable.filter((id) => id !== FIXED_ZONE);
  order.splice(FIXED_ZONE_INDEX, 0, FIXED_ZONE);
  return order;
}
const GROWTH_ROWS = 6;
// Most tasks the Hitlist reads from work_items (the ClickUp proxy caps at the same number per list).
const HITLIST_MAX = 500;
const MIN_DAY_OFFSET = -28;
const MAX_DAY_OFFSET = 56;
const DAY_STEP = 2;
const SWIPED_KEY = "mc_has_swiped_week";
const SWIPE_MIN_PX = 50;
const CAROVER_KEY = (sunISO) => `mc_carryover_dismissed_${sunISO}`;
const CAROVER_PREVIEW = 3;
const CAROVER_LABEL_MAX = 20;

const PRIORITY_RANK = { Hot: 0, Medium: 1, Low: 2, Nurturing: 3 };
const PRIORITY_STYLE = {
  Hot: { dot: "var(--red)", bdg: "bdg-r", label: "Hot" },
  Medium: { dot: "var(--orange)", bdg: "bdg-a", label: "Med" },
  Low: { dot: "var(--t4)", bdg: "bdg-gr", label: "Low" },
  Nurturing: { dot: "var(--purple)", bdg: "bdg-p", label: "Nurturing" },
};
const BREWING_RANK = { Active: 0, Planning: 1, Scheduled: 2, Draft: 3, Idea: 4 };
const BREWING_STYLE = {
  Active: { dot: "var(--blue)", bdg: "bdg-b" },
  Planning: { dot: "var(--purple)", bdg: "bdg-p" },
  Draft: { dot: "var(--t3)", bdg: "bdg-gr" },
  Scheduled: { dot: "var(--green)", bdg: "bdg-g" },
  Idea: { dot: "var(--t4)", bdg: "bdg-gr" },
};

const FEELINGS = ["Focused", "Motivated", "Anxious", "Tired", "Calm", "Scattered", "Confident", "Energised", "Grateful", "Heavy"];
const ENERGY = [
  { emoji: "😔", label: "Depleted" },
  { emoji: "😐", label: "Low" },
  { emoji: "🙂", label: "Steady" },
  { emoji: "😊", label: "Strong" },
  { emoji: "⚡", label: "Peak" },
];

function loadZoneOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem(ZONE_ORDER_KEY));
    if (!Array.isArray(saved)) return DEFAULT_ZONE_ORDER;
    // Retired zones are dropped; the Today row ("work") takes the slot of the
    // first one found, or goes directly after the weekly plan when none was saved.
    const order = [];
    saved.forEach((id) => {
      if (RETIRED_ZONES.includes(id)) {
        if (!order.includes("work")) order.push("work");
      } else if (DEFAULT_ZONE_ORDER.includes(id) && !order.includes(id)) {
        order.push(id);
      }
    });
    if (!order.includes("work")) {
      const w = order.indexOf(FIXED_ZONE);
      order.splice(w < 0 ? order.length : w + 1, 0, "work");
    }
    // Orders saved before the Command zone get it at the top.
    if (!order.includes("pulse")) order.unshift("pulse");
    DEFAULT_ZONE_ORDER.forEach((id) => !order.includes(id) && order.push(id));
    return withFixedZone(order);
  } catch {
    return DEFAULT_ZONE_ORDER;
  }
}

// Weekly plan chips kept in this browser: tasks dropped while Google Calendar
// isn't connected, and chips dragged to another day.
// { "yyyy-MM-dd": [{ t: "adm", l: "label", time?: "HH:MM", from?: "yyyy-MM-dd" }, …] }
// `from` marks a chip moved off another day: on load the original chip there
// (Supabase or Google) is hidden so it isn't shown twice.
const CHIP_TYPES = ["mtg", "rfq", "del", "adm"];
function loadWeeklyDrops() {
  try {
    const saved = JSON.parse(localStorage.getItem(WEEKLY_DROPS_KEY));
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    const drops = {};
    Object.entries(saved).forEach(([ds, items]) => {
      if (!Array.isArray(items)) return;
      // Earlier builds stored plain label strings; read both shapes.
      const chips = items
        .map((item) => (typeof item === "string" ? { l: item } : item))
        .filter((c) => typeof c?.l === "string" && c.l.trim() !== "")
        .map((c) => ({
          t: CHIP_TYPES.includes(c.t) ? c.t : "adm",
          l: c.l,
          ...(/^\d{2}:\d{2}$/.test(c.time ?? "") ? { time: c.time } : {}),
          ...(/^\d{4}-\d{2}-\d{2}$/.test(c.from ?? "") ? { from: c.from } : {}),
          local: true,
        }));
      if (chips.length) drops[ds] = chips;
    });
    return drops;
  } catch {
    return {};
  }
}
// A day's chips come from Google, Supabase and local drops, so a manual order
// can't live in the local chip array alone. It is kept in the same
// mc_weekly_drops entry under a reserved "_order" field (non-array, so
// loadWeeklyDrops skips it): { "yyyy-MM-dd": ["t|time|label", …] }.
// A day with no entry keeps the default time sort.
const WEEKLY_ORDER_FIELD = "_order";
const chipOrderKey = (c) => `${c.t}|${c.time ?? ""}|${c.l}`;
function loadWeeklyOrder() {
  try {
    const order = JSON.parse(localStorage.getItem(WEEKLY_DROPS_KEY))?.[WEEKLY_ORDER_FIELD];
    if (!order || typeof order !== "object" || Array.isArray(order)) return {};
    const clean = {};
    Object.entries(order).forEach(([ds, keys]) => {
      if (Array.isArray(keys) && keys.every((k) => typeof k === "string")) clean[ds] = keys;
    });
    return clean;
  } catch {
    return {};
  }
}
function saveWeeklyOrder(ds, keys) {
  try {
    const saved = JSON.parse(localStorage.getItem(WEEKLY_DROPS_KEY));
    const base = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    base[WEEKLY_ORDER_FIELD] = { ...loadWeeklyOrder(), [ds]: keys };
    localStorage.setItem(WEEKLY_DROPS_KEY, JSON.stringify(base));
  } catch {
    /* storage unavailable — order lasts for this session only */
  }
}
// Stored shape is { t, l, time?, from? } — the in-memory `local` flag stays out.
function writeWeeklyDrops(drops) {
  const clean = {};
  const order = loadWeeklyOrder();
  if (Object.keys(order).length) clean[WEEKLY_ORDER_FIELD] = order;
  Object.entries(drops).forEach(([ds, chips]) => {
    if (chips.length)
      clean[ds] = chips.map((c) => ({ t: c.t ?? "adm", l: c.l, ...(c.time ? { time: c.time } : {}), ...(c.from ? { from: c.from } : {}) }));
  });
  try {
    localStorage.setItem(WEEKLY_DROPS_KEY, JSON.stringify(clean));
  } catch {
    /* storage unavailable — chip lasts for this session only */
  }
}
function removeWeeklyDrop(label) {
  const drops = loadWeeklyDrops();
  Object.keys(drops).forEach((ds) => {
    drops[ds] = drops[ds].filter((d) => d.l !== label);
  });
  writeWeeklyDrops(drops);
}
/** A chip dragged from one day to another: saved on the new day with its type and time. */
function moveWeeklyDrop(chip, fromDs, toDs) {
  const drops = loadWeeklyDrops();
  let origin = chip.local ? chip.from : fromDs;
  // The chip lives on one day only: clear every copy of it, wherever stored.
  Object.keys(drops).forEach((ds) => {
    drops[ds] = drops[ds].filter((d) => {
      if (d.l !== chip.l) return true;
      if (chip.local && ds === fromDs && (d.time ?? "") === (chip.time ?? "")) origin = d.from;
      return false;
    });
  });
  drops[toDs] = [...(drops[toDs] ?? []), { t: chip.t, l: chip.l, time: chip.time, from: origin }];
  writeWeeklyDrops(drops);
}
function saveWeeklyDrop(ds, label) {
  const drops = loadWeeklyDrops();
  drops[ds] = [...(drops[ds] ?? []), { t: "adm", l: label }];
  writeWeeklyDrops(drops);
}

function ritualDismissed() {
  try {
    return sessionStorage.getItem(RITUAL_KEY) === "1";
  } catch {
    return false;
  }
}

// Returns true when every listed daily_logs column exists. PostgREST rejects
// a select naming an unknown column, so a zero-row head request is a cheap probe.
async function dailyLogsHasColumns(columns) {
  const { error } = await supabase.from("daily_logs").select(columns, { head: true }).limit(1);
  return !error;
}

// ---------------------------------------------------------------------------
// Icons — paths copied from the reference.
// ---------------------------------------------------------------------------
const Icon = ({ children }) => <svg viewBox="0 0 24 24">{children}</svg>;
const ICONS = {
  home: <path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z" />,
  funnel: <path d="M4 4h16v2.2a2 2 0 01-.6 1.4L15 12v7l-6 2v-8.5L4.5 7.6A2 2 0 014 6.2z" />,
  pipeline: (<><rect x="3" y="3" width="7" height="18" /><rect x="14" y="3" width="7" height="10" /></>),
  pulse: <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />,
  search: (<><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></>),
  file: <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />,
  dollar: (<><line x1="12" y1="1" x2="12" y2="23" /><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6" /></>),
  target: (<><circle cx="12" cy="12" r="10" /><circle cx="12" cy="12" r="3" /></>),
  trend: <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />,
  clock: (<><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></>),
  flame: <path d="M8.5 14.5A2.5 2.5 0 0011 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 11-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 002.5 2.5z" />,
  calendar: (<><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></>),
  building: (<><path d="M3 21h18M5 21V7l8-4v18M19 21V11l-6-4" /><path d="M9 9h.01M9 12h.01M9 15h.01M9 18h.01" /></>),
  users: (<><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" /><circle cx="9" cy="7" r="4" /></>),
  book: (<><path d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z" /><path d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" /></>),
  settings: (<><circle cx="12" cy="12" r="3" /><path d="M19.07 4.93l-1.41 1.41M5.34 17.66l-1.41 1.41M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 18.66l1.41 1.41M2 12h2M20 12h2" /></>),
  list: (<><line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" /></>),
  pin: <path d="M12 2a5 5 0 015 5c0 3.5-5 13-5 13S7 10.5 7 7a5 5 0 015-5z" />,
  grid: (<><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>),
  warn: (<><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></>),
  sparkle: <path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z" />,
  chevL: <polyline points="15 18 9 12 15 6" />,
  chevR: <polyline points="9 18 15 12 9 6" />,
  chevU: <polyline points="18 15 12 9 6 15" />,
  chevD: <polyline points="6 9 12 15 18 9" />,
  agent: (<><rect x="4" y="8" width="16" height="12" rx="2" /><path d="M12 8V4M9 13h.01M15 13h.01M9 17h6" /></>),
  compass: (<><circle cx="12" cy="12" r="10" /><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" /></>),
};

const NAV = [
  { section: null, items: [{ label: "Home", to: "/", icon: "home" }] },
  {
    section: "Operations",
    items: [
      { label: "Triage", to: "/triage", icon: "funnel" },
      { label: "Pipeline", to: "/pipeline", icon: "pipeline" },
      { label: "Intake", to: "/intake", icon: "pulse" },
      { label: "Sourcing", to: "/sourcing", icon: "search" },
      { label: "Quote Builder", to: "/quote-builder", icon: "file" },
      { label: "Ledger", to: "/ledger", icon: "dollar" },
    ],
  },
  {
    section: "Growth",
    growth: true,
    items: [
      { label: "Crosshairs", to: "/crosshairs", icon: "target" },
      { label: "Wins", to: "/wins", icon: "trend" },
      { label: "OKRs", to: "/okrs", icon: "clock" },
      { label: "Planning", to: "/planning", icon: "grid" },
      { label: "Brewing", to: "/brewing", icon: "flame" },
      { label: "Content", to: "/content", icon: "calendar" },
      { label: "SEO", to: "/seo", icon: "pulse" },
    ],
  },
  {
    section: "CRM",
    items: [
      { label: "Companies", to: "/companies", icon: "building" },
      { label: "People", to: "/people", icon: "users" },
    ],
  },
  {
    section: "Workspace",
    items: [
      { label: "Agents", to: "/agents", icon: "agent" },
      { label: "Learning Hub", to: "/learning-hub", icon: "book" },
      { label: "Settings", to: "/settings", icon: "settings" },
    ],
  },
];

function DragHandle({ visible }) {
  return (
    <svg className="drag-handle" viewBox="0 0 24 24" style={{ display: visible ? "flex" : "none" }}>
      <circle cx="9" cy="5" r="1" fill="currentColor" />
      <circle cx="9" cy="12" r="1" fill="currentColor" />
      <circle cx="9" cy="19" r="1" fill="currentColor" />
      <circle cx="15" cy="5" r="1" fill="currentColor" />
      <circle cx="15" cy="12" r="1" fill="currentColor" />
      <circle cx="15" cy="19" r="1" fill="currentColor" />
    </svg>
  );
}

// Inner drop targets ignore zone drags so the zone reorder owns those.
const isZoneDrag = (e) => e.dataTransfer.types.includes("zone-drag");
// A Command or Today-row box being repositioned (dragged by its header). Each
// row has its own drag type, so a box can't land in the other row.
const PANEL_DRAG_TYPES = ["work-panel", "cmd-panel"];
const isPanelDrag = (e) => PANEL_DRAG_TYPES.some((t) => e.dataTransfer.types.includes(t));
// Layout drags (zones, panels) never land on task drop targets.
const isLayoutDrag = (e) => isZoneDrag(e) || isPanelDrag(e);

/** Order and drag state for one row of boxes. type is its dataTransfer type. */
function usePanelRow(type, ids, storageKey) {
  const [order, setOrder] = useState(() => loadPanelOrder(storageKey, ids));
  const [dragging, setDragging] = useState(null);
  // Insertion line while a box is dragged: { id, side: "before" | "after" }.
  const [insert, setInsert] = useState(null);
  const dragRef = useRef(null);
  const save = (next) => {
    setOrder(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };
  const clear = () => {
    dragRef.current = null;
    setDragging(null);
    setInsert(null);
  };
  const move = (from, to, side) => {
    if (from === to || !ids.includes(from)) return;
    const rest = order.filter((p) => p !== from);
    const at = rest.indexOf(to);
    if (at < 0) return;
    rest.splice(side === "before" ? at : at + 1, 0, from);
    save(rest);
  };
  const shift = (id, delta) => {
    const i = order.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    save(next);
  };
  return { type, order, dragging, setDragging, insert, setInsert, dragRef, clear, move, shift };
}

function PanelGrip() {
  return (
    <svg className="wp-grip" viewBox="0 0 10 24" aria-hidden="true">
      <circle cx="3" cy="5" r="1.4" fill="currentColor" />
      <circle cx="3" cy="12" r="1.4" fill="currentColor" />
      <circle cx="3" cy="19" r="1.4" fill="currentColor" />
      <circle cx="7" cy="5" r="1.4" fill="currentColor" />
      <circle cx="7" cy="12" r="1.4" fill="currentColor" />
      <circle cx="7" cy="19" r="1.4" fill="currentColor" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------
// Phones only (CSS shows it below 768px, where the sidebar is hidden).
const MOBILE_NAV = [
  { label: "Home", to: "/", icon: "home" },
  { label: "Pipeline", to: "/pipeline", icon: "pipeline" },
  { label: "Crosshairs", to: "/crosshairs", icon: "target" },
  { label: "Learning Hub", to: "/learning-hub", icon: "book" },
  { label: "Settings", to: "/settings", icon: "settings" },
];
function MobileNav() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  return (
    <nav className="mnav" aria-label="Main">
      {MOBILE_NAV.map((item) => {
        const active = item.to === "/" ? pathname === "/" : pathname.startsWith(item.to);
        return (
          <button key={item.to} className={`mnav-i${active ? " on" : ""}`} onClick={() => navigate(item.to)}>
            <svg viewBox="0 0 24 24">{ICONS[item.icon]}</svg>
            <span>{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

function Sidebar({ fullName }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const isActive = (to) => (to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`));

  return (
    <div className="sb">
      <div className="sb-head">
        <div className="sb-logo">
          <div className="sb-icon">
            <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><line x1="12" y1="3" x2="12" y2="21" /><line x1="3" y1="12" x2="21" y2="12" /><circle cx="12" cy="12" r="3" /></svg>
          </div>
          <div className="sb-app">Mission Control</div>
        </div>
        <div className="sb-co">Ultra Power</div>
        <div className="sb-role">Engineering Solutions Director</div>
      </div>
      {NAV.map((group, gi) => (
        <Fragment key={gi}>
          {group.section && <div className="sb-sec">{group.section}</div>}
          {group.items.map((item) => {
            const active = isActive(item.to);
            const cls = active ? (group.growth ? " ap" : " ab") : "";
            return (
              <div key={item.to} className={`sbi${cls}`} onClick={() => navigate(item.to)}>
                <Icon>{ICONS[item.icon]}</Icon>
                {item.label}
              </div>
            );
          })}
        </Fragment>
      ))}
      <div className="sb-foot">
        <div className="sb-user">
          <svg style={{ width: 13, height: 13, stroke: "currentColor", fill: "none", strokeWidth: 2 }} viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
          {fullName}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Morning ritual
// ---------------------------------------------------------------------------
function MorningRitual({ firstName, mit1, hotTarget, seoOkr, onClose, onComplete }) {
  const [step, setStep] = useState(1);
  const [feeling, setFeeling] = useState(null);
  const [energy, setEnergy] = useState(null);
  const [gratitude, setGratitude] = useState("");
  const done = step > 5;

  const okrTarget = Number(seoOkr?.target_number ?? 0);
  const okrCurrent = Number(seoOkr?.current_count ?? 0);
  const okrPct = okrTarget ? Math.min(100, Math.round((okrCurrent / okrTarget) * 100)) : 0;
  const lastContact = daysAgo(hotTarget?.last_touchpoint_date);

  return (
    <div className="morning-overlay">
      <div className="morning-modal">
        <div className="mm-head">
          <div className="mm-icon">🌅</div>
          <div className="mm-title">{greetingWord()}, {firstName}.</div>
          <div className="mm-sub">3-minute ritual · Own your day</div>
        </div>
        <div className="mm-body">
          <div className={`mm-step${step === 1 ? " active" : ""}`}>
            <div className="mm-step-label"><span>1</span> How do you feel right now?</div>
            <div className="mm-chips">
              {FEELINGS.map((f) => (
                <span key={f} className={`mm-chip${feeling === f ? " sel" : ""}`} onClick={() => setFeeling(f)}>{f}</span>
              ))}
            </div>
            <div className="mm-note">Naming your emotional state reduces amygdala activation and sharpens focus. Takes 5 seconds.</div>
          </div>
          <div className={`mm-step${step === 2 ? " active" : ""}`}>
            <div className="mm-step-label"><span>2</span> Energy level today</div>
            <div className="mm-energy">
              {ENERGY.map((e, i) => (
                <div key={e.label} className={`mm-e-btn${energy === i ? " sel" : ""}`} onClick={() => setEnergy(i)}>
                  <span className="mm-e-emoji">{e.emoji}</span>
                  <span className="mm-e-label">{e.label}</span>
                </div>
              ))}
            </div>
            <div className="mm-note" style={{ marginTop: 10 }}>High energy: deep work first. Low energy: admin and email first. Honest self-assessment doubles follow-through.</div>
          </div>
          <div className={`mm-step${step === 3 ? " active" : ""}`}>
            <div className="mm-step-label"><span>3</span> One thing you are grateful for</div>
            <textarea className="mm-textarea" rows={3} value={gratitude} onChange={(e) => setGratitude(e.target.value)} placeholder="e.g. Good sleep. Eloissa's support. The PGPC relationship progressing well."></textarea>
            <div className="mm-note" style={{ marginTop: 8 }}>Gratitude reduces cortisol by up to 23% and primes the brain's reward circuits. Takes 20 seconds.</div>
          </div>
          <div className={`mm-step${step === 4 ? " active" : ""}`}>
            <div className="mm-step-label"><span>4</span> Today's implementation intention</div>
            <div className="mm-intention">
              <strong>I will complete:</strong> MIT 1 — {mit1 || "not set yet"}<br />
              <strong>Starting at:</strong> 9:00 AM at my desk<br />
              <strong>If distracted, I will:</strong> close all tabs and return to Mission Control
            </div>
            <div className="mm-note" style={{ marginTop: 8 }}>"I will do X at time Y in place Z" doubles follow-through vs. goal-setting alone. Pre-filled from last night.</div>
          </div>
          <div className={`mm-step${step === 5 ? " active" : ""}`}>
            <div className="mm-step-label"><span>5</span> What matters most this week</div>
            <div className="mm-prime">
              <div className="mm-prime-card">
                <div className="mm-prime-label">Today's Crosshairs target</div>
                <div className="mm-prime-val">{hotTarget?.name ?? "No targets yet"}</div>
                <div className="mm-prime-sub">
                  {hotTarget
                    ? [hotTarget.priority, hotTarget.next_suggested_action || hotTarget.current_stage, lastContact == null ? "No contact logged" : `Last contact ${lastContact} day${lastContact === 1 ? "" : "s"} ago`]
                        .filter(Boolean)
                        .join(" · ")
                    : "Add a target in Crosshairs"}
                </div>
              </div>
              <div className="mm-prime-card">
                <div className="mm-prime-label">OKR · SEO articles</div>
                <div className="mm-prime-val">{seoOkr ? `${okrCurrent} of ${okrTarget} published` : "No SEO OKR found"}</div>
                <div className="mm-prime-sub">{seoOkr ? `${okrPct}% complete · ${Math.max(0, okrTarget - okrCurrent)} articles remaining this quarter` : "Add one in OKRs"}</div>
                <div className="mm-bar-bg"><div className="mm-bar-fill" style={{ width: `${okrPct}%` }}></div></div>
              </div>
            </div>
            <div className="mm-note" style={{ marginTop: 8 }}>Visual priming activates neural pathways. Reading your target once makes you 3× more likely to act on it today.</div>
          </div>
          <div className={`mm-step${done ? " active" : ""}`}>
            <div className="mm-done">
              <div className="mm-done-icon">✅</div>
              <div className="mm-done-title">You are ready, {firstName}.</div>
              <div className="mm-done-sub">Mind primed. Intention set.<br />Go execute.</div>
              <button className="mm-unlock" onClick={() => onComplete({ feeling, energy, gratitude })}>Unlock Mission Control</button>
            </div>
          </div>
        </div>
        <div className="mm-foot" style={done ? { display: "none" } : undefined}>
          <div className="mm-dots">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className={`mm-dot${i <= step ? " on" : ""}`}></div>
            ))}
          </div>
          <button className="mm-skip" onClick={onClose}>Skip for now</button>
          <button className="mm-next" onClick={() => setStep((s) => s + 1)}>Continue →</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Task properties — shared by every task surface on the page.
// ---------------------------------------------------------------------------
const TASK_PROPS_KEY = "mc_task_props";
const WEEKLY_DONE_KEY = "mc_weekly_done";
// Tasks due outside the current week: { "yyyy-MM-dd": ["task label", …] }
const CALENDAR_DOTS_KEY = "mc_calendar_dots";
const EMPTY_MIT_STATE = { done: false, meta: {} };
// A MIT's optional time lives in its mit_meta entry as "HH:MM" (24-hour).
const MIT_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const mitTime = (st) => (MIT_TIME_RE.test(st?.meta?.time ?? "") ? st.meta.time : null);

function readJson(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}
// Properties for weekly chips and time blocks, keyed by task label.
const loadTaskProps = (key) => readJson(TASK_PROPS_KEY)[key] ?? {};
function saveTaskProps(key, props, oldKey) {
  const all = readJson(TASK_PROPS_KEY);
  if (oldKey && oldKey !== key) delete all[oldKey];
  all[key] = props;
  writeJson(TASK_PROPS_KEY, all);
}
function deleteTaskProps(key) {
  const all = readJson(TASK_PROPS_KEY);
  delete all[key];
  writeJson(TASK_PROPS_KEY, all);
}

// ---- Hitlist items and the rows behind them ----------------------------------
const WORK_ITEM_COLUMNS =
  "id, title, created_at, status, priority, notes, due_date, due_time, area_id, project_id, mission_id, clickup_task_id, clickup_url, clickup_adopted";
const STATUS_LABEL = { open: "Open", in_progress: "In Progress", done: "Done", dropped: "Dropped" };
const CLICKUP_PRIORITY = { urgent: "Hot", high: "Hot", normal: "Medium", low: "Low" };
const dropEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== ""));

/** Panel fields as stored: from the work_items row, else from the ClickUp task. */
function storedFields(item, names) {
  const row = item?.row;
  if (row) {
    return {
      status: STATUS_LABEL[row.status] ?? "Open",
      priority: row.priority ?? "Medium",
      notes: row.notes ?? "",
      due_date: row.due_date ?? "",
      due_time: row.due_time?.slice(0, 5) ?? "",
      area: names.area(row.area_id),
      project: names.project(row.project_id),
      mission: names.mission(row.mission_id),
    };
  }
  const cu = item?.clickup;
  if (!cu) return {};
  // ClickUp stores a date without a time at 04:00.
  const time = cu.dueDate ? manilaHM(cu.dueDate) : "";
  return dropEmpty({
    priority: CLICKUP_PRIORITY[cu.priority],
    due_date: cu.dueDate ? isoDate(toManila(cu.dueDate)) : "",
    due_time: time === "04:00" ? "" : time,
  });
}

/** What a Hitlist task takes with it when it is promoted to MIT. */
function mitLink(item, names) {
  if (!item) return {};
  const { status: _status, ...fields } = storedFields(item, names);
  return dropEmpty({
    ...fields,
    work_item_id: item.workItemId,
    clickup_task_id: item.clickupId,
    clickup_url: item.row?.clickup_url ?? item.clickup?.url,
    clickup_adopted: item.row ? item.row.clickup_adopted : item.clickupId ? true : null,
  });
}

// Single click opens the panel, double click toggles done. The single-click
// action waits briefly so a double click doesn't also open the panel.
function useClickOrDouble() {
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (onSingle, onDouble) => ({
    onClick: (e) => {
      if (e.detail > 1) return;
      clearTimeout(timer.current);
      timer.current = setTimeout(onSingle, 220);
    },
    onDoubleClick: () => {
      clearTimeout(timer.current);
      onDouble();
    },
  });
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export default function Home() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const checkIn = useCheckIn();

  const fullName = user?.user_metadata?.full_name || "Khalil J. Banares";
  const firstName = fullName.split(" ")[0];

  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 60000);
    return () => clearInterval(id);
  }, []);
  const todayISO = isoDate(getManilaDate());

  // ---- Data state -----------------------------------------------------------
  const [snapshot, setSnapshot] = useState(null);
  const pulse = {
    rfqs: snapshot?.pulse.rfqsUnanswered ?? null,
    pos: snapshot?.pulse.posUndelivered ?? null,
    pending: snapshot?.pulse.pendingPayment ?? null,
    completed: snapshot?.pulse.completedThisYear ?? null,
  };
  const [weekEvents, setWeekEvents] = useState({});
  // Days the visible 7-day window is shifted; 0 starts on this week's Sunday.
  const [dayOffset, setDayOffset] = useState(0);
  const dayOffsetRef = useRef(0);
  dayOffsetRef.current = dayOffset;
  const [calMonth, setCalMonth] = useState(() => {
    const d = getManilaDate();
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const [monthDots, setMonthDots] = useState({});
  const [mits, setMits] = useState([]);
  // Parallel to mits: [{ done, meta }] where meta is the slot's mit_meta entry.
  const [mitState, setMitState] = useState([]);
  const mitsRef = useRef([]);
  const mitStateRef = useRef([]);
  mitsRef.current = mits;
  mitStateRef.current = mitState;
  const [weeklyDone, setWeeklyDone] = useState(() => readJson(WEEKLY_DONE_KEY));
  // ClickUp tasks and Mission Control work_items; tasks typed here live in
  // logTasks (daily_logs.tasks).
  const [hitlist, setHitlist] = useState([]);
  const [mcTasks, setMcTasks] = useState([]);
  // Done and dropped work_items, so their ClickUp and typed copies stay hidden.
  const [closedTasks, setClosedTasks] = useState([]);
  const [logTasks, setLogTasks] = useState([]);
  const logTasksRef = useRef([]);
  logTasksRef.current = logTasks;
  const [hitlistError, setHitlistError] = useState(null);
  const [hitlistFilter, setHitlistFilter] = useState("all"); // "all" | "stale" | "clickup"
  const [hitlistSyncedAt, setHitlistSyncedAt] = useState(null);
  // Hitlist edits made in the panel: { [id]: { done, label, props } }. ClickUp
  // tasks aren't written back, so these live in component state.
  const [hitlistMeta, setHitlistMeta] = useState({});
  const [targets, setTargets] = useState([]);
  const [brewing, setBrewing] = useState([]);
  const [topic, setTopic] = useState(null);
  // Today's generated learning module; null → the card falls back to learning_topics.
  const [learnModule, setLearnModule] = useState(null);
  const [seoOkr, setSeoOkr] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const schema = useRef({ mitColumns: false, mitDone: false, mitMeta: false });
  const savedMitCount = useRef(0);
  // MIT saves run one at a time, as do the ClickUp pushes that follow them.
  const mitSaves = useRef(Promise.resolve());
  const mitPushes = useRef(Promise.resolve());
  const mitLinks = useRef({}); // clickup_key -> { clickup_task_id, clickup_url }
  const logVersion = useRef(0); // bumped by local edits, so an older read is ignored

  const [showRitual, setShowRitual] = useState(() => !ritualDismissed());

  // ---- Loaders ----------------------------------------------------------------
  // Business Pulse and Chief of Staff share this one read.
  const snapshotRequest = useRef(0);
  const loadPulse = useCallback(async () => {
    const request = ++snapshotRequest.current;
    const next = await readSnapshot(supabase, { today: manilaToday(), countTriage: countPendingTriage });
    // A slower, older read must not overwrite a newer one.
    if (request === snapshotRequest.current) setSnapshot(next);
  }, []);

  // Chief of Staff box: what the snapshot does not already hold.
  const [commandData, setCommandData] = useState(null);
  const loadCommand = useCallback(async () => {
    setCommandData(await readCommandData(supabase, manilaToday()));
  }, []);

  // ---- Auto-rejected quotation alerts (rfq_alerts, raised by the Pipeline page).
  const [rfqAlerts, setRfqAlerts] = useState([]);
  useEffect(() => {
    if (!user) return;
    const dismissedKey = `mc_alerts_dismissed_${isoDate(getManilaDate())}`;
    if (readSession(dismissedKey)) return;
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    supabase
      .from("rfq_alerts")
      .select("id, rfq_number")
      .eq("dismissed", false)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .then(({ data, error }) => {
        if (error) console.warn("[Home] rfq_alerts unavailable:", error.message);
        else setRfqAlerts(data ?? []);
      });
  }, [user]);
  const dismissAlerts = async () => {
    const ids = rfqAlerts.map((a) => a.id);
    setRfqAlerts([]);
    writeSession(`mc_alerts_dismissed_${isoDate(getManilaDate())}`, "1");
    const { error } = await supabase.from("rfq_alerts").update({ dismissed: true }).in("id", ids);
    if (error) console.warn("[Home] dismissing alerts failed:", error.message);
  };

  // ---- Google Calendar connection state: "valid" | "expired" | "none".
  const [gcalState, setGcalState] = useState(null);
  useEffect(() => {
    onCalendarState = setGcalState;
    return () => {
      onCalendarState = () => {};
    };
  }, []);

  const loadWeek = useCallback(async () => {
    const offset = dayOffsetRef.current;
    const days = getWeekDates(offset);
    const startISO = isoDate(days[0]);
    const endISO = isoDate(days[6]);
    const [rfqs, deliveries, invoices, cal] = await Promise.all([
      supabase.from("rfqs").select("rfq_number, title, closing_date").gte("closing_date", startISO).lte("closing_date", endISO),
      supabase.from("deliveries").select("delivery_date, purchase_orders(po_number)").gte("delivery_date", startISO).lte("delivery_date", endISO),
      supabase.from("invoices").select("invoice_number, due_date").neq("status", "paid").gte("due_date", startISO).lte("due_date", endISO),
      fetchCalendarEventsWithTimeout({ timeMin: manilaInstant(startISO), timeMax: manilaInstant(endISO, "23:59:59") }),
    ]);
    const map = {};
    const push = (ds, ev) => ds && (map[ds] = [...(map[ds] ?? []), ev]);
    (rfqs.data ?? []).forEach((r) => push(r.closing_date, { t: "rfq", l: `${r.rfq_number || r.title} close` }));
    (deliveries.data ?? []).forEach((d) => push(d.delivery_date, { t: "del", l: d.purchase_orders?.po_number ? `${d.purchase_orders.po_number} delivery` : "Delivery" }));
    (invoices.data ?? []).forEach((i) => push(i.due_date, { t: "adm", l: i.invoice_number ? `${i.invoice_number} due` : "Invoice due" }));
    // Nameless events are skipped rather than shown as "untitled" chips.
    // Timed events carry an "HH:MM" start, shown before the title and used to order the day.
    cal.forEach(
      (ev) => ev.title && push(isoDate(toManila(ev.start)), { t: "mtg", l: ev.title, ...(ev.allDay ? {} : { time: manilaHM(ev.start) }) })
    );
    const drops = loadWeeklyDrops();
    const weekDrops = days.flatMap((d) => (drops[isoDate(d)] ?? []).map((chip) => [isoDate(d), chip]));
    // A chip moved off its source day hides the original there.
    weekDrops.forEach(([, chip]) => {
      if (!chip.from || !map[chip.from]) return;
      const at = map[chip.from].findIndex((c) => !c.local && c.l === chip.l && c.t === chip.t);
      if (at > -1) map[chip.from] = map[chip.from].filter((_, i) => i !== at);
    });
    weekDrops.forEach(([ds, chip]) => push(ds, chip));
    // The user may have navigated on while this was loading.
    if (dayOffsetRef.current === offset) setWeekEvents(map);
  }, []);

  const loadMonth = useCallback(async ({ y, m }) => {
    const startISO = `${y}-${pad(m + 1)}-01`;
    const endISO = `${y}-${pad(m + 1)}-${pad(new Date(y, m + 1, 0).getDate())}`;
    const [rfqs, deliveries, poDue, invoices, cal] = await Promise.all([
      supabase.from("rfqs").select("closing_date").gte("closing_date", startISO).lte("closing_date", endISO),
      supabase.from("deliveries").select("delivery_date").gte("delivery_date", startISO).lte("delivery_date", endISO),
      supabase.from("purchase_orders").select("expected_delivery_date").neq("status", "delivered").gte("expected_delivery_date", startISO).lte("expected_delivery_date", endISO),
      supabase.from("invoices").select("due_date").gte("due_date", startISO).lte("due_date", endISO),
      fetchCalendarEventsWithTimeout({ timeMin: manilaInstant(startISO), timeMax: manilaInstant(endISO, "23:59:59") }),
    ]);
    const dots = {};
    const add = (ds, c) => {
      if (!ds) return;
      dots[ds] = dots[ds] ?? [];
      if (!dots[ds].includes(c)) dots[ds].push(c);
    };
    (rfqs.data ?? []).forEach((r) => add(r.closing_date, "amber"));
    (deliveries.data ?? []).forEach((d) => add(d.delivery_date, "green"));
    (poDue.data ?? []).forEach((p) => add(p.expected_delivery_date, "green"));
    (invoices.data ?? []).forEach((i) => add(i.due_date, "blue"));
    // A busy block is still a meeting, so month dots keep nameless events.
    cal.forEach((ev) => add(isoDate(toManila(ev.start)), "purple"));
    setMonthDots(dots);
  }, []);

  const loadDailyLog = useCallback(async () => {
    await mitSaves.current;
    const version = logVersion.current;
    const today = isoDate(getManilaDate());
    const [mitColumns, mitDone, mitMeta, tasksCol] = await Promise.all([
      dailyLogsHasColumns("mit_1,mit_2,mit_3"),
      dailyLogsHasColumns("mit_1_done,mit_2_done,mit_3_done"),
      dailyLogsHasColumns("mit_meta"),
      dailyLogsHasColumns("tasks"),
    ]);
    schema.current = { mitColumns, mitDone, mitMeta, tasks: tasksCol };
    if (!mitDone) console.warn("[Home] daily_logs has no mit_N_done columns — MIT cross-outs won't persist until migration 0011 runs.");
    if (!mitMeta) console.warn("[Home] daily_logs has no mit_meta column — MIT properties won't persist until migration 0012 runs.");
    if (!mitColumns) console.warn("[Home] daily_logs has no mit_1/mit_2/mit_3 columns — using the mits jsonb array.");

    const response = await supabase.from("daily_logs").select("*").eq("log_date", today).maybeSingle();
    console.log("Loaded MITs from daily_logs:", response);
    const { data: row, error } = response;
    if (error) console.warn("[Home] daily_logs read failed:", error.message);
    const isLabel = (v) => typeof v === "string" && v.trim() !== "";
    const slots = mitColumns
      ? [1, 2, 3].map((n) => ({
          label: row?.[`mit_${n}`],
          state: { done: Boolean(row?.[`mit_${n}_done`]), meta: row?.mit_meta?.[n] ?? {} },
        }))
      : (row?.mits ?? []).map((label) => ({ label, state: EMPTY_MIT_STATE }));
    const loaded = slots.filter((s) => isLabel(s.label)).slice(0, 3);
    if (version !== logVersion.current) return;
    savedMitCount.current = loaded.length;
    setMits(loaded.map((s) => s.label));
    setMitState(loaded.map((s) => s.state));
    setLogTasks(
      Array.isArray(row?.tasks) ? row.tasks.filter((t) => t && typeof t.text === "string" && t.text.trim()) : []
    );
  }, []);

  const loadGrowth = useCallback(async () => {
    const [xh, br, lt, okrs] = await Promise.all([
      supabase.from("companies").select("*").eq("crosshairs_active", true),
      supabase.from("brewing_items").select("*"),
      supabase.from("learning_topics").select("*").eq("status", "active").order("updated_at", { ascending: false }).limit(1).maybeSingle(),
      supabase.from("okrs").select("*"),
    ]);
    [xh, br, lt, okrs].forEach((r) => r.error && console.warn("[Home] growth query failed:", r.error.message));
    setTargets(
      [...(xh.data ?? [])].sort((a, b) => {
        const d = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9);
        if (d) return d;
        return (a.last_touchpoint_date ?? "").localeCompare(b.last_touchpoint_date ?? "");
      })
    );
    setBrewing([...(br.data ?? [])].sort((a, b) => (BREWING_RANK[a.status] ?? 9) - (BREWING_RANK[b.status] ?? 9)));
    setTopic(lt.data ?? null);
    setSeoOkr((okrs.data ?? []).find((o) => /seo/i.test(o.title ?? o.objective ?? "")) ?? null);
  }, []);

  // GET /rest/v1/work_items?status=in.(open,in_progress)&type=eq.task&order=created_at.asc&limit=500
  const loadWorkItems = useCallback(async () => {
    const [open, closed] = await Promise.all([
      supabase
        .from("work_items")
        .select(WORK_ITEM_COLUMNS)
        .in("status", ["open", "in_progress"])
        .eq("type", "task")
        .order("created_at", { ascending: true })
        .limit(HITLIST_MAX),
      supabase
        .from("work_items")
        .select("id, title, created_at, clickup_task_id")
        .in("status", ["done", "dropped", "archived"])
        .eq("type", "task")
        .order("updated_at", { ascending: false })
        .limit(HITLIST_MAX),
    ]);
    if (open.error || closed.error) {
      console.warn("[Home] work_items hitlist failed:", (open.error ?? closed.error).message);
      return;
    }
    setClosedTasks(
      (closed.data ?? []).map((w) => ({ workItemId: w.id, clickupId: w.clickup_task_id, title: w.title, createdAt: w.created_at }))
    );
    setMcTasks(
      (open.data ?? []).map((w) => ({
        id: `mc-${w.id}`,
        workItemId: w.id,
        clickupId: w.clickup_task_id,
        label: w.title,
        age: Math.max(0, Math.floor((Date.now() - new Date(w.created_at).getTime()) / 86400000)) || 0,
        source: "mc",
        row: w,
      }))
    );
  }, []);

  const loadHitlist = useCallback(async () => {
    const loadClickUp = async () => {
      try {
        const tasks = await fetchAdminBacklogTasks();
        setHitlistError(null);
        setHitlist(
          tasks.map((t) => ({
            id: t.id,
            label: t.name,
            age: t.daysSinceActivity ?? 0,
            source: "clickup",
            clickup: { url: t.url, dueDate: t.dueDate, priority: t.priority },
          }))
        );
      } catch (e) {
        console.warn("[Home] ClickUp hitlist failed:", e.message);
        setHitlistError(e.message);
      }
    };
    await Promise.allSettled([loadClickUp(), loadWorkItems()]);
    setHitlistSyncedAt(new Date());
  }, [loadWorkItems]);

  // Re-fetch both hitlist sources every 5 minutes.
  useEffect(() => {
    const id = setInterval(() => {
      loadHitlist();
      loadPulse();
      loadCommand();
      loadDailyLog();
    }, 5 * 60 * 1000);
    return () => clearInterval(id);
  }, [loadHitlist, loadPulse, loadCommand, loadDailyLog]);

  // Coming back to the tab (say, from ClickUp) shows what changed meanwhile.
  const focusedAt = useRef(0);
  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState !== "visible" || Date.now() - focusedAt.current < 15000) return;
      focusedAt.current = Date.now();
      loadHitlist();
      loadPulse();
      loadCommand();
      loadDailyLog();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [loadHitlist, loadPulse, loadCommand, loadDailyLog]);

  // Areas → projects → missions for the task panel (live tables, migration 0017).
  const { panel: hierarchy, reload: reloadHierarchy, areas, projects, missions } = useHierarchy();
  const hierarchyNames = useMemo(() => {
    const name = (list) => (id) => list.find((x) => x.id === id)?.name ?? "";
    return { area: name(areas), project: name(projects), mission: name(missions) };
  }, [areas, projects, missions]);

  const loadModule = useCallback(async () => {
    try {
      setLearnModule(await fetchTodayModule());
    } catch (e) {
      console.warn("[Home] generate-learning-module unavailable — using learning_topics:", e.message);
      setLearnModule(null);
    }
  }, []);

  const loadAll = useCallback(async () => {
    setSyncing(true);
    await Promise.allSettled([loadPulse(), loadCommand(), loadWeek(), loadDailyLog(), loadGrowth(), loadHitlist(), reloadHierarchy(), loadModule()]);
    setSyncing(false);
  }, [loadPulse, loadCommand, loadWeek, loadDailyLog, loadGrowth, loadHitlist, reloadHierarchy, loadModule]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Navigating weeks reloads just the weekly plan (loadAll covers the first load).
  const loadedOffset = useRef(0);
  useEffect(() => {
    if (loadedOffset.current === dayOffset) return;
    loadedOffset.current = dayOffset;
    setWeekEvents({});
    loadWeek();
  }, [dayOffset, loadWeek]);

  useEffect(() => {
    loadMonth(calMonth);
  }, [calMonth, loadMonth]);

  // ---- Writers ------------------------------------------------------------------
  // next: MIT labels in order. nextState: matching [{ done, meta }]; when
  // omitted, each label keeps the state it already had, so done flags and
  // properties follow a MIT when the list is reordered or compacted.
  const saveMits = useCallback(async (next, nextState) => {
    const today = isoDate(getManilaDate());
    const { mitDone, mitMeta } = schema.current;
    let payload;
    if (schema.current.mitColumns) {
      payload = { log_date: today };
      next.forEach((label, i) => {
        if (!label) return;
        payload[`mit_${i + 1}`] = label;
        if (mitDone) payload[`mit_${i + 1}_done`] = Boolean(nextState[i]?.done);
      });
      // Slots that held a MIT at the last save and are now empty must be
      // cleared explicitly, or a merge upsert leaves the deleted MIT in place.
      for (let i = next.length; i < savedMitCount.current; i++) {
        payload[`mit_${i + 1}`] = null;
        if (mitDone) payload[`mit_${i + 1}_done`] = false;
      }
      if (mitMeta) payload.mit_meta = Object.fromEntries(next.map((_, i) => [i + 1, nextState[i]?.meta ?? {}]));
    } else {
      payload = { log_date: today, mits: next };
    }
    console.log("Saving MITs to daily_logs:", JSON.stringify(payload));
    // Direct PostgREST call so the Prefer header is exactly
    // resolution=merge-duplicates,return=minimal (supabase-js omits return=minimal).
    const { data: auth } = await supabase.auth.getSession();
    const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
    const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/rest/v1/daily_logs?on_conflict=log_date`, {
      method: "POST",
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${auth.session?.access_token ?? anonKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) console.warn("[Home] saving MITs to daily_logs failed:", res.status, await res.text());
    else savedMitCount.current = next.length;
    return res.ok;
  }, []);

  // Pushes today's MITs and keeps the ClickUp ids that come back.
  const syncMits = useCallback(async (date, keys) => {
    const results = (await pushMits(date, keys)).filter((r) => r.clickup_task_id);
    if (!results.length) return;
    results.forEach((r) => {
      mitLinks.current[r.key] = { clickup_task_id: r.clickup_task_id, clickup_url: r.clickup_url };
    });
    const linked = mitStateRef.current.map((st) => {
      const link = mitLinks.current[st.meta?.clickup_key];
      return link ? { ...st, meta: { ...st.meta, ...link } } : st;
    });
    mitStateRef.current = linked;
    setMitState(linked);
  }, []);

  const persistMits = useCallback(
    (next, nextStateArg) => {
      const byLabel = new Map(mitsRef.current.map((l, i) => [l, mitStateRef.current[i]]));
      // Each MIT carries a key, so its ClickUp link follows it between slots.
      const nextState = (nextStateArg ?? next.map((l) => byLabel.get(l) ?? EMPTY_MIT_STATE)).map((st) =>
        st.meta?.clickup_key ? st : { ...st, meta: { ...st.meta, clickup_key: crypto.randomUUID() } }
      );
      mitsRef.current = next;
      mitStateRef.current = nextState;
      logVersion.current += 1;
      setMits(next);
      setMitState(nextState);
      const date = isoDate(getManilaDate());
      const saved = mitSaves.current
        .then(() => saveMits(next, nextState))
        .catch((e) => console.warn("[Home] saving MITs to daily_logs failed:", e.message));
      mitSaves.current = saved;
      mitPushes.current = mitPushes.current
        .then(async () => {
          if (await saved) await syncMits(date, nextState.slice(0, next.length).map((st) => st.meta.clickup_key));
        })
        .catch((e) => console.warn("[Home] MIT sync failed:", e.message));
      return saved;
    },
    [saveMits, syncMits]
  );

  // Tasks typed on this page: saved as today's daily_logs.tasks
  // [{ id, text, done, createdAt }] (migration 0015).
  const persistLogTasks = useCallback(async (next) => {
    logTasksRef.current = next;
    logVersion.current += 1;
    setLogTasks(next);
    if (!schema.current.tasks) {
      console.warn("[Home] daily_logs has no tasks column — hitlist task kept in local state only.");
      return null;
    }
    const { error } = await supabase
      .from("daily_logs")
      .upsert({ log_date: isoDate(getManilaDate()), tasks: next }, { onConflict: "log_date" });
    if (error) console.warn("[Home] saving hitlist tasks to daily_logs failed:", error.message);
    return error ?? null;
  }, []);

  const addToHitlist = useCallback(
    async (label, extra = {}) => {
      const localId = `local-${Date.now()}`;
      persistLogTasks([{ id: localId, text: label, done: false, createdAt: new Date().toISOString() }, ...logTasksRef.current]);
      const { data: area } = await supabase.from("areas").select("id").eq("name", "Systems").maybeSingle();
      const { data, error } = await supabase
        .from("work_items")
        .insert({ title: label, type: "task", status: "open", area_id: area?.id ?? null, ...extra })
        .select("id")
        .single();
      if (error) {
        console.warn("[Home] work_items unavailable — hitlist task kept in local state only:", error.message);
        return;
      }
      persistLogTasks(logTasksRef.current.map((t) => (t.id === localId ? { ...t, work_item_id: data.id } : t)));
      loadWorkItems();
      pushWorkItems([data.id]).then(loadWorkItems);
    },
    [persistLogTasks, loadWorkItems]
  );

  // A MIT demoted to the Hitlist keeps its ClickUp task.
  const demoteMit = useCallback(
    async (label, state, pushed) => {
      await pushed; // a MIT added a moment ago may still be getting its id
      const meta = { ...state?.meta, ...mitLinks.current[state?.meta?.clickup_key] };
      const find = async (column, value) =>
        value ? (await supabase.from("work_items").select("id").eq(column, value).maybeSingle()).data : null;
      const existing = (await find("id", meta.work_item_id)) ?? (await find("clickup_task_id", meta.clickup_task_id));
      if (existing) {
        const { error } = await supabase.from("work_items").update({ title: label, status: "open" }).eq("id", existing.id);
        if (error) console.warn("[Home] reopening the demoted task failed:", error.message);
        await loadWorkItems();
        pushWorkItems([existing.id]).then(loadWorkItems);
        return;
      }
      const time = meta.due_time || meta.time || null;
      await addToHitlist(
        label,
        dropEmpty({
          notes: meta.notes,
          priority: meta.priority,
          due_date: meta.due_date || (time ? isoDate(getManilaDate()) : null),
          due_time: time,
          clickup_task_id: meta.clickup_task_id,
          clickup_url: meta.clickup_url,
          clickup_adopted: meta.clickup_adopted,
        })
      );
    },
    [addToHitlist, loadWorkItems]
  );

  // Hitlist as shown: ClickUp tasks, Mission Control work_items and today's typed
  // tasks, matched by ClickUp id (lib/hitlistMerge.js), stalest first.
  const [hitlistExits, setHitlistExits] = useState([]);
  const hitlistMerged = useMemo(
    () =>
      mergeHitlist({
        clickup: hitlist,
        mc: mcTasks,
        closed: closedTasks,
        logTasks,
        mits: mitState.map((st) => ({ clickupId: st.meta?.clickup_task_id, workItemId: st.meta?.work_item_id })),
      }),
    [hitlist, mcTasks, closedTasks, logTasks, mitState]
  );
  // Rows being closed, fading out or restored by Undo, on top of the merge.
  const hitlistView = useMemo(() => applyExits(hitlistMerged, hitlistExits), [hitlistMerged, hitlistExits]);

  // ---- Cross-out (double click) --------------------------------------------------------
  const clickOrDouble = useClickOrDouble();

  const toggleMitDone = (i) => {
    const nextState = mitStateRef.current.map((st, j) =>
      j === i ? { done: !st.done, meta: { ...st.meta, status: !st.done ? "Done" : "Open" } } : st
    );
    persistMits(mitsRef.current, nextState);
  };
  // Saves (or, with null, clears) a MIT's time, merged into its mit_meta entry.
  // The time rides in the slot's state, so it moves with the MIT like done does.
  const setMitTime = (i, time) => {
    const nextState = mitStateRef.current.map((st, j) => {
      if (j !== i) return st;
      const { time: _old, ...rest } = st.meta ?? {};
      return { ...st, meta: time ? { ...rest, time } : rest };
    });
    persistMits(mitsRef.current, nextState);
  };
  const [timeEdit, setTimeEdit] = useState(null);
  // Display order: timed MITs by time, then untimed in their original order.
  // The numbered circle keeps showing the slot (index + 1), not the position.
  const mitOrder = mits
    .map((_, i) => i)
    .sort((a, b) => {
      const ta = mitTime(mitState[a]);
      const tb = mitTime(mitState[b]);
      if (ta && tb) return ta.localeCompare(tb) || a - b;
      return ta ? -1 : tb ? 1 : a - b;
    });
  const setWeeklyDoneFor = (ds, label, done) => {
    setWeeklyDone((prev) => {
      const day = { ...(prev[ds] ?? {}) };
      if (done) day[label] = true;
      else delete day[label];
      const next = { ...prev, [ds]: day };
      if (!Object.keys(day).length) delete next[ds];
      writeJson(WEEKLY_DONE_KEY, next);
      return next;
    });
  };
  const isWeeklyDone = (ds, label) => Boolean(weeklyDone[ds]?.[label]);

  // ---- Task properties panel ---------------------------------------------------------
  const [panelTask, setPanelTask] = useState(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const closePanel = useCallback(() => setPanelOpen(false), []);
  const openPanel = (task) => {
    setPanelTask({ uid: `${task.kind}:${Date.now()}`, canDelete: true, ...task });
    setPanelOpen(true);
  };

  const openMitPanel = (i) => {
    const st = mitState[i] ?? EMPTY_MIT_STATE;
    openPanel({
      kind: "mit",
      index: i,
      title: mits[i],
      source: `MIT ${i + 1} · saved to today's daily log`,
      fields: { ...pickFields(st.meta), status: st.meta.status ?? (st.done ? "Done" : "Open") },
    });
  };
  const openWeekPanel = (ds, chip, idx) => {
    const done = isWeeklyDone(ds, chip.l);
    const props = loadTaskProps(chip.l);
    openPanel({
      kind: "week",
      ds,
      idx,
      chip,
      title: chip.l,
      source: `Weekly plan · ${ds}`,
      fields: { ...pickFields(props), status: props.status ?? (done ? "Done" : "Open") },
      canDelete: Boolean(chip.local),
      deleteNote: chip.local ? null : "This chip comes from Supabase or Google Calendar — remove it at its source.",
    });
  };
  const openHitlistPanel = (t) => {
    const meta = hitlistMeta[t.id] ?? {};
    const stored = storedFields(t, hierarchyNames);
    openPanel({
      kind: "hitlist",
      id: t.id,
      local: t.local,
      workItemId: t.workItemId,
      clickupId: t.clickupId,
      clickupUrl: t.row?.clickup_url ?? t.clickup?.url,
      title: meta.label ?? t.label,
      source: t.local
        ? "Hitlist · added here"
        : t.source === "mc"
          ? "Hitlist · Mission Control task"
          : t.workItemId
            ? "Hitlist · Mission Control task in ClickUp"
            : "Hitlist · ClickUp task",
      fields: { ...pickFields(meta.props), status: meta.props?.status ?? (meta.done ? "Done" : "Open"), ...stored },
      canDelete: Boolean(t.local),
      deleteNote: t.local ? null : t.workItemId ? "Mission Control tasks are removed in Planning." : "ClickUp tasks are removed in ClickUp.",
    });
  };
  const openCrosshairsPanel = (t) => {
    const extra = loadTaskProps(`crosshairs:${t.id}`);
    openPanel({
      kind: "crosshairs",
      id: t.id,
      title: t.name,
      source: "Crosshairs target",
      fields: { ...pickFields(extra), priority: t.priority, notes: t.notes ?? "" },
      priorityOptions: ["Hot", "Medium", "Low", "Nurturing"],
      confirmDelete: true,
    });
  };
  const openBrewingPanel = (b) => {
    const extra = loadTaskProps(`brewing:${b.id}`);
    openPanel({
      kind: "brewing",
      id: b.id,
      title: b.name,
      source: "Brewing item",
      fields: { ...pickFields(extra), status: b.status, notes: b.notes ?? "" },
      // brewing_items.status is limited to these by a check constraint.
      statusOptions: ["Active", "Planning", "Draft", "Scheduled", "Idea"],
      confirmDelete: true,
    });
  };

  const [calToast, setCalToast] = useState(null);
  const calToastTimer = useRef(null);
  const showCalToast = (msg, ok = true) => {
    setCalToast({ msg, ok });
    clearTimeout(calToastTimer.current);
    calToastTimer.current = setTimeout(() => setCalToast(null), 5000);
  };
  useEffect(() => () => clearTimeout(calToastTimer.current), []);

  // ---- Hitlist quick actions: Done and Archive ----------------------------------
  const [hitlistToasts, setHitlistToasts] = useState([]);
  const [overActs, setOverActs] = useState(null); // row whose buttons the pointer is on
  const quickBusy = useRef(new Set());
  const quickSeq = useRef(0);
  const quickDeps = useMemo(
    () => ({
      findRows: async ({ workItemIds, clickupId }) => {
        const read = (column, value) => supabase.from("work_items").select("id, status, clickup_task_id").eq(column, value);
        const found = await Promise.all([
          ...workItemIds.map((id) => read("id", id)),
          ...(clickupId ? [read("clickup_task_id", clickupId)] : []),
        ]);
        const failed = found.find((r) => r.error);
        if (failed) throw new Error(failed.error.message);
        return [...new Map(found.flatMap((r) => r.data ?? []).map((r) => [r.id, r])).values()];
      },
      clickup: updateClickUpTask,
      setRow: async (id, status) => {
        const { error } = await supabase.rpc("set_work_item_state", { p_id: id, p_status: status });
        if (error) throw new Error(error.message);
      },
      logTasks: () => logTasksRef.current,
      saveLogTasks: async (next) => {
        const error = await persistLogTasks(next);
        if (error) throw new Error(error.message);
      },
    }),
    [persistLogTasks]
  );
  const setExitPhase = (key, phase) => setHitlistExits((xs) => xs.map((x) => (x.key === key ? { ...x, phase } : x)));
  const dropExit = (key) => setHitlistExits((xs) => xs.filter((x) => x.key !== key));
  const dropToast = (key) => setHitlistToasts((ts) => ts.filter((x) => x.key !== key));
  const quickAction = async (t, kind) => {
    if (quickBusy.current.has(t.id)) return;
    quickBusy.current.add(t.id);
    const key = ++quickSeq.current;
    const index = Math.max(0, hitlistView.findIndex((x) => x.id === t.id));
    setHitlistExits((xs) => [...xs, { key, item: t, index, phase: "leaving" }]);
    const fade = new Promise((r) => setTimeout(r, 200)).then(() => setExitPhase(key, "gone"));
    let undo;
    try {
      undo = await closeTask(quickDeps, t, kind);
    } catch (e) {
      console.warn("[Home] hitlist quick action failed:", e.message);
      dropExit(key);
      setHitlistToasts((ts) => [...ts, { key, text: "Could not update ClickUp, task restored", bad: true }]);
      setTimeout(() => dropToast(key), 5000);
      quickBusy.current.delete(t.id);
      return;
    }
    await fade;
    let settled = false;
    const finish = async () => {
      if (settled) return;
      settled = true;
      dropToast(key);
      await loadHitlist();
      dropExit(key);
      quickBusy.current.delete(t.id);
    };
    const timer = setTimeout(finish, 8000);
    const onUndo = async () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      dropToast(key);
      setExitPhase(key, "restored");
      try {
        await undo();
        await loadHitlist();
        dropExit(key);
      } catch (e) {
        console.warn("[Home] undo failed:", e.message);
        setExitPhase(key, "gone");
        const bad = { key: `${key}-undo`, text: "Could not undo, the task is still closed", bad: true };
        setHitlistToasts((ts) => [...ts, bad]);
        setTimeout(() => dropToast(bad.key), 5000);
      }
      quickBusy.current.delete(t.id);
    };
    setHitlistToasts((ts) => [...ts, { key, text: kind === "done" ? "Marked done" : "Archived", onUndo }]);
  };

  // ---- Last week's unfinished chips (Mon–Wed prompt) ---------------------------------
  // { sunISO, labels } while the banner is showing, else null.
  const [carryover, setCarryover] = useState(null);
  useEffect(() => {
    if (!user) return;
    const today = getManilaDate();
    if (today.getDay() < 1 || today.getDay() > 3) return;
    const lastDays = getWeekDates(-7).map(isoDate);
    const [sunISO, satISO] = [lastDays[0], lastDays[6]];
    if (readSession(CAROVER_KEY(sunISO))) return;
    const done = readJson(WEEKLY_DONE_KEY);
    const labels = [];
    Object.entries(loadWeeklyDrops()).forEach(([ds, chips]) => {
      if (ds < sunISO || ds > satISO) return;
      chips.forEach((c) => {
        if (!done[ds]?.[c.l] && !labels.includes(c.l)) labels.push(c.l);
      });
    });
    if (labels.length) setCarryover({ sunISO, labels });
  }, [user]);
  const dismissCarryover = () => {
    if (carryover) writeSession(CAROVER_KEY(carryover.sunISO), "true");
    setCarryover(null);
  };
  const sendCarryoverToHitlist = async () => {
    const { sunISO, labels } = carryover;
    const { data: area } = await supabase.from("areas").select("id").eq("name", "Systems").maybeSingle();
    const { data: added, error } = await supabase
      .from("work_items")
      .insert(labels.map((title) => ({ title, status: "open", type: "task", area_id: area?.id ?? null })))
      .select("id");
    if (error) {
      console.warn("[Home] moving last week's tasks to work_items failed:", error.message);
      showCalToast(`Couldn't move tasks to Hitlist: ${error.message}`, false);
      return;
    }
    // Drop the moved chips (only unfinished ones were listed) from last week's days.
    const lastDays = getWeekDates(-7).map(isoDate);
    const drops = loadWeeklyDrops();
    lastDays.forEach((ds) => {
      if (drops[ds]) drops[ds] = drops[ds].filter((c) => !labels.includes(c.l));
    });
    writeWeeklyDrops(drops);
    dismissCarryover();
    loadHitlist();
    pushWorkItems((added ?? []).map((w) => w.id)).then(loadWorkItems);
    showCalToast(`${labels.length} task${labels.length === 1 ? "" : "s"} moved to Hitlist`);
  };

  const savePanel = async ({ title, fields }) => {
    const t = panelTask;
    const done = fields.status === "Done";
    const { status, notes, priority, ...rest } = fields;
    if (t.kind === "mit") {
      const next = mitsRef.current.map((l, i) => (i === t.index ? title : l));
      const nextState = mitStateRef.current.map((st, i) => (i === t.index ? { done, meta: { ...st.meta, ...fields } } : st));
      await persistMits(next, nextState);
    } else if (t.kind === "week") {
      const rename = (l) => (l === t.chip.l ? title : l);
      setWeekEvents((prev) => ({
        ...prev,
        [t.ds]: (prev[t.ds] ?? []).map((c, i) => (i === t.idx ? { ...c, l: title } : c)),
      }));
      if (t.chip.local) {
        const drops = readJson(WEEKLY_DROPS_KEY);
        if (Array.isArray(drops[t.ds])) {
          drops[t.ds] = drops[t.ds].map((d) => (typeof d === "string" ? { t: "adm", l: rename(d) } : { ...d, l: rename(d.l) }));
          writeJson(WEEKLY_DROPS_KEY, drops);
        }
      }
      if (title !== t.chip.l) setWeeklyDoneFor(t.ds, t.chip.l, false);
      setWeeklyDoneFor(t.ds, title, done);
      saveTaskProps(title, fields, t.chip.l);
    } else if (t.kind === "hitlist") {
      setHitlistMeta((prev) => ({ ...prev, [t.id]: { label: title, done, props: fields } }));
      if (t.local && title !== t.title) {
        persistLogTasks(logTasksRef.current.map((x) => (x.id === t.id ? { ...x, text: title } : x)));
      }
      // Mirror to work_items: the row behind this entry (by id, then ClickUp id,
      // then title for entries with neither), else a new one.
      const row = {
        title,
        type: "task",
        status: status.toLowerCase().replace(/ /g, "_"),
        notes: notes || null,
        priority,
        due_date: fields.due_date || null,
        due_time: fields.due_time || null,
        area_id: hierarchy.ids.area(fields.area),
        project_id: hierarchy.ids.project(fields.project),
        mission_id: hierarchy.ids.mission(fields.mission),
      };
      let existing = { data: t.workItemId ? { id: t.workItemId } : null, error: null };
      if (!existing.data) {
        const query = supabase.from("work_items").select("id");
        existing = await (t.clickupId ? query.eq("clickup_task_id", t.clickupId) : query.eq("title", t.title).is("clickup_task_id", null))
          .limit(1)
          .maybeSingle();
      }
      const link = t.clickupId ? { clickup_task_id: t.clickupId, clickup_url: t.clickupUrl ?? null, clickup_adopted: true } : {};
      const res = existing.data
        ? await supabase.from("work_items").update(row).eq("id", existing.data.id).select("id").single()
        : await supabase.from("work_items").insert({ ...row, ...link }).select("id").single();
      if (existing.error || res.error) {
        console.warn("[Home] saving hitlist task to work_items failed:", (existing.error ?? res.error).message);
      } else {
        await loadWorkItems();
        pushWorkItems([res.data.id]).then(loadWorkItems);
      }
    } else if (t.kind === "crosshairs") {
      const { error } = await supabase.from("companies").update({ name: title, priority, notes: notes || null }).eq("id", t.id);
      if (error) console.warn("[Home] updating crosshairs company failed:", error.message);
      else setTargets((prev) => prev.map((x) => (x.id === t.id ? { ...x, name: title, priority, notes } : x)));
      saveTaskProps(`crosshairs:${t.id}`, rest);
    } else if (t.kind === "brewing") {
      const { error } = await supabase.from("brewing_items").update({ name: title, status, notes: notes || null }).eq("id", t.id);
      if (error) console.warn("[Home] updating brewing item failed:", error.message);
      else setBrewing((prev) => prev.map((x) => (x.id === t.id ? { ...x, name: title, status, notes } : x)));
      saveTaskProps(`brewing:${t.id}`, { ...rest, priority });
    }
    // Due date → a chip on that day this week, or a blue dot on the month calendar.
    const oldLabel = t.kind === "week" ? t.chip.l : t.title;
    applyDueDate(title, fields.due_date, oldLabel);
    closePanel();
    // A due date + time also goes on the calendar (30-minute popup alert → iPhone).
    const pushed = await pushDueEventIfChanged({ title, fields, before: { title: t.title, fields: t.fields } });
    if (pushed) showCalToast(pushed.ok ? `Calendar alert set for ${fields.due_date} ${fields.due_time}` : `Calendar alert failed: ${pushed.error}`, pushed.ok);
  };

  const deletePanelTask = async () => {
    const t = panelTask;
    if (t.kind === "mit") {
      persistMits(mitsRef.current.filter((_, i) => i !== t.index));
    } else if (t.kind === "week") {
      setWeekEvents((prev) => ({ ...prev, [t.ds]: (prev[t.ds] ?? []).filter((_, i) => i !== t.idx) }));
      const drops = readJson(WEEKLY_DROPS_KEY);
      if (Array.isArray(drops[t.ds])) {
        const at = drops[t.ds].findIndex((d) => (typeof d === "string" ? d : d?.l) === t.chip.l);
        if (at > -1) drops[t.ds].splice(at, 1);
        if (!drops[t.ds].length) delete drops[t.ds];
        writeJson(WEEKLY_DROPS_KEY, drops);
      }
      setWeeklyDoneFor(t.ds, t.chip.l, false);
      deleteTaskProps(t.chip.l);
    } else if (t.kind === "hitlist") {
      persistLogTasks(logTasksRef.current.filter((x) => x.id !== t.id));
    } else if (t.kind === "crosshairs") {
      // The company itself stays in the directory; it just leaves Crosshairs.
      const { error } = await supabase.from("companies").update({ crosshairs_active: false }).eq("id", t.id);
      if (error) console.warn("[Home] removing company from Crosshairs failed:", error.message);
      else setTargets((prev) => prev.filter((x) => x.id !== t.id));
    } else if (t.kind === "brewing") {
      const { error } = await supabase.from("brewing_items").delete().eq("id", t.id);
      if (error) console.warn("[Home] deleting brewing item failed:", error.message);
      else setBrewing((prev) => prev.filter((x) => x.id !== t.id));
    }
    closePanel();
  };

  // ---- Crosshairs daily pick --------------------------------------------------
  // Hot targets rotate by day of year; with no Hot targets, Medium ones do.
  const featuredTarget = useMemo(() => {
    const hot = targets.filter((t) => t.priority === "Hot");
    const pool = hot.length ? hot : targets.filter((t) => t.priority === "Medium");
    if (!pool.length) return null;
    return pool[dayOfYear(getManilaDate()) % pool.length];
  }, [targets]);
  const [touchOpen, setTouchOpen] = useState(false);
  const [touchNote, setTouchNote] = useState("");
  const [touchSaving, setTouchSaving] = useState(false);
  const [touchLogged, setTouchLogged] = useState(false);
  const saveTouchpoint = async () => {
    const t = featuredTarget;
    if (!t) return;
    setTouchSaving(true);
    let today;
    try {
      today = await logHomeTouchpoint(t.id, touchNote.trim());
    } catch (e) {
      console.warn("[Home] logging touchpoint failed:", e.message);
      setTouchSaving(false);
      return;
    }
    setTouchSaving(false);
    setTargets((prev) => prev.map((x) => (x.id === t.id ? { ...x, last_touchpoint_date: today } : x)));
    setTouchNote("");
    setTouchOpen(false);
    setTouchLogged(true);
  };

  // ---- Pending invoices drawer ---------------------------------------------------
  const [payOpen, setPayOpen] = useState(false);
  const [payInvoices, setPayInvoices] = useState(null);
  const [payFading, setPayFading] = useState({});
  const openPayDrawer = async () => {
    setPayOpen(true);
    setPayInvoices(null);
    const { data, error } = await supabase
      .from("invoices")
      .select("id, invoice_number, amount, due_date, status, clients(name)")
      .neq("status", "paid")
      .not("status", "is", null)
      .order("due_date", { ascending: true, nullsFirst: false });
    if (error) console.warn("[Home] loading invoices failed:", error.message);
    setPayInvoices(data ?? []);
  };
  useEffect(() => {
    if (!payOpen) return;
    const onKey = (e) => e.key === "Escape" && setPayOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [payOpen]);
  const markPaid = async (inv) => {
    const { error } = await supabase
      .from("invoices")
      .update({ status: "paid", paid_date: isoDate(getManilaDate()) })
      .eq("id", inv.id);
    if (error) {
      console.warn("[Home] marking invoice paid failed:", error.message);
      return;
    }
    setPayFading((f) => ({ ...f, [inv.id]: true }));
    loadPulse();
    setTimeout(() => setPayInvoices((list) => (list ?? []).filter((x) => x.id !== inv.id)), 300);
  };
  const payTotal = (payInvoices ?? []).filter((i) => !payFading[i.id]).reduce((sum, i) => sum + Number(i.amount ?? 0), 0);

  // ---- Morning ritual ---------------------------------------------------------
  const dismissRitual = () => {
    try {
      sessionStorage.setItem(RITUAL_KEY, "1");
    } catch {
      /* ignore */
    }
    setShowRitual(false);
  };
  const completeRitual = async ({ feeling, energy, gratitude }) => {
    dismissRitual();
    try {
      await checkIn.submit({
        energyLevel: energy == null ? null : energy + 1,
        feeling,
        gratitude: gratitude.trim() || null,
        mits: schema.current.mitColumns ? checkIn.todayLog?.mits ?? [] : mits,
      });
    } catch (e) {
      console.warn("[Home] saving ritual to daily_logs failed:", e.message);
    }
  };

  // ---- New task bar ---------------------------------------------------------------
  const [newTask, setNewTask] = useState("");
  const addNewTask = () => {
    const v = newTask.trim();
    if (!v) return;
    if (mits.length < 3) persistMits([...mits, v]);
    else addToHitlist(v);
    setNewTask("");
  };

  // ---- Weekly plan ------------------------------------------------------------------
  const [dragOverDay, setDragOverDay] = useState(null);
  const [weekOrder, setWeekOrder] = useState(loadWeeklyOrder);
  // The chip being dragged inside the weekly grid ({ ds, idx, label }); dataTransfer
  // can't be read during dragover, so same-day reorders are detected from this.
  const draggedChip = useRef(null);
  const [draggingChip, setDraggingChip] = useState(null); // { ds, idx } while a chip drag is live
  // Insertion line shown while reordering: { ds, idx, pos: "before" | "after" }.
  const [insertAt, setInsertAt] = useState(null);
  // Current Manila time beside today's date, refreshed every minute.
  const [nowHM, setNowHM] = useState(() => manilaHM(new Date()));
  useEffect(() => {
    const id = setInterval(() => setNowHM(manilaHM(new Date())), 60000);
    return () => clearInterval(id);
  }, []);

  const weekDays = getWeekDates(dayOffset);
  const weekLabel = `${pad(weekDays[0].getDate())} ${MONTHS[weekDays[0].getMonth()]} - ${pad(weekDays[6].getDate())} ${MONTHS[weekDays[6].getMonth()]}`;
  const canGoBack = dayOffset > MIN_DAY_OFFSET;
  const canGoForward = dayOffset < MAX_DAY_OFFSET;
  const shiftDays = (delta) => setDayOffset((o) => Math.min(MAX_DAY_OFFSET, Math.max(MIN_DAY_OFFSET, o + delta)));

  // Swipe left → 2 days later, right → 2 days earlier (touch screens).
  const [hasSwipedWeek, setHasSwipedWeek] = useState(() => readSession(SWIPED_KEY) === "1");
  const swipeStart = useRef(null);
  const onWeekTouchStart = (e) => {
    const t = e.touches[0];
    swipeStart.current = { x: t.clientX, y: t.clientY, scroll: e.currentTarget.querySelector(".week-scroll")?.scrollLeft ?? 0 };
  };
  const onWeekTouchEnd = (e) => {
    const start = swipeStart.current;
    swipeStart.current = null;
    if (!start) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    // Vertical page scrolls and horizontal scrolling of the day grid aren't swipes.
    if (Math.abs(t.clientY - start.y) > Math.abs(dx)) return;
    if ((e.currentTarget.querySelector(".week-scroll")?.scrollLeft ?? 0) !== start.scroll) return;
    if (dx < -SWIPE_MIN_PX && canGoForward) shiftDays(DAY_STEP);
    else if (dx > SWIPE_MIN_PX && canGoBack) shiftDays(-DAY_STEP);
    else return;
    setHasSwipedWeek(true);
    writeSession(SWIPED_KEY, "1");
  };
  const dropOnDay = async (e, ds) => {
    e.preventDefault();
    setDragOverDay(null);
    const weekChip = e.dataTransfer.getData("week-chip");
    if (weekChip) {
      try {
        const { ds: fromDs, idx } = JSON.parse(weekChip);
        moveChip(fromDs, idx, ds);
      } catch {
        /* malformed drag data — ignore */
      }
      return;
    }
    const lb = e.dataTransfer.getData("text/plain");
    console.log(`Weekly plan drop on ${ds}: ${lb}`);
    if (!lb || !lb.trim()) return;
    placeChipOnDay(lb, ds, { saveLocally: false });
    // A MIT scheduled onto a day leaves the MIT list, so it can't come back
    // on the next load as both a MIT and a chip. persistMits() compacts the
    // list and nulls the freed mit_N column in today's daily_logs row.
    if (mits.includes(lb)) persistMits(mits.filter((m) => m !== lb));
    // Push to Google Calendar as 15:00–15:30 Manila; the next load shows it
    // as a meeting chip. Only an unexpired token counts as connected; nothing
    // here may open Google's sign-in popup.
    let pushed = false;
    if (!isGoogleCalendarConfigured() || !getAccessToken()) {
      console.log("Google Calendar not connected, falling back to localStorage for weekly plan drop");
    } else {
      try {
        const res = await createEvent({
          title: lb,
          start: manilaInstant(ds, "15:00:00"),
          end: manilaInstant(ds, "15:30:00"),
          reminderMinutes: 10,
        });
        pushed = !res?.skipped;
      } catch (err) {
        console.warn("[Home] Google Calendar push failed — saving the drop locally:", err.message);
      }
    }
    if (!pushed) saveWeeklyDrop(ds, lb);
  };

  // A day's chips in display order: the saved manual order when there is one
  // (chips not in it, e.g. newly added, follow in the default order), else
  // timed chips first by time, then untimed in their original order.
  const orderedDayChips = (ds) => {
    const order = weekOrder[ds];
    const rank = (ev) => {
      const i = order ? order.indexOf(chipOrderKey(ev)) : -1;
      return i < 0 ? Infinity : i;
    };
    return (weekEvents[ds] ?? [])
      .map((ev, idx) => ({ ev, idx }))
      .sort((a, b) => {
        const ra = rank(a.ev);
        const rb = rank(b.ev);
        if (ra !== rb) return ra < rb ? -1 : 1;
        return (a.ev.time ? 0 : 1) - (b.ev.time ? 0 : 1) || (a.ev.time ?? "").localeCompare(b.ev.time ?? "") || a.idx - b.idx;
      });
  };
  const clearChipDrag = () => {
    draggedChip.current = null;
    setDraggingChip(null);
    setInsertAt(null);
  };
  const isTopHalf = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2;
  };
  // Dragging a chip over another chip of the same day shows where it would land.
  // Anything else (other days, MITs, the Hitlist) bubbles to the day column as a move.
  const onChipDragOver = (e, ds, idx) => {
    const drag = draggedChip.current;
    if (!drag || drag.ds !== ds) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    setDragOverDay(null);
    if (drag.idx === idx) return setInsertAt(null);
    const pos = isTopHalf(e) ? "before" : "after";
    setInsertAt((prev) => (prev && prev.ds === ds && prev.idx === idx && prev.pos === pos ? prev : { ds, idx, pos }));
  };
  // Reorder inside one day. The chip's label and time are untouched: the user is
  // overriding the time sort by hand, so no time is reassigned.
  const onChipDrop = (e, ds, idx) => {
    const drag = draggedChip.current;
    if (!drag || drag.ds !== ds) return;
    e.preventDefault();
    e.stopPropagation();
    const pos = isTopHalf(e) ? "before" : "after";
    clearChipDrag();
    if (drag.idx === idx) return;
    const rest = orderedDayChips(ds);
    const from = rest.findIndex((x) => x.idx === drag.idx);
    if (from < 0) return;
    const [moved] = rest.splice(from, 1);
    const target = rest.findIndex((x) => x.idx === idx);
    if (target < 0) return;
    rest.splice(pos === "before" ? target : target + 1, 0, moved);
    const keys = rest.map((x) => chipOrderKey(x.ev));
    setWeekOrder((prev) => ({ ...prev, [ds]: keys }));
    saveWeeklyOrder(ds, keys);
  };

  // A weekly chip dragged to another day: moves there with its type and time.
  // Chips from Google or Supabase move only here and in localStorage.
  const moveChip = (fromDs, idx, toDs) => {
    if (fromDs === toDs) return;
    const chip = weekEvents[fromDs]?.[idx];
    if (!chip) return;
    setWeekEvents((prev) => {
      const next = {};
      Object.entries(prev).forEach(([d, evs]) => {
        next[d] = d === fromDs ? evs.filter((_, i) => i !== idx) : evs.filter((c) => !(c.local && c.l === chip.l));
      });
      next[toDs] = [...(next[toDs] ?? []), { ...chip, local: true, from: chip.local ? chip.from : fromDs }];
      return next;
    });
    moveWeeklyDrop(chip, fromDs, toDs);
    if (isWeeklyDone(fromDs, chip.l)) {
      setWeeklyDoneFor(fromDs, chip.l, false);
      setWeeklyDoneFor(toDs, chip.l, true);
    }
  };

  // A task sits on exactly one day: drop its local chip (and saved drop) from
  // every day, then add it to `ds`. Chips from Supabase or Google stay put.
  const placeChipOnDay = (label, ds, { saveLocally = true } = {}) => {
    const moveDone = Object.values(weeklyDone).some((day) => day?.[label]);
    setWeekEvents((prev) => {
      const next = {};
      Object.entries(prev).forEach(([d, evs]) => {
        next[d] = evs.filter((c) => !(c.local && c.l === label));
      });
      next[ds] = [...(next[ds] ?? []), { t: "adm", l: label, local: true }];
      return next;
    });
    removeWeeklyDrop(label);
    if (saveLocally) saveWeeklyDrop(ds, label);
    if (moveDone) {
      Object.keys(weeklyDone).forEach((d) => d !== ds && setWeeklyDoneFor(d, label, false));
      setWeeklyDoneFor(ds, label, true);
    }
  };
  const removeLocalChip = (label) => {
    setWeekEvents((prev) =>
      Object.fromEntries(Object.entries(prev).map(([d, evs]) => [d, evs.filter((c) => !(c.local && c.l === label))]))
    );
    removeWeeklyDrop(label);
  };

  // ---- Due dates → weekly plan / month calendar ----------------------------------------
  const [taskDots, setTaskDots] = useState(() => readJson(CALENDAR_DOTS_KEY));
  const applyDueDate = (label, dueDate, oldLabel) => {
    // Clear any earlier placement of this task (under either name).
    const dots = readJson(CALENDAR_DOTS_KEY);
    Object.keys(dots).forEach((d) => {
      dots[d] = (dots[d] ?? []).filter((l) => l !== label && l !== oldLabel);
      if (!dots[d].length) delete dots[d];
    });
    if (oldLabel && oldLabel !== label) removeLocalChip(oldLabel);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dueDate ?? "")) {
      const weekISO = getWeekDates(dayOffset).map(isoDate);
      if (weekISO.includes(dueDate)) {
        placeChipOnDay(label, dueDate);
      } else {
        removeLocalChip(label);
        dots[dueDate] = [...(dots[dueDate] ?? []), label];
      }
    }
    writeJson(CALENDAR_DOTS_KEY, dots);
    setTaskDots(dots);
  };

  // ---- MITs / hitlist drag & drop ---------------------------------------
  // Task drops onto a Today-row panel (MIT or Hitlist); the panel handlers in
  // workPanel() route here for every drag that isn't a zone or panel move.
  const [overList, setOverList] = useState(null);

  const dropOnMits = (lb, src, itemId) => {
    if (!lb || src === "mit" || mits.includes(lb)) return;
    if (mits.length >= 3) {
      showCalToast("MITs are full, finish or demote one first.", false);
      return;
    }
    const link = src === "hitlist" ? mitLink(hitlistView.find((t) => t.id === itemId), hierarchyNames) : {};
    persistMits([...mits, lb], Object.keys(link).length ? [...mitStateRef.current, { done: false, meta: link }] : undefined);
    // A chip taken off the calendar leaves mc_weekly_drops too, so it can't reappear.
    if (src === "week") removeLocalChip(lb);
  };
  const dropOnHitlist = (lb, src) => {
    if (src === "week" && lb) {
      addToHitlist(lb);
      removeLocalChip(lb);
      return;
    }
    if (src !== "mit") return;
    if (!mits.includes(lb)) return;
    const state = mitStateRef.current[mits.indexOf(lb)];
    const pushed = mitPushes.current;
    persistMits(mits.filter((m) => m !== lb));
    demoteMit(lb, state, pushed);
  };

  // ---- Zone reorder -------------------------------------------------------------------
  const [zoneOrder, setZoneOrder] = useState(loadZoneOrder);
  const [hoverZone, setHoverZone] = useState(null);
  const [draggingZone, setDraggingZone] = useState(null);
  const [indicatorZone, setIndicatorZone] = useState(null);
  const dragZoneRef = useRef(null);

  const zoneProps = (id) => ({
    "data-zone-id": id,
    draggable: true,
    className: `zone-wrap${draggingZone === id ? " dragging" : ""}`,
    onMouseEnter: () => setHoverZone(id),
    onMouseLeave: () => setHoverZone((z) => (z === id ? null : z)),
    onDragStart: (e) => {
      // Panel headers and the task rows inside panels have their own drags.
      if (e.target.closest?.(".work-panel")) return;
      if (e.target.classList?.contains("mit-row") || e.target.classList?.contains("bl-row")) return;
      dragZoneRef.current = id;
      setDraggingZone(id);
      e.dataTransfer.setData("zone-drag", "true");
      e.dataTransfer.effectAllowed = "move";
    },
    onDragEnd: () => {
      dragZoneRef.current = null;
      setDraggingZone(null);
      setIndicatorZone(null);
    },
    onDragOver: (e) => {
      if (!isZoneDrag(e)) return;
      e.preventDefault();
      setIndicatorZone(id);
    },
    onDragLeave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setIndicatorZone((z) => (z === id ? null : z));
    },
    onDrop: (e) => {
      if (!isZoneDrag(e)) return;
      e.preventDefault();
      setIndicatorZone(null);
      const from = dragZoneRef.current;
      if (!from || from === id) return;
      setZoneOrder((order) => {
        // Reorder among the movable zones, then put the weekly plan back in its slot.
        const movable = order.filter((z) => z !== FIXED_ZONE);
        const fromIdx = movable.indexOf(from);
        const toIdx = movable.indexOf(id);
        const rest = movable.filter((z) => z !== from);
        const at = rest.indexOf(id);
        rest.splice(fromIdx < toIdx ? at + 1 : at, 0, from);
        const next = withFixedZone(rest);
        try {
          localStorage.setItem(ZONE_ORDER_KEY, JSON.stringify(next));
        } catch {
          /* ignore */
        }
        return next;
      });
    },
  });

  const zoneHead = (id, label, purple = false) =>
    id === FIXED_ZONE ? (
      <div className="zlbl zlbl-fixed">{label}</div>
    ) : (
      <>
        <div id={`di-${id}`} className={`drop-indicator${indicatorZone === id ? " show" : ""}`}></div>
        <div className={`zlbl${purple ? " pur" : ""}`}>
          <DragHandle visible={hoverZone === id} />
          {label}
        </div>
      </>
    );

  // ---- Command row and Today row boxes -------------------------------------------------
  const cmdRow = usePanelRow("cmd-panel", CMD_PANELS, CMD_ORDER_KEY);
  const todayRow = usePanelRow("work-panel", ROW_PANELS, ROW_ORDER_KEY);
  const [widthPreset, setWidthPreset] = useState(loadWidthPreset);
  // HTML5 drag and drop is unreliable on touch, so phones reorder with chevrons.
  const [isMobile, setIsMobile] = useState(() => window.matchMedia?.("(max-width: 768px)").matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.("(max-width: 768px)");
    if (!mq) return;
    const on = () => setIsMobile(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  const chooseWidthPreset = (key) => {
    setWidthPreset(key);
    try {
      localStorage.setItem(WIDTHS_KEY, key);
    } catch {
      /* ignore */
    }
  };
  const panelSide = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientX < r.left + r.width / 2 ? "before" : "after";
  };

  // One box of a row (Today by default). Only the header is draggable (task rows
  // in the body have their own drags). The box handles two kinds of drop: a move
  // within its row and, when taskDrop is given, a task dropped from another list.
  const workPanel = (id, { lead, title, extra, sub, body, foot, taskDrop, flex }, row = todayRow) => {
    const idx = row.order.indexOf(id);
    const ins = row.insert?.id === id ? row.insert.side : null;
    const cls = [
      "work-panel",
      row.dragging === id && "wp-dragging",
      ins === "before" && "wp-ins-l",
      ins === "after" && "wp-ins-r",
      taskDrop && overList === taskDrop.name && "drag-over-list",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <section
        key={id}
        className={cls}
        data-panel-id={id}
        style={{ flex: flex ?? `${WIDTH_PRESETS[widthPreset].flex[id]} 1 0` }}
        onDragOver={(e) => {
          if (isZoneDrag(e)) return;
          if (isPanelDrag(e)) {
            if (!e.dataTransfer.types.includes(row.type)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            const side = row.dragRef.current === id ? null : panelSide(e);
            row.setInsert((prev) => (!side ? null : prev?.id === id && prev.side === side ? prev : { id, side }));
            return;
          }
          if (!taskDrop) return;
          e.preventDefault();
          setOverList(taskDrop.name);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget)) return;
          row.setInsert((p) => (p?.id === id ? null : p));
          if (taskDrop) setOverList((n) => (n === taskDrop.name ? null : n));
        }}
        onDrop={(e) => {
          if (isZoneDrag(e)) return;
          if (isPanelDrag(e)) {
            if (!e.dataTransfer.types.includes(row.type)) return;
            e.preventDefault();
            e.stopPropagation();
            const from = e.dataTransfer.getData(row.type) || row.dragRef.current;
            const side = panelSide(e);
            row.clear();
            row.move(from, id, side);
            return;
          }
          if (!taskDrop) return;
          e.preventDefault();
          setOverList(null);
          taskDrop.onDrop(e.dataTransfer.getData("text/plain"), e.dataTransfer.getData("source"), e.dataTransfer.getData("hitlist-id"));
        }}
      >
        <header
          className="wp-head"
          draggable={!isMobile}
          onDragStart={(e) => {
            e.stopPropagation(); // a box drag never starts a zone drag
            e.dataTransfer.setData(row.type, id);
            e.dataTransfer.effectAllowed = "move";
            const panelEl = e.currentTarget.closest(".work-panel");
            if (panelEl) e.dataTransfer.setDragImage(panelEl, 24, 16);
            row.dragRef.current = id;
            // Deferred so the drag image is captured before the box fades.
            setTimeout(() => row.setDragging(id), 0);
          }}
          onDragEnd={row.clear}
        >
          <PanelGrip />
          {lead}
          <span className="wp-title">{title}</span>
          {extra}
          <span className="wp-move">
            <button type="button" aria-label="Move up" disabled={idx <= 0} onClick={() => row.shift(id, -1)}>
              <svg viewBox="0 0 24 24">{ICONS.chevU}</svg>
            </button>
            <button type="button" aria-label="Move down" disabled={idx >= row.order.length - 1} onClick={() => row.shift(id, 1)}>
              <svg viewBox="0 0 24 24">{ICONS.chevD}</svg>
            </button>
          </span>
        </header>
        {sub}
        <div className="wp-body">{body}</div>
        {foot && <div className="wp-foot">{foot}</div>}
      </section>
    );
  };

  // ---- Command row: Chief of Staff | Business Pulse ----------------------------------
  const commandBoxes = {
    cos: () =>
      workPanel("cos", {
        flex: "1 1 0",
        lead: <ChiefOfStaffEmblem />,
        title: "Chief of Staff",
        extra: <OpenBarracks />,
        body: (
          <ChiefOfStaffBody
            greeting={showRitual ? "" : `${greetingWord()}, ${firstName}.`}
            snapshot={snapshot}
            data={commandData}
            mits={mits.map((label, i) => ({ label, done: Boolean(mitState[i]?.done) }))}
            formatMoney={formatPeso}
          />
        ),
        foot: <ChiefOfStaffChips snapshot={snapshot} data={commandData} />,
      }, cmdRow),
    pulse: () =>
      workPanel("pulse", {
        flex: "1 1 0",
        title: "Business Pulse",
        body: (
          <div className="pulse">
            <div className="stat blue" onClick={() => navigate("/pipeline")}>
              <div className="stat-n" style={{ color: "var(--red)" }}>{pulse.rfqs ?? "–"}</div>
              <div className="stat-lbl">RFQs unanswered</div>
              <div className="stat-lnk">↗ Pipeline</div>
            </div>
            <div className="stat blue" onClick={() => navigate("/pipeline")}>
              <div className="stat-n" style={{ color: "var(--orange)" }}>{pulse.pos ?? "–"}</div>
              <div className="stat-lbl">POs undelivered</div>
              <div className="stat-lnk">↗ Pipeline</div>
            </div>
            <div className="stat amber" onClick={openPayDrawer}>
              <div className="stat-n" style={{ color: "var(--amber)" }}>{formatPeso(pulse.pending)}</div>
              <div className="stat-lbl">Pending payment</div>
              <div
                className="stat-lnk am"
                onClick={(e) => {
                  e.stopPropagation();
                  navigate("/ledger");
                }}
              >
                ↗ Ledger
              </div>
            </div>
            <div className="stat green" onClick={() => navigate("/pipeline")}>
              <div className="stat-n" style={{ color: "var(--green)" }}>{pulse.completed ?? "–"}</div>
              <div className="stat-lbl">Completed this year</div>
              <div className="stat-lnk gr">↗ History</div>
            </div>
          </div>
        ),
      }, cmdRow),
  };

  // ---- Learning hub -------------------------------------------------------------------
  // Today's generated module, or the active learning_topics row as a fallback
  // (description as the takeaway, no application line).
  const hubCard = learnModule
    ? {
        title: learnModule.book_title,
        author: learnModule.book_author,
        color: learnModule.cover_color || "#3b82f6",
        initial: (learnModule.cover_initial || learnModule.book_title || "?").charAt(0).toUpperCase(),
        takeaway: sentences(learnModule.key_takeaway || learnModule.description).slice(0, 3),
        application: sentences(learnModule.application).slice(0, 2),
      }
    : topic
      ? {
          title: topic.title,
          author: topic.category ?? "",
          color: "#3b82f6",
          initial: (topic.title ?? "?").trim().charAt(0).toUpperCase(),
          coverUrl: topicCoverUrl(topic),
          takeaway: sentences(topic.description).slice(0, 3),
          application: [],
        }
      : null;

  // ---- Month calendar -----------------------------------------------------------------
  const calCells = useMemo(() => {
    const { y, m } = calMonth;
    const first = new Date(y, m, 1).getDay();
    const days = new Date(y, m + 1, 0).getDate();
    return { first, days };
  }, [calMonth]);
  const shiftMonth = (delta) =>
    setCalMonth(({ y, m }) => {
      const d = new Date(y, m + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });
  const prevMonthName = MONTHS[(calMonth.m + 11) % 12];
  const nextMonthName = MONTHS[(calMonth.m + 1) % 12];
  const monthTitle = `${MONTHS_LONG[calMonth.m]} ${calMonth.y}`;

  // ---- Zones --------------------------------------------------------------------------
  const hitlistLive = hitlistView.filter((t) => !t.leaving);
  const staleCount = hitlistLive.filter((t) => t.age > 14).length;
  const hitlistRows = hitlistView.filter((t) =>
    hitlistFilter === "stale" ? t.age > 14 : hitlistFilter === "clickup" ? t.source === "clickup" : true
  );

  const panels = {
    mit: () =>
      workPanel("mit", {
        title: (
          <>
            Most important tasks <span className="wp-count">({mits.length}/3)</span>
          </>
        ),
        taskDrop: { name: "mits", onDrop: dropOnMits },
        body: (
          <>
            {mits.length === 0 ? (
              <div className="mit-empty">No MITs yet. Use the task bar above.</div>
            ) : (
              mitOrder.map((i) => {
                const m = mits[i];
                const time = mitTime(mitState[i]);
                const editing = timeEdit === i;
                return (
                  <div
                    key={`${i}-${m}`}
                    className={`mit-row${mitState[i]?.done ? " mit-done" : ""}`}
                    {...(mitState[i]?.meta?.clickup_sync === "deleted" && !mitState[i].done
                      ? { style: { opacity: 0.5 }, title: "Deleted in ClickUp" }
                      : {})}
                    {...clickOrDouble(() => openMitPanel(i), () => toggleMitDone(i))}
                    draggable={!editing}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", m);
                      e.dataTransfer.setData("source", "mit");
                    }}
                  >
                    <div className="mit-n">{i + 1}</div>
                    <div className="mit-t">{m}</div>
                    {editing ? (
                      <span className="mit-tm-edit" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
                        <input
                          type="time"
                          autoFocus
                          defaultValue={time ?? ""}
                          onChange={(e) => e.target.value && setMitTime(i, e.target.value)}
                          onBlur={(e) => {
                            if (e.target.value && e.target.value !== time) setMitTime(i, e.target.value);
                            setTimeEdit(null);
                          }}
                          onKeyDown={(e) => (e.key === "Enter" || e.key === "Escape") && e.currentTarget.blur()}
                        />
                        {time && (
                          <button
                            className="mit-tm-x"
                            aria-label="Clear time"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setMitTime(i, null);
                              setTimeEdit(null);
                            }}
                          >
                            ✕
                          </button>
                        )}
                      </span>
                    ) : time ? (
                      <button
                        className="mit-tm"
                        title="Change time"
                        onClick={(e) => {
                          e.stopPropagation();
                          setTimeEdit(i);
                        }}
                        onDoubleClick={(e) => e.stopPropagation()}
                      >
                        {time}
                      </button>
                    ) : (
                      <button
                        className="mit-clock"
                        title="Set a time"
                        aria-label="Set a time"
                        onClick={(e) => {
                          e.stopPropagation();
                          setTimeEdit(i);
                        }}
                        onDoubleClick={(e) => e.stopPropagation()}
                      >
                        <Icon>{ICONS.clock}</Icon>
                      </button>
                    )}
                    <button
                      className="mit-del"
                      onClick={(e) => {
                        e.stopPropagation();
                        persistMits(mits.filter((_, idx) => idx !== i));
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      ✕
                    </button>
                  </div>
                );
              })
            )}
          </>
        ),
        foot: "Drag onto the Hitlist to demote, or onto a calendar day to schedule.",
      }),
    hitlist: () =>
      workPanel("hitlist", {
        title: "Hitlist",
        extra: (
          <>
            <span className="bdg bdg-r">{staleCount} stale</span>
            <span className="bdg bdg-gr">Showing {hitlistRows.filter((t) => !t.leaving).length} {hitlistRows.filter((t) => !t.leaving).length === 1 ? "task" : "tasks"}</span>
            <span className="ch-a" onClick={() => window.open(`https://app.clickup.com/${CLICKUP_WORKSPACE_ID}/home`, "_blank", "noopener")}>ClickUp ↗</span>
          </>
        ),
        sub: (
          <div className="hl-filters">
            {[["all", "All"], ["stale", "Stale only"], ["clickup", "ClickUp only"]].map(([fid, label]) => (
              <button key={fid} type="button" className={`hl-chip${hitlistFilter === fid ? " on" : ""}`} onClick={() => setHitlistFilter(fid)}>{label}</button>
            ))}
          </div>
        ),
        taskDrop: { name: "hitlist", onDrop: dropOnHitlist },
        body: (
          <>
            {hitlistRows.length === 0 && (
              <div className="mit-empty">
                {hitlistLive.length ? "No tasks match this filter." : hitlistError ? "ClickUp unavailable." : "Nothing on the hitlist."}
              </div>
            )}
            {hitlistRows.map((t) => {
              const color = t.age > 14 ? "var(--red)" : t.age >= 7 ? "var(--orange)" : "var(--t4)";
              return (
                <div
                  key={t.id}
                  className={`bl-row${hitlistMeta[t.id]?.done ? " bl-done" : ""}${t.leaving ? " bl-leaving" : ""}`}
                  onClick={() => openHitlistPanel(t)}
                  draggable={!t.leaving && overActs !== t.id}
                  onDragStart={(e) => {
                    // Never a drag that began on the quick-action buttons.
                    if (e.target.closest?.(".bl-acts")) {
                      e.preventDefault();
                      return;
                    }
                    e.dataTransfer.setData("text/plain", hitlistMeta[t.id]?.label ?? t.label);
                    e.dataTransfer.setData("source", "hitlist");
                    e.dataTransfer.setData("hitlist-id", t.id);
                  }}
                >
                  <div className="bl-dot" style={{ background: color }}></div>
                  <div className="bl-n">{hitlistMeta[t.id]?.label ?? t.label}</div>
                  <span className="bl-tail">
                    <span
                      className="bl-acts"
                      onMouseEnter={() => setOverActs(t.id)}
                      onMouseLeave={() => setOverActs((id) => (id === t.id ? null : id))}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                    >
                      <button type="button" className="bl-act bl-act-done" title="Mark done" aria-label="Mark done" draggable={false} onClick={() => quickAction(t, "done")}>
                        <svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="5 12.5 10 17.5 19 7.5" /></svg>
                      </button>
                      <button type="button" className="bl-act bl-act-arch" title="Archive" aria-label="Archive" draggable={false} onClick={() => quickAction(t, "archived")}>
                        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="4.5" rx="1" /><path d="M5 9v9.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9" /><line x1="10" y1="13" x2="14" y2="13" /></svg>
                      </button>
                    </span>
                    {t.source === "clickup" && <span className="bdg bdg-gr" style={{ marginRight: 6 }}>CU</span>}
                    {t.source === "mc" && <span className="bdg bdg-b" style={{ marginRight: 6 }}>MC</span>}
                    <span className="bl-age" style={{ color: color === "var(--t4)" ? "var(--t3)" : color }}>{t.age}d</span>
                  </span>
                </div>
              );
            })}
          </>
        ),
        foot: (
          <>
            {hitlistSyncedAt ? `Last synced ${manilaHM(hitlistSyncedAt)}` : "Syncing…"} · Drag onto a MIT slot or a calendar day.
          </>
        ),
      }),
    brewing: () =>
      workPanel("brewing", {
        title: <span style={{ color: "var(--purple)" }}>Brewing</span>,
        extra: (
          <>
            <span className="bdg bdg-p">{brewing.length}</span>
            <span className="ch-a pur" onClick={() => navigate("/brewing")}>+ Add</span>
          </>
        ),
        body: (
          <>
            {brewing.length === 0 && <div className="mit-empty">Nothing brewing.</div>}
            {brewing.map((b) => {
              const s = BREWING_STYLE[b.status] ?? BREWING_STYLE.Idea;
              return (
                <div key={b.id} className="br-row" onClick={() => openBrewingPanel(b)}>
                  <div className="br-dot" style={{ background: s.dot }}></div>
                  <div className="br-n">{b.name}</div>
                  <span className={`bdg ${s.bdg}`}>{b.status}</span>
                </div>
              );
            })}
          </>
        ),
        foot: "Longer ideas live here until they earn a MIT.",
      }),
  };

  const zones = {
    pulse: (
      <div key="pulse" {...zoneProps("pulse")}>
        {zoneHead("pulse", "Command")}
        <div className="wp-row">
          {cmdRow.order.map((pid) => commandBoxes[pid]())}
        </div>
      </div>
    ),

    weekly: (
      <div key="weekly" data-zone-id="weekly" className="zone-wrap">
        {zoneHead(
          "weekly",
          <>
            <span style={dayOffset !== 0 ? { color: "var(--t2)" } : undefined}>{weekLabel}</span>
            {gcalState === "none" && (
              <button className="zl-connect" onClick={() => navigate("/settings")}>Connect Calendar</button>
            )}
            <div className="zl-nav">
              <button className="zl-arrow" onClick={() => shiftDays(-DAY_STEP)} disabled={!canGoBack} aria-label="Earlier days">
                <svg viewBox="0 0 24 24">{ICONS.chevL}</svg>
              </button>
              {dayOffset !== 0 && <button className="zl-today" onClick={() => setDayOffset(0)}>Today</button>}
              <button className="zl-arrow" onClick={() => shiftDays(DAY_STEP)} disabled={!canGoForward} aria-label="Later days">
                <svg viewBox="0 0 24 24">{ICONS.chevR}</svg>
              </button>
            </div>
          </>
        )}
        <div className="card" onTouchStart={onWeekTouchStart} onTouchEnd={onWeekTouchEnd}>
          <div className="week-scroll">
          <div className="week-grid">
            {weekDays.map((d) => {
              const ds = isoDate(d);
              const evs = orderedDayChips(ds);
              return (
                <div
                  key={ds}
                  className={`wday${dragOverDay === ds ? " drag-over-day" : ""}`}
                  onDragOver={(e) => {
                    if (isLayoutDrag(e)) return;
                    e.preventDefault();
                    setDragOverDay(ds);
                  }}
                  onDragLeave={(e) => {
                    setDragOverDay(null);
                    if (!e.currentTarget.contains(e.relatedTarget)) setInsertAt(null);
                  }}
                  onDrop={(e) => {
                    if (isLayoutDrag(e)) return;
                    dropOnDay(e, ds);
                    clearChipDrag();
                  }}
                >
                  <div className="wd-n">{DAYNAMES[d.getDay()]}</div>
                  {ds === todayISO ? (
                    <div className="wd-todrow">
                      <div className="wd-tod">{d.getDate()}</div>
                      <span className="wd-now" title="Current time (Manila)"><i />{nowHM}</span>
                    </div>
                  ) : (
                    <div className="wd-d">{d.getDate()}</div>
                  )}
                  {evs.length ? (
                    evs.map(({ ev, idx }) => {
                      const text = ev.time ? `${ev.time} ${ev.l}` : ev.l;
                      const line = (pos) =>
                        insertAt && insertAt.ds === ds && insertAt.idx === idx && insertAt.pos === pos ? <div className="ev-ins" aria-hidden="true" /> : null;
                      return (
                        <Fragment key={idx}>
                          {line("before")}
                          <div
                            className={`ev ev-${ev.t}${isWeeklyDone(ds, ev.l) ? " ev-done" : ""}${draggingChip?.ds === ds && draggingChip.idx === idx ? " ev-dragging" : ""}`}
                            title={text}
                            draggable
                            onDragStart={(e) => {
                              e.stopPropagation();
                              draggedChip.current = { ds, idx, label: ev.l };
                              e.dataTransfer.setData("week-chip", JSON.stringify({ ds, idx }));
                              e.dataTransfer.setData("text/plain", ev.l);
                              e.dataTransfer.setData("source", "week");
                              e.dataTransfer.effectAllowed = "move";
                              setDraggingChip({ ds, idx });
                            }}
                            onDragEnd={clearChipDrag}
                            onDragOver={(e) => onChipDragOver(e, ds, idx)}
                            onDrop={(e) => onChipDrop(e, ds, idx)}
                            {...clickOrDouble(() => openWeekPanel(ds, ev, idx), () => setWeeklyDoneFor(ds, ev.l, !isWeeklyDone(ds, ev.l)))}
                          >
                            {text}
                          </div>
                          {line("after")}
                        </Fragment>
                      );
                    })
                  ) : (
                    <>
                      <div className="ev-emp"></div>
                      <div className="ev-emp"></div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
          </div>
        </div>
        {!hasSwipedWeek && <div className="swipe-hint">Swipe to navigate weeks</div>}
      </div>
    ),

    focus: (
      <div key="focus" {...zoneProps("focus")}>
        {zoneHead("focus", "Focus engine")}
        <div className="focus-hero">
          <div className="focus-split">
            <div className="focus-panel focus-split-l">
              <div className="fp-head">
                <span className="fp-title"><Icon>{ICONS.book}</Icon>Learning Hub</span>
                <span className="fp-action" onClick={() => navigate("/learning-hub")}>Continue →</span>
              </div>
              <div className="hub-body hub2">
                {hubCard ? (
                  <>
                    <div className="hub2-head">
                      {hubCard.coverUrl ? (
                        <img className="hub2-cover" src={hubCard.coverUrl} alt="" />
                      ) : (
                        <div className="hub2-cover" style={{ background: hubCard.color }}>{hubCard.initial}</div>
                      )}
                      <div className="hub2-titles">
                        <div className="hub2-title">{hubCard.title}</div>
                        {hubCard.author && <div className="hub2-author">{hubCard.author}</div>}
                      </div>
                    </div>
                    {hubCard.takeaway.length > 0 && (
                      <div className="hub2-takeaway">
                        {hubCard.takeaway.map((t, i) => <p key={i}>{t}</p>)}
                      </div>
                    )}
                    {hubCard.application.length > 0 && (
                      <div className="hub2-app">
                        {hubCard.application.map((t, i) => <p key={i}>{t}</p>)}
                      </div>
                    )}
                    <div className="hub2-foot">
                      <div className="hub2-bar"><div className="hub2-fill" style={{ width: `${topic?.progress_percent ?? 0}%` }}></div></div>
                      <span className="hub2-streak">🔥 {topic?.current_streak ?? 0}-day streak</span>
                    </div>
                  </>
                ) : (
                  <div className="hub-book">No active learning topic.</div>
                )}
              </div>
            </div>
            <div className="focus-panel">
              <div className="fp-head">
                <span className="fp-title" style={{ color: "var(--purple)" }}><Icon>{ICONS.target}</Icon>Crosshairs</span>
                <span className="fp-action" style={{ color: "var(--purple)" }} onClick={() => navigate("/crosshairs")}>+ Add</span>
              </div>
              {targets.length === 0 && <div className="mit-empty">No targets yet.</div>}
              {featuredTarget && (() => {
                const s = PRIORITY_STYLE[featuredTarget.priority] ?? PRIORITY_STYLE.Low;
                return (
              <div className="xh-feat">
                <div className="xh-feat-label">Today's target</div>
                <div className="xh-feat-name" onClick={() => openCrosshairsPanel(featuredTarget)}>{featuredTarget.name}</div>
                <div className="xh-feat-badges">
                  {(featuredTarget.types ?? []).map((t) => <span key={t} className="bdg bdg-gr">{t}</span>)}
                  <span className={`bdg ${s.bdg}`}>{s.label}</span>
                </div>
                {featuredTarget.next_suggested_action && (
                  <div className="xh-feat-next">
                    <svg viewBox="0 0 24 24">{ICONS.compass}</svg>
                    {featuredTarget.next_suggested_action}
                  </div>
                )}
                <div className="xh-feat-div"></div>
                {touchLogged && !touchOpen ? (
                  <div className="xh-feat-ok">✓ Touchpoint logged</div>
                ) : (
                  <button className="xh-log" onClick={() => setTouchOpen((o) => !o)}>
                    {touchOpen ? "Cancel" : "+ Log Touchpoint"}
                  </button>
                )}
                {touchOpen && (
                  <div className="xh-touch">
                    <textarea
                      rows={1}
                      value={touchNote}
                      placeholder="Note what happened..."
                      onChange={(e) => setTouchNote(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          saveTouchpoint();
                        }
                      }}
                    />
                    <button onClick={saveTouchpoint} disabled={touchSaving}>{touchSaving ? "Saving…" : "Save"}</button>
                  </div>
                )}
              </div>
                );
              })()}
              {targets.filter((t) => t.id !== featuredTarget?.id).slice(0, GROWTH_ROWS - (featuredTarget ? 1 : 0)).map((t) => {
                const s = PRIORITY_STYLE[t.priority] ?? PRIORITY_STYLE.Low;
                return (
              <div key={t.id} className="xh-row" onClick={() => openCrosshairsPanel(t)}>
                <div className="xh-dot" style={{ background: s.dot }}></div>
                <div className="xh-n">{t.name}</div>
                <span className={`bdg ${s.bdg}`}>{s.label}</span>
                <span className="xh-ago">{t.last_touchpoint_date ? (daysAgo(t.last_touchpoint_date) <= 0 ? "today" : `${daysAgo(t.last_touchpoint_date)}d ago`) : "never"}</span>
              </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    ),

    work: (
      <div key="work" {...zoneProps("work")}>
        {zoneHead(
          "work",
          <>
            Today
            <div className="wp-presets" role="group" aria-label="Panel widths">
              {Object.entries(WIDTH_PRESETS).map(([key, p]) => (
                <button
                  key={key}
                  type="button"
                  className={`hl-chip${widthPreset === key ? " on" : ""}`}
                  aria-pressed={widthPreset === key}
                  onClick={() => chooseWidthPreset(key)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </>
        )}
        <div className="wp-row">
          {todayRow.order.map((pid) => panels[pid]())}
        </div>
      </div>
    ),

    calendar: (
      <div key="calendar" {...zoneProps("calendar")}>
        {zoneHead("calendar", monthTitle)}
        <div className="card">
          <div className="cal-wrap">
            <div className="cal-hdr">
              <button className="cal-nav" onClick={() => shiftMonth(-1)}>← {prevMonthName}</button>
              <span className="cal-month">{monthTitle}</span>
              <button className="cal-nav" onClick={() => shiftMonth(1)}>{nextMonthName} →</button>
            </div>
            <div className="cal-grid">
              {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => (
                <div key={d} className="cal-dow">{d}</div>
              ))}
              {Array.from({ length: calCells.first }, (_, i) => (
                <div key={`e${i}`} className="cal-d emp"></div>
              ))}
              {Array.from({ length: calCells.days }, (_, i) => {
                const d = i + 1;
                const ds = `${calMonth.y}-${pad(calMonth.m + 1)}-${pad(d)}`;
                const isToday = ds === todayISO;
                const base = monthDots[ds] ?? [];
                // Task due dates (mc_calendar_dots) get their own teal dot.
                const dots = isToday ? [] : taskDots[ds]?.length ? [...base, "task"] : base;
                return (
                  <div key={ds} className={`cal-d${isToday ? " today" : ""}`}>
                    {d}
                    {dots.map((c, j) => (
                      <div
                        key={c}
                        className="cdot"
                        style={{ background: c === "task" ? TASK_DOT_COLOR : `var(--${c})`, left: `calc(50% + ${(j - (dots.length - 1) / 2) * 5}px)` }}
                      ></div>
                    ))}
                  </div>
                );
              })}
            </div>
            <div className="cal-leg">
              <div className="leg"><div className="leg-d" style={{ background: "var(--amber)" }}></div>RFQ closes</div>
              <div className="leg"><div className="leg-d" style={{ background: "var(--green)" }}></div>Delivery</div>
              <div className="leg"><div className="leg-d" style={{ background: "var(--blue)" }}></div>Invoice due</div>
              <div className="leg"><div className="leg-d" style={{ background: TASK_DOT_COLOR }}></div>Task due</div>
              <div className="leg"><div className="leg-d" style={{ background: "var(--purple)" }}></div>Meetings</div>
            </div>
          </div>
        </div>
      </div>
    ),
  };

  const newTaskBar = (
    <div key="new-task" className="new-task-bar">
      <span className="nt-icon">✦</span>
      <input
        type="text"
        placeholder="New task — Enter adds to MITs if under 3, otherwise to Hitlist…"
        maxLength={120}
        value={newTask}
        onChange={(e) => setNewTask(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && addNewTask()}
      />
      <span className="nt-hint">drag to Hitlist ↓</span>
      <button className="nt-btn" onClick={addNewTask}>Add</button>
    </div>
  );

  return (
    <>
      <style>{homeCss}</style>

      {showRitual && (
        <MorningRitual
          firstName={firstName}
          mit1={mits[0]}
          hotTarget={targets[0]}
          seoOkr={seoOkr}
          onClose={dismissRitual}
          onComplete={completeRitual}
        />
      )}

      <div className={`pd-overlay${payOpen ? " open" : ""}`} onClick={() => setPayOpen(false)}></div>
      <aside className={`pd-drawer${payOpen ? " open" : ""}`} aria-hidden={!payOpen} aria-label="Pending invoices">
        <div className="pd-head">
          <span className="pd-title">Pending Invoices</span>
          <button className="pd-close" onClick={() => setPayOpen(false)} aria-label="Close">✕</button>
        </div>
        <div className="pd-body">
          {payInvoices === null ? (
            <div className="pd-loading">Loading…</div>
          ) : payInvoices.length === 0 ? (
            <div className="pd-empty">
              <div className="pd-empty-icon">✅</div>
              <div className="pd-empty-title">All invoices paid</div>
              <div className="pd-empty-sub">Great work</div>
            </div>
          ) : (
            payInvoices.map((inv) => {
              const overdue = inv.due_date && inv.due_date < todayISO;
              return (
                <div key={inv.id} className="pd-card" style={{ opacity: payFading[inv.id] ? 0 : 1 }}>
                  <div className="pd-row">
                    <span className="pd-num">{inv.invoice_number || "Invoice"}</span>
                    <span className="pd-amt">{pesoFull(inv.amount)}</span>
                  </div>
                  <div className="pd-row pd-meta">
                    <span>{inv.clients?.name ?? "—"}</span>
                    <span className={overdue ? "pd-overdue" : ""}>{inv.due_date ? `${overdue ? "Overdue · " : "Due "}${inv.due_date}` : "No due date"}</span>
                  </div>
                  <button className="pd-pay" onClick={() => markPaid(inv)} disabled={payFading[inv.id]}>Mark as Paid</button>
                </div>
              );
            })
          )}
        </div>
        <div className="pd-foot">
          <span className="pd-foot-label">Total outstanding</span>
          <span className="pd-total">{pesoFull(payTotal)}</span>
        </div>
      </aside>

      <TaskPanel
        open={panelOpen}
        task={panelTask}
        hierarchy={hierarchy}
        onClose={closePanel}
        onSave={savePanel}
        onDelete={deletePanelTask}
      />

      {hitlistToasts.length > 0 && (
        <div className="hl-toasts">
          {hitlistToasts.map((x) => (
            <div key={x.key} className={`hl-toast${x.bad ? " bad" : ""}`} role="status">
              <span>{x.text}</span>
              {x.onUndo && <button type="button" onClick={x.onUndo}>Undo</button>}
            </div>
          ))}
        </div>
      )}

      {calToast && <div className={`cal-toast${calToast.ok ? "" : " bad"}`} role="status">{calToast.msg}</div>}

      <MobileNav />

      <div className="shell">
        <Sidebar fullName={fullName} />

        <div className="main">
          <div className="topbar">
            <div className="tb-greeting">
              <div className="tb-title">Mission Control</div>
            </div>
            <div className="tb-r">
              <div className="pill">✦ On Full Send</div>
              <button className="btn-s" onClick={loadAll} disabled={syncing}>{syncing ? "Syncing…" : "Sync"}</button>
              <button className="btn-p" onClick={() => navigate("/intake")}>+ New RFQ</button>
            </div>
          </div>

          {rfqAlerts.length > 0 && (
            <div className="alert-banner" role="alert">
              <svg viewBox="0 0 24 24">{ICONS.warn}</svg>
              <span className="alert-text">
                {rfqAlerts.length} quotation{rfqAlerts.length === 1 ? "" : "s"} auto-rejected after 45 days:{" "}
                {[...new Set(rfqAlerts.map((a) => a.rfq_number))].join(", ")}
              </span>
              <button className="alert-x" onClick={dismissAlerts} aria-label="Dismiss">✕</button>
            </div>
          )}
          {carryover && dayOffset === 0 && (
            <div className="carry-banner" role="alert">
              <svg viewBox="0 0 24 24">{ICONS.clock}</svg>
              <span className="carry-text">
                {carryover.labels.length} task{carryover.labels.length === 1 ? "" : "s"} from last week not completed:{" "}
                {carryover.labels
                  .slice(0, CAROVER_PREVIEW)
                  .map((l) => (l.length > CAROVER_LABEL_MAX ? `${l.slice(0, CAROVER_LABEL_MAX - 1)}…` : l))
                  .join(", ")}
                {carryover.labels.length > CAROVER_PREVIEW && ` and ${carryover.labels.length - CAROVER_PREVIEW} more`}
              </span>
              <div className="carry-btns">
                <button className="carry-send" onClick={sendCarryoverToHitlist}>Send to Hitlist</button>
                <button className="carry-dismiss" onClick={dismissCarryover}>Dismiss</button>
              </div>
            </div>
          )}
          {gcalState === "expired" && (
            <div className="gcal-banner">
              Google Calendar token expired.{" "}
              <button onClick={() => navigate("/settings")}>Reconnect in Settings</button>
            </div>
          )}

          <div className="page">
            {zoneOrder.map((id) => (
              <Fragment key={id}>
                {zones[id]}
                {/* The task bar is pinned directly below the (fixed) Weekly Plan. */}
                {id === FIXED_ZONE && newTaskBar}
              </Fragment>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}
