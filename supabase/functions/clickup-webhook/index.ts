// Supabase Edge Function: clickup-webhook
//
// Receives ClickUp's taskStatusUpdated and taskDeleted. There is no user
// session (verify_jwt = false in supabase/config.toml): the X-Signature HMAC of
// the raw body is the only credential. Anything else gets a bare 401.
//
// The signing secret is CLICKUP_WEBHOOK_SECRET, kept in Vault by
// clickup-sync's register_webhook (an Edge Function secret of the same name is
// used only when Vault has none).
//
// Idempotent: a state Mission Control already has changes nothing, which also
// absorbs the echo of Mission Control's own pushes.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { validSignature, webhookAction, DEFAULT_DONE_STATUS } from "../_shared/clickupCore.ts";

const reply = (status: number) => new Response(null, { status });

Deno.serve(async (req) => {
  const signature = req.headers.get("x-signature");
  if (req.method !== "POST" || !signature) return reply(401);

  const raw = await req.text();
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const stored = await db.rpc("clickup_webhook_secret");
  if (stored.error) return reply(500);
  const secret = stored.data || Deno.env.get("CLICKUP_WEBHOOK_SECRET");
  if (!(await validSignature(raw, signature, secret))) return reply(401);

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return reply(200);
  }

  const settings = await db.from("app_settings").select("clickup_sync_enabled, clickup_done_status").eq("id", true).maybeSingle();
  if (settings.error) return reply(500);
  if (settings.data?.clickup_sync_enabled === false) return reply(200);

  const todo = webhookAction(payload, settings.data?.clickup_done_status || DEFAULT_DONE_STATUS);
  if (todo) {
    const { error } = await db.rpc(todo.action === "drop" ? "clickup_drop_task" : "clickup_complete_task",
      { p_task_id: todo.taskId });
    if (error) {
      console.error("clickup-webhook: could not apply an event");
      return reply(500); // ClickUp retries.
    }
  }
  return reply(200);
});
