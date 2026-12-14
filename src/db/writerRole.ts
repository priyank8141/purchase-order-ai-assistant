import type { PoolClient } from "pg";
import { ensureLoginRole } from "./loginRole";

/**
 * Creates/updates the `po_writer` role from DATABASE_URL_WRITER. Idempotent.
 * Only the confirm/cancel code uses this role; the agent never does. It can
 * change one column of one ERP table, decide a pending action, and append to
 * the audit log. It cannot edit a proposal's contents or rewrite the audit log.
 */
export async function ensureWriterRole(client: PoolClient, writerUrl: string, readonlyUrl: string): Promise<string> {
  // Same user for both would hand these write grants to the agent.
  if (new URL(writerUrl).username === new URL(readonlyUrl).username) {
    throw new Error("DATABASE_URL_WRITER and DATABASE_URL_READONLY must use different users");
  }
  const user = await ensureLoginRole(client, writerUrl, "DATABASE_URL_WRITER");
  const role = client.escapeIdentifier(user);

  await client.query(
    `GRANT SELECT (id, po_number, status, expected_delivery_date), UPDATE (expected_delivery_date)
       ON purchase_orders TO ${role}`,
  );
  // Same transaction as the order change, so an order can't be updated while its action still looks pending.
  await client.query(`GRANT SELECT, UPDATE (status, decided_at, error) ON pending_actions TO ${role}`);
  await client.query(`GRANT SELECT (id, role) ON conversations TO ${role}`);
  await client.query(`GRANT INSERT ON audit_log TO ${role}`);
  return user;
}
