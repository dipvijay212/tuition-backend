import "../dns.js";
import pg from "pg";
import { env } from "../env.js";

// Return DATE columns as 'YYYY-MM-DD' strings and NUMERIC as numbers,
// matching what the Next app received from Supabase/PostgREST.
pg.types.setTypeParser(1082, (v) => v); // date
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v))); // numeric
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v))); // int8 (counts, identity ids)

const config: pg.PoolConfig & { pipeline: boolean } = {
  connectionString: env.databaseUrl,
  max: Number(process.env.DB_POOL_MAX ?? 20),
  // Opening a connection costs several round trips (TLS + auth), so keep warm ones around between clicks.
  idleTimeoutMillis: Number(process.env.DB_IDLE_TIMEOUT_MS ?? 5 * 60_000),
  keepAlive: true,
  // Send queued queries without waiting for earlier answers (they still run in order on the connection).
  // With a remote database this is the difference between one round trip and one per query.
  pipeline: true,
};
export const pool = new pg.Pool(config);
pool.on("error", (e) => console.error("[db] idle client error", e));

export type Db = {
  /** All rows. */
  q<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** First row or null. */
  one<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
};

type Lifetime = { open: boolean };

/** `life.open` turns false when the transaction ends, so a straggling query can never run outside it (as owner, without RLS). */
function wrap(client: pg.PoolClient | pg.Pool, life: Lifetime = { open: true }): Db {
  const run = async (sql: string, params?: unknown[]) => {
    if (!life.open) throw new Error("Query attempted after its transaction ended.");
    return (await client.query(sql, params)).rows;
  };
  return {
    async q<T>(sql: string, params?: unknown[]) {
      return (await run(sql, params)) as T[];
    },
    async one<T>(sql: string, params?: unknown[]) {
      return ((await run(sql, params))[0] as T | undefined) ?? null;
    },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Who a request runs as: the user and the institute their session is bound to. */
export type Actor = { userId: string; institute?: { id: string } | null; instituteId?: string | null };
const actorInstitute = (a: Actor) => a.institute?.id ?? a.instituteId ?? null;

/** begin + settings in one statement (the DB is remote, so round trips matter). Values are validated UUIDs. */
function beginSql(userId: string | null, instituteId: string | null, role?: "app_api") {
  if (userId && !UUID.test(userId)) throw new Error("Invalid user id");
  if (instituteId && !UUID.test(instituteId)) throw new Error("Invalid institute id");
  let sql = "begin;";
  if (role) sql += ` set local role ${role};`;
  if (userId) sql += ` select set_config('app.user_id', '${userId}', true);`;
  if (instituteId) sql += ` select set_config('app.institute_id', '${instituteId}', true);`;
  return sql;
}

/**
 * Transaction runner. `begin` is pipelined with fn's first queries instead of costing its own round trip.
 * If `begin` or `set role` failed, Postgres leaves the transaction aborted, so nothing in fn can run unscoped.
 * With `read`, the result is returned without waiting for the final `commit` (there is nothing to persist).
 */
async function transaction<T>(sql: string, fn: (db: Db) => Promise<T>, read: boolean): Promise<T> {
  const client = await pool.connect();
  const life: Lifetime = { open: true };
  // A connection whose transaction could not be closed cleanly is discarded, never reused.
  const finish = async (end: "commit" | "rollback") => {
    life.open = false;
    try {
      await client.query(end);
      client.release();
    } catch (e) {
      client.release(e as Error);
      throw e;
    }
  };
  let beginError: unknown;
  const begun = client.query(sql).catch((e) => {
    beginError = e;
  });
  let result: T;
  try {
    result = await fn(wrap(client, life));
    await begun;
    if (beginError) throw beginError;
  } catch (e) {
    await finish("rollback").catch(() => {});
    throw beginError ?? e;
  }
  if (read) void finish("commit").catch((e) => console.error("[db] closing read transaction failed", e));
  else await finish("commit");
  return result;
}

/**
 * Run fn in a transaction as the signed-in user:
 *  - role app_api (cannot write money/history tables directly; Row Level Security limits it to one institute)
 *  - app.user_id and app.institute_id set, so auth.uid() / auth_institute_id() and the SQL business functions know the caller.
 * Independent reads inside fn should be started together with Promise.all: they share one round trip.
 * Pass { read: true } only when fn writes nothing.
 */
export async function asUser<T>(actor: Actor, fn: (db: Db) => Promise<T>, opts: { read?: boolean } = {}): Promise<T> {
  return transaction(beginSql(actor.userId, actorInstitute(actor), "app_api"), fn, !!opts.read);
}

/**
 * Trusted system work (auth, provisioning, cron, platform admin). Runs as the owner (bypasses RLS).
 * Use only after authorization checks. Pass the acting user (and institute) so audit triggers know who did it.
 */
export async function asSystem<T>(fn: (db: Db) => Promise<T>, acting?: string | Actor): Promise<T> {
  const a: Actor | null = typeof acting === "string" ? { userId: acting } : (acting ?? null);
  return transaction(beginSql(a?.userId ?? null, a ? actorInstitute(a) : null), fn, false);
}

/** Single statement outside a transaction (owner). */
export const sys = wrap(pool);

/** Open a few connections ahead of the first requests (best effort). */
export async function warmPool(n = 3) {
  await Promise.all(Array.from({ length: Math.min(n, config.max ?? n) }, () => pool.query("select pg_sleep(0.05)").catch(() => {})));
}
