// Alert delivery. No imports, so `node --test` can load it.
// Only the stored title, short body and an app link ever leave Mission Control.

const STALE_MS = 24 * 60 * 60 * 1000;
const SUPPORTED = ["ntfy", "clickup"];

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Alert = {
  tier: string;
  title: string;
  body_short: string;
  link: string;
  channels_sent: Record<string, string> | null;
  created_at: string;
};
type ChannelMap = Record<string, any>;

/** Constant-time comparison. An unset secret never matches. */
export function secretMatches(given: string | null | undefined, expected: string | null | undefined): boolean {
  if (!given || !expected) return false;
  let diff = given.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (given.charCodeAt(i) || 0);
  return diff === 0;
}

/** A failure with a message that is safe to store. */
class ChannelError extends Error {}

async function post(fetchImpl: Fetch, url: string, headers: Record<string, string>, body: unknown) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new ChannelError(`HTTP ${res.status}`);
  return res;
}

function appLink(env: Env, link: string) {
  if (!env.APP_URL) throw new ChannelError("APP_URL is not set");
  return `${env.APP_URL.replace(/\/+$/, "")}${link}`;
}

async function sendNtfy(alert: Alert, _map: ChannelMap, env: Env, fetchImpl: Fetch, now: Date) {
  if (!env.NTFY_TOPIC) throw new ChannelError("NTFY_TOPIC is not set");
  // JSON publishing goes to the server root, not the topic address.
  await post(
    fetchImpl,
    `${(env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "")}/`,
    env.NTFY_TOKEN ? { Authorization: `Bearer ${env.NTFY_TOKEN}` } : {},
    {
      topic: env.NTFY_TOPIC,
      title: alert.title,
      message: alert.body_short,
      click: appLink(env, alert.link),
      priority: alert.tier === "critical" ? 5 : 3,
      tags: ["rotating_light"],
    }
  );
  return now.toISOString();
}

async function sendClickUp(alert: Alert, map: ChannelMap, env: Env, fetchImpl: Fetch) {
  const listId = map.clickup?.list_id;
  if (!listId) return "skipped: no list chosen";
  if (!env.CLICKUP_API_KEY) throw new ChannelError("CLICKUP_API_KEY is not set");
  const assignee = Number(map.clickup?.assignee_id);
  const res = await post(
    fetchImpl,
    `https://api.clickup.com/api/v2/list/${encodeURIComponent(listId)}/task`,
    { Authorization: env.CLICKUP_API_KEY },
    {
      name: alert.title,
      description: `${alert.body_short}\n${appLink(env, alert.link)}`,
      // ClickUp rarely notifies you about your own actions, so assign someone.
      assignees: assignee ? [assignee] : [],
      notify_all: true,
      priority: 1,
    }
  );
  const body = await res.json().catch(() => ({}));
  return `task ${body.id ?? "created"}`;
}

const SENDERS: Record<string, typeof sendNtfy> = { ntfy: sendNtfy, clickup: sendClickUp as typeof sendNtfy };

/** Sends whatever this alert's tier still needs. Returns the columns to save. */
export async function deliverAlert(alert: Alert, map: ChannelMap, env: Env, fetchImpl: Fetch, now = new Date()) {
  const sent: Record<string, string> = { ...(alert.channels_sent ?? {}) };
  if (now.getTime() - new Date(alert.created_at).getTime() > STALE_MS) {
    return { channels_sent: { ...sent, skipped: "older than 24 hours" }, delivered: true, last_error: null };
  }
  const wanted: string[] = (map[alert.tier] ?? []).filter((c: string) => SUPPORTED.includes(c));
  const errors: string[] = [];
  for (const channel of wanted) {
    if (sent[channel]) continue;
    try {
      sent[channel] = await SENDERS[channel](alert, map, env, fetchImpl, now);
    } catch (e) {
      // Other errors can quote request addresses, which would expose the topic.
      errors.push(`${channel}: ${e instanceof ChannelError ? e.message : "network error"}`);
    }
  }
  return {
    channels_sent: sent,
    delivered: errors.length === 0,
    last_error: errors.length ? errors.join("; ") : null,
  };
}
