import type { PoolClient } from "pg";

/**
 * Creates/updates a login role from a connection URL and strips every table
 * grant it has, so the caller can add back only what it needs.
 * Done in code (not a SQL migration) because the password comes from env.
 * Idempotent: safe to run on every migrate.
 */
export async function ensureLoginRole(client: PoolClient, connectionUrl: string, envName: string): Promise<string> {
  const url = new URL(connectionUrl);
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (!/^[a-z_][a-z0-9_]*$/.test(user)) {
    throw new Error(`Username "${user}" in ${envName} must be a simple lowercase identifier`);
  }
  if (!password) throw new Error(`${envName} must include a password`);

  const { rows } = await client.query<{ db: string; me: string }>(
    "SELECT current_database() AS db, current_user AS me",
  );
  // Pointing this URL at the owner would reset the app's own role instead of a restricted one.
  if (rows[0]!.me === user) throw new Error(`${envName} must not use the app's own user "${user}"`);

  const role = client.escapeIdentifier(user);
  const pwd = client.escapeLiteral(password);
  const db = client.escapeIdentifier(rows[0]!.db);

  const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [user]);
  if (exists.rowCount === 0) {
    await client.query(`CREATE ROLE ${role} LOGIN PASSWORD ${pwd}`);
  } else {
    await client.query(`ALTER ROLE ${role} LOGIN PASSWORD ${pwd}`);
  }

  // Start from zero. Revoking a table privilege also revokes its column-level grants.
  await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
  await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${role}`);
  await client.query(`GRANT CONNECT ON DATABASE ${db} TO ${role}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  // A runaway query is cut off quickly.
  await client.query(`ALTER ROLE ${role} SET statement_timeout = '3s'`);
  return user;
}
