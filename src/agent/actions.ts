import { and, eq, sql } from "drizzle-orm";
import type { PoolClient } from "pg";
import { writerPool } from "../db/client";
import { pendingActions, purchaseOrders, type actionStatus } from "../db/schema";
import { formatDate } from "../lib/dates";
import type { DeliveryDateProposal } from "../tools/proposeDeliveryDateChange";
import { saveMessages, type AppTx } from "./memory";
import { canUseTool, type Role } from "./roles";

/**
 * Write actions: propose, confirm, then write.
 * The model can only propose. Everything in this file is plain code, and the
 * only write to an order happens in `decideAction`, after a person clicks
 * Confirm, through the column-restricted `po_writer` role.
 */

export type ActionStatus = (typeof actionStatus.enumValues)[number];
export type Decision = "confirm" | "cancel";

export const ACTION_TTL_MINUTES = 10;

/** What the proposal card shows. Every value comes from the database. */
export interface ProposalView {
  id: string;
  poNumber: string;
  supplier: string;
  oldDate: string;
  newDate: string;
  reason: string | null;
  expiresAt: string;
}

export interface DecisionResult {
  id: string;
  status: ActionStatus;
  /** One sentence for the user, written by code from database values. */
  message: string;
}

export class ActionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Saves a validated proposal as a pending action. An older open proposal in the
 * same conversation is closed first, so "make it the 25th instead" can't leave
 * two live Confirm buttons.
 */
export async function createPendingAction(
  tx: AppTx,
  conversationId: string,
  p: DeliveryDateProposal,
): Promise<ProposalView> {
  await tx
    .update(pendingActions)
    .set({ status: "cancelled", decidedAt: sql`now()`, error: "Replaced by a newer proposal." })
    .where(and(eq(pendingActions.conversationId, conversationId), eq(pendingActions.status, "pending")));

  const [po] = await tx
    .select({ id: purchaseOrders.id })
    .from(purchaseOrders)
    .where(eq(purchaseOrders.poNumber, p.po_number));
  if (!po) throw new Error(`Proposed order ${p.po_number} no longer exists`);

  const [row] = await tx
    .insert(pendingActions)
    .values({
      conversationId,
      actionType: "change_delivery_date",
      poId: po.id,
      poNumber: p.po_number,
      oldValue: p.old_date,
      newValue: p.new_date,
      reason: p.reason,
      // Database clock, not DEMO_TODAY: expiry is about real minutes.
      expiresAt: sql`now() + make_interval(mins => ${ACTION_TTL_MINUTES})`,
    })
    .returning({ id: pendingActions.id, expiresAt: pendingActions.expiresAt });

  return {
    id: row!.id,
    poNumber: p.po_number,
    supplier: p.supplier,
    oldDate: p.old_date,
    newDate: p.new_date,
    reason: p.reason,
    expiresAt: row!.expiresAt.toISOString(),
  };
}

interface ActionRow {
  id: string;
  conversation_id: string;
  po_id: number;
  po_number: string;
  old_value: string;
  new_value: string;
  reason: string | null;
  status: ActionStatus;
  error: string | null;
  role: Role;
  is_expired: boolean;
}

/**
 * Applies a person's decision. The order change, the audit row and the action's
 * status are one transaction, and the action row is locked for all of it. So a
 * double click, or Confirm racing Cancel, is decided exactly once: whoever comes
 * second gets the first result back and nothing is written again.
 */
