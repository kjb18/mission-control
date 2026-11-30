// Runs the real migrations in an in-memory Postgres (PGlite). Only the parts
// Supabase provides (auth, storage, roles, realtime publication) are stood in.
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";

export const OWNER_EMAIL = "khalil@ultrapowerindustrialinc.com";
const MIGRATIONS = new URL("../../supabase/migrations/", import.meta.url);

const SUPABASE_STAND_IN = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;

  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.jwt() returns jsonb language sql stable as
    $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create function auth.uid() returns uuid language sql stable as
    $$ select (auth.jwt() ->> 'sub')::uuid $$;

  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean);
  create table storage.objects (id serial primary key, bucket_id text, name text);
  alter table storage.objects enable row level security;

  create publication supabase_realtime;

  grant usage on schema public, auth, storage to anon, authenticated, service_role;
  grant all on all tables in schema storage to anon, authenticated, service_role;
  grant all on all sequences in schema storage to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
`;

export function migrationFiles() {
  return readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
}

/** A fresh database with every migration applied, except those `skip` matches. */
export async function createDb({ skip = () => false } = {}) {
  const db = await PGlite.create({ extensions: { pgcrypto, pg_trgm } });
  await db.exec(SUPABASE_STAND_IN);
  for (const file of migrationFiles()) {
    if (skip(file)) continue;
    try {
      await db.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
    } catch (e) {
      throw new Error(`${file}: ${e.message}`);
    }
  }
  return db;
}

/** Runs fn as a Postgres role with the given JWT claims, then resets. */
export async function as(db, role, claims, fn) {
  await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify(claims)]);
  await db.exec(`set role ${role}`);
  try {
    return await fn(db);
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claims', '', false)");
  }
}

export const ownerSession = { email: OWNER_EMAIL, role: "authenticated" };
export const oauthToken = (clientId, email = OWNER_EMAIL) => ({ email, role: "authenticated", client_id: clientId });

export const asOwner = (db, fn) => as(db, "authenticated", ownerSession, fn);
export const asClient = (db, clientId, fn, email) => as(db, "authenticated", oauthToken(clientId, email), fn);
