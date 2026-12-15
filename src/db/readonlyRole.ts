import type { PoolClient } from "pg";
import { ensureLoginRole } from "./loginRole";

/** Tables the agent may read. Everything else (conversations, traces...) is off limits. */
export const AGENT_READABLE_TABLES = ["suppliers", "purchase_orders", "po_items", "payments"] as const;

/** Creates/updates the `agent_readonly` role from DATABASE_URL_READONLY. Idempotent. */
export async function ensureReadonlyRole(client: PoolClient, readonlyUrl: string): Promise<string> {
  const user = await ensureLoginRole(client, readonlyUrl, "DATABASE_URL_READONLY");
  const role = client.escapeIdentifier(user);
  const tables = AGENT_READABLE_TABLES.map((t) => client.escapeIdentifier(t)).join(", ");
  await client.query(`GRANT SELECT ON ${tables} TO ${role}`);

  // Defense in depth: even if a grant is wrong, every transaction is read-only.
  await client.query(`ALTER ROLE ${role} SET default_transaction_read_only = on`);
  return user;
}