export async function decideAction(id: string, decision: Decision): Promise<DecisionResult> {
  const client = await writerPool().connect();
  let action: ActionRow;
  let outcome: { status: ActionStatus; error: string | null };
  try {
    await client.query("BEGIN");
    action = await lockAction(client, id);
    // The role stored on the conversation, checked again now. Never taken from the request.
    if (!canUseTool(action.role, "propose_delivery_date_change")) {
      throw new ActionError(403, "Your role can't change orders.");
    }
    if (action.status !== "pending") {
      await client.query("ROLLBACK");
      return { id, status: action.status, message: describe(action, action.status, action.error) };
    }

    outcome = await apply(client, action, decision);
    await client.query("UPDATE pending_actions SET status = $2, error = $3, decided_at = now() WHERE id = $1", [
      id,
      outcome.status,
      outcome.error,
    ]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  const message = describe(action, outcome.status, outcome.error);
  await rememberDecision(action, decision, message);
  return { id, status: outcome.status, message };
}

async function lockAction(client: PoolClient, id: string): Promise<ActionRow> {
  const { rows } = await client.query<ActionRow>(
    `SELECT a.id, a.conversation_id, a.po_id, a.po_number, a.old_value, a.new_value, a.reason, a.status, a.error,
            c.role, a.expires_at <= clock_timestamp() AS is_expired
       FROM pending_actions a JOIN conversations c ON c.id = a.conversation_id
      WHERE a.id = $1
        FOR UPDATE OF a`,
    [id],
  );
  if (!rows[0]) throw new ActionError(404, "This change request doesn't exist.");
  return rows[0];
}

async function apply(
  client: PoolClient,
  a: ActionRow,
  decision: Decision,
): Promise<{ status: ActionStatus; error: string | null }> {
  if (a.is_expired) return { status: "expired", error: null };
  if (decision === "cancel") return { status: "cancelled", error: null };

  // Compare-and-set: write only if the order still looks the way the user saw it.
  const updated = await client.query(
    `UPDATE purchase_orders SET expected_delivery_date = $1
      WHERE id = $2 AND po_number = $3 AND expected_delivery_date = $4 AND status NOT IN ('delivered', 'cancelled')`,
    [a.new_value, a.po_id, a.po_number, a.old_value],
  );
  if (updated.rowCount === 0) return { status: "stale", error: await currentState(client, a) };

  await client.query(
    `INSERT INTO audit_log (action_id, conversation_id, role, po_id, po_number, old_value, new_value, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [a.id, a.conversation_id, a.role, a.po_id, a.po_number, a.old_value, a.new_value, a.reason],
  );
  return { status: "confirmed", error: null };
}

async function currentState(client: PoolClient, a: ActionRow): Promise<string> {
  const { rows } = await client.query<{ status: string; expected_delivery_date: string }>(
    "SELECT status, expected_delivery_date FROM purchase_orders WHERE po_number = $1",
    [a.po_number],
  );
  const po = rows[0];
  if (!po) return "The order no longer exists.";
  return `It is now ${po.status.replace(/_/g, " ")}, expected ${formatDate(po.expected_delivery_date)}.`;
}

function describe(a: ActionRow, status: ActionStatus, error: string | null): string {
  switch (status) {
    case "confirmed":
      return `Updated ${a.po_number} expected delivery from ${formatDate(a.old_value)} to ${formatDate(a.new_value)}.`;
    case "cancelled":
      return `Cancelled the change to ${a.po_number}.${error ? ` ${error}` : ""} Nothing was written.`;
    case "expired":
      return `The proposed change to ${a.po_number} expired after ${ACTION_TTL_MINUTES} minutes. Nothing was written.`;
    case "stale":
      return `${a.po_number} changed since the proposal. ${error ?? ""} Nothing was written.`;
    case "pending":
      return `The change to ${a.po_number} is waiting for confirmation.`;
  }
}

/**
 * Adds the decision to conversation memory as a user/assistant pair, so the next
 * turn knows what happened. The decision is already committed, so a failure here
 * must not be reported to the user as a failed change.
 */
async function rememberDecision(a: ActionRow, decision: Decision, message: string): Promise<void> {
  try {
    await saveMessages(a.conversation_id, [
      { role: "user", content: `(clicked ${decision === "confirm" ? "Confirm" : "Cancel"} on change ${a.id})` },
      { role: "assistant", content: [{ type: "text", text: message }] },
    ]);
  } catch (err) {
    console.error(`[actions] decision on ${a.id} was applied but not saved to memory`, err);
  }
}
