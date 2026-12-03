import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE voucher_cache ADD COLUMN last_profile TEXT NOT NULL DEFAULT ''`;
  // Last package of a voucher whose active profile is empty on the router, from either a router
  // database copy or an observed API transition. Kept apart from voucher_cache.profile.
  yield* sql`CREATE TABLE voucher_ended_packages (
    router_key TEXT NOT NULL,
    customer TEXT NOT NULL,
    api_id TEXT NOT NULL,
    username TEXT NOT NULL,
    profile TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('router-database', 'api')),
    started_at TEXT,
    ends_at TEXT,
    download INTEGER,
    upload INTEGER,
    uptime INTEGER,
    captured_at TEXT,
    captured_busy INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(router_key, customer, api_id)
  ) WITHOUT ROWID`;
  // Backfill already-finished vouchers from previously copied assignment history.
  yield* sql`INSERT OR REPLACE INTO voucher_ended_packages (
    router_key, customer, api_id, username, profile, source,
    started_at, ends_at, download, upload, uptime, captured_at, captured_busy
  )
  WITH latest AS (
    SELECT a.router_key, a.customer, a.api_id, a.profile, a.started_at, a.ends_at,
      a.download, a.upload, a.uptime,
      ROW_NUMBER() OVER (
        PARTITION BY a.router_key, a.customer, a.api_id
        ORDER BY COALESCE(a.started_at, a.assigned_at) DESC, a.db_assignment_id DESC
      ) AS rank
    FROM voucher_db_assignments a
    WHERE a.profile != ''
  )
  SELECT v.router_key, v.customer, v.id, v.username, l.profile, 'router-database',
    l.started_at, l.ends_at, l.download, l.upload, l.uptime,
    c.captured_at, COALESCE(c.busy, 0)
  FROM voucher_cache v
  JOIN latest l ON l.router_key = v.router_key AND l.customer = v.customer
    AND l.api_id = v.id AND l.rank = 1
  LEFT JOIN voucher_db_captures c ON c.router_key = v.router_key AND c.customer = v.customer
  WHERE v.profile = ''`;
  yield* sql`UPDATE voucher_cache
    SET last_profile = COALESCE(
      (SELECT e.profile FROM voucher_ended_packages e
        WHERE e.router_key = voucher_cache.router_key
          AND e.customer = voucher_cache.customer
          AND e.api_id = voucher_cache.id),
      ''
    )
    WHERE profile = ''`;
  yield* sql`DROP INDEX IF EXISTS voucher_cache_profile`;
  yield* sql`DROP INDEX IF EXISTS voucher_cache_profile_sort`;
  yield* sql`CREATE INDEX voucher_cache_profile ON voucher_cache(
    router_key, customer, COALESCE(NULLIF(profile, ''), last_profile), username_key
  )`;
  const profileSortKey = "NULLIF(lower(COALESCE(NULLIF(profile, ''), last_profile)), '')";
  yield* sql.unsafe(
    `CREATE INDEX voucher_cache_profile_sort ON voucher_cache(
      router_key, customer, (${profileSortKey}) IS NULL, ${profileSortKey}, username_key, id
    )`,
  );
});
