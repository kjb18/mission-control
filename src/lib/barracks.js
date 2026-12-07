import { supabase } from "./supabaseClient";

// The Barracks: the agent headquarters page, hosted as a Claude artifact so
// conversations with agents run on Khalil's Claude plan, not the API.
export const BARRACKS_URL = "https://claude.ai/artifact/6s3Kpy5DLNHPHo9A2btzfK";

// The Barracks lock (migration 0037): changes through the Barracks
// connector need a key that only a linked Barracks app holds.

const unwrap = ({ data, error }) => {
  if (error) throw error;
  return data;
};

/** A one-time code (8 characters, 10 minutes) to link a Barracks app. */
export const createLinkCode = () => supabase.rpc("owner_create_console_code").then(unwrap);

/** Linked Barracks apps, newest first. */
export const listLinkedApps = () =>
  supabase.from("console_devices").select("id, label, created_at, last_used_at, revoked_at")
    .order("created_at", { ascending: false }).then(unwrap);

/** Unlinks one app; its key stops working at once. */
export const unlinkApp = (id) =>
  supabase.from("console_devices").update({ revoked_at: new Date().toISOString() }).eq("id", id).then(unwrap);
