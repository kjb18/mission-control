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

  -- pg_cron, pg_net and Vault: recorded, not run.
  create schema cron;
  create table cron.job (jobname text primary key, schedule text, command text);
  create function cron.schedule(name text, sched text, cmd text) returns void language sql as
    $$ insert into cron.job values (name, sched, cmd)
       on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command $$;
  create schema net;
  create table net.requests (url text, headers jsonb, body jsonb);
  create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int default 5000)
    returns bigint language sql as
    $$ insert into net.requests values (url, headers, body); select 1::bigint $$;
  create schema vault;
  create table vault.decrypted_secrets (name text, decrypted_secret text, id uuid default gen_random_uuid());
  create function vault.create_secret(secret text, name text) returns uuid language sql as
    $$ insert into vault.decrypted_secrets (name, decrypted_secret) values (name, secret) returning id $$;
  create function vault.update_secret(secret_id uuid, secret text) returns void language sql as
    $$ update vault.decrypted_secrets set decrypted_secret = secret where id = secret_id $$;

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
      const sql = readFileSync(new URL(file, MIGRATIONS), "utf8");
      // PGlite cannot load these; the stand-ins above replace them.
      await db.exec(sql.replace(/^create extension if not exists pg_(cron|net);$/gm, ""));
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
