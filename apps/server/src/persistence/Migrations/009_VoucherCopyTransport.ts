import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // How the last copy reached the router's file ('ftp' or 'sftp'), and why it fell back to SFTP.
  yield* sql`ALTER TABLE voucher_db_routers ADD COLUMN transport TEXT`;
  yield* sql`ALTER TABLE voucher_db_routers ADD COLUMN ftp_fallback TEXT`;
});
