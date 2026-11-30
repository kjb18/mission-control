// Supabase Edge Function: dispatch-alerts
//
// Called every minute by pg_cron (migration 0032) while alerts are waiting.
// There is no user session, so it must be deployed with --no-verify-jwt and
// is protected by the x-dispatch-secret header instead.
//
// Secrets: DISPATCH_SECRET, NTFY_TOPIC, APP_URL, CLICKUP_API_KEY, and
// optionally NTFY_TOKEN and NTFY_SERVER.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { deliverAlert, secretMatches } from "./deliver.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (!secretMatches(req.headers.get("x-dispatch-secret"), Deno.env.get("DISPATCH_SECRET"))) {
    return json({ error: "Unauthorized" }, 401);
  }

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const settings = await db.from("app_settings").select("alert_channel_map").eq("id", true).maybeSingle();
  if (settings.error || !settings.data) return json({ error: "Alert settings are unavailable" }, 500);

  const claimed = await db.rpc("claim_alerts", { p_limit: 10 });
  if (claimed.error) return json({ error: "Could not claim alerts" }, 500);

  const env = Deno.env.toObject();
  let delivered = 0;
  for (const alert of claimed.data ?? []) {
    const result = await deliverAlert(alert, settings.data.alert_channel_map, env, fetch);
    const { error } = await db
      .from("alerts")
      .update({
        channels_sent: result.channels_sent,
        last_error: result.last_error,
        delivered_at: result.delivered ? new Date().toISOString() : null,
      })
      .eq("id", alert.id);
    if (error) console.error("dispatch-alerts: could not save an alert result");
    if (result.delivered) delivered += 1;
  }
  return json({ ok: true, claimed: claimed.data?.length ?? 0, delivered });
});
