import { afterAll, describe, expect, it } from "vitest";
import { decideAction } from "@/agent/actions";
import { handleChat, type ChatResponse } from "@/agent/chat";
import type { MessageParam } from "@/agent/loop";
import { createConversation, loadHistory, saveMessages } from "@/agent/memory";
import type { Role } from "@/agent/roles";
import { POST as cancelRoute } from "@/app/api/actions/[id]/cancel/route";
import { POST as confirmRoute } from "@/app/api/actions/[id]/confirm/route";
import { appPool, closePools, writerPool } from "@/db/client";
import { FakeClaude, reply, text, toolUse } from "./fakeClaude";
import { expectedDate, ordersFingerprint, removeTempOrders, tempOrder, type TempOrder } from "./tempOrder";

const conversationIds: string[] = [];
afterAll(async () => {
  await appPool().query("DELETE FROM audit_log WHERE conversation_id = ANY($1)", [conversationIds]);
  await appPool().query("DELETE FROM conversations WHERE id = ANY($1)", [conversationIds]);
  await removeTempOrders();
  await closePools();
});

const PROPOSE = "propose_delivery_date_change";

/** Runs a real chat turn (fake Claude, real DB) that ends in a proposal: 2026-12-01 -> 2026-12-06. */
async function proposeFor(po: TempOrder, opts: { role?: Role; conversationId?: string; days?: number } = {}) {
  const client = new FakeClaude([
    reply(
      "tool_use",
      toolUse(PROPOSE, { po_number: po.po_number, delay_days: opts.days ?? 5, reason: "Supplier delay" }),
    ),
  ]);
  const res = await handleChat(
    { role: opts.role ?? "warehouse", conversationId: opts.conversationId, message: "It will be late" },
    client,
  );
  conversationIds.push(res.conversationId);
  return res as ChatResponse & { proposal: NonNullable<ChatResponse["proposal"]> };
}

async function actionRow(id: string) {
  return (await appPool().query("SELECT * FROM pending_actions WHERE id = $1", [id])).rows[0];
}
async function auditRows(id: string) {
  return (await appPool().query("SELECT * FROM audit_log WHERE action_id = $1", [id])).rows;
}
const expire = (id: string) =>
  appPool().query("UPDATE pending_actions SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);

/**
 * Opens every writer connection up front. Otherwise the first caller reuses the
 * only open one and finishes while the rest still connect, and nothing overlaps.
 */
const warmWriterPool = () => Promise.all([1, 2, 3, 4, 5].map(() => writerPool().query("SELECT pg_sleep(0.05)")));

function assertAlternates(history: MessageParam[]) {
  expect(history[0]!.role).toBe("user");
  history.forEach((m, i) => expect(m.role, `message ${i}`).toBe(i % 2 === 0 ? "user" : "assistant"));
}

describe("a proposal turn", () => {
  it("saves a pending action and leaves every order unchanged", async () => {
    const po = await tempOrder();
    const before = await ordersFingerprint();
    const res = await proposeFor(po);

    expect(res.outcome).toBe("proposal");
    expect(res.validation.status).toBe("not_applicable");
    expect(res.proposal).toMatchObject({ poNumber: po.po_number, oldDate: "2026-12-01", newDate: "2026-12-06" });
    const row = await actionRow(res.proposal.id);
    expect(row).toMatchObject({ status: "pending", po_id: po.id, old_value: "2026-12-01", reason: "Supplier delay" });
    expect(row.expires_at - row.created_at).toBe(10 * 60 * 1000);
    expect(await ordersFingerprint()).toBe(before);
    expect(await auditRows(res.proposal.id)).toEqual([]);
  });

  it("closes an older open proposal in the same conversation", async () => {
    const po = await tempOrder();
    const first = await proposeFor(po);
    const second = await proposeFor(po, { conversationId: first.conversationId, days: 9 });

    const old = await decideAction(first.proposal.id, "confirm");
    expect(old.status).toBe("cancelled");
    expect(old.message).toContain("Replaced by a newer proposal");
    expect(await expectedDate(po.id)).toBe("2026-12-01");
    expect((await decideAction(second.proposal.id, "confirm")).status).toBe("confirmed");
    expect(await expectedDate(po.id)).toBe("2026-12-10");
  });
});

describe("confirm", () => {
  it("updates only the date, writes one audit row, and tells the next turn", async () => {
    const po = await tempOrder();
    const res = await proposeFor(po);
    const result = await decideAction(res.proposal.id, "confirm");

    expect(result).toEqual({
      id: res.proposal.id,
      status: "confirmed",
      message: `Updated ${po.po_number} expected delivery from 2026-12-01 (Tue) to 2026-12-06 (Sun).`,
    });
    expect(await expectedDate(po.id)).toBe("2026-12-06");
    expect((await actionRow(res.proposal.id)).decided_at).not.toBeNull();
    const audit = await auditRows(res.proposal.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      conversation_id: res.conversationId,
      role: "warehouse",
      po_id: po.id,
      po_number: po.po_number,
      old_value: "2026-12-01",
      new_value: "2026-12-06",
      reason: "Supplier delay",
    });

    // The next request to Claude carries the decision, and roles still alternate.
    const client = new FakeClaude([reply("end_turn", text("Yes, it was updated."))]);
    await handleChat({ role: "warehouse", conversationId: res.conversationId, message: "Did it work?" }, client);
    const sent = client.requests[0]!.messages as MessageParam[];
    assertAlternates(sent);
    expect(JSON.stringify(sent)).toContain(result.message);
  });

  it("is idempotent: a second confirm returns the first result and writes nothing", async () => {
    const po = await tempOrder();
    const { proposal, conversationId } = await proposeFor(po);
    const first = await decideAction(proposal.id, "confirm");
    // Someone changes the order afterwards. A repeated confirm must not undo that.
    await appPool().query("UPDATE purchase_orders SET expected_delivery_date = '2026-12-01' WHERE id = $1", [po.id]);
    const memory = (await loadHistory(conversationId)).length;

    expect(await decideAction(proposal.id, "confirm")).toEqual(first);
    expect(await expectedDate(po.id)).toBe("2026-12-01");
    expect(await auditRows(proposal.id)).toHaveLength(1);
    expect(await loadHistory(conversationId)).toHaveLength(memory);
  });

  it("a double click at the same moment writes once", async () => {
    const po = await tempOrder();
    const { proposal, conversationId } = await proposeFor(po);
    await warmWriterPool();
    const results = await Promise.all([1, 2, 3, 4].map(() => decideAction(proposal.id, "confirm")));
    expect(results.map((r) => r.status)).toEqual(["confirmed", "confirmed", "confirmed", "confirmed"]);
    expect(await auditRows(proposal.id)).toHaveLength(1);
    // Proposal turn (4) + one decision pair (2).
    expect(await loadHistory(conversationId)).toHaveLength(6);
  });

  it("confirm racing cancel: both callers get the same single outcome", async () => {
    const po = await tempOrder();
    const { proposal } = await proposeFor(po);
    await warmWriterPool();
    const [a, b] = await Promise.all([decideAction(proposal.id, "confirm"), decideAction(proposal.id, "cancel")]);
    expect(a.status).toBe(b.status);
    const confirmed = a.status === "confirmed";
    expect(await expectedDate(po.id)).toBe(confirmed ? "2026-12-06" : "2026-12-01");
    expect(await auditRows(proposal.id)).toHaveLength(confirmed ? 1 : 0);
  });

  it("refuses an expired action", async () => {
    const po = await tempOrder();
    const { proposal } = await proposeFor(po);
    await expire(proposal.id);
    const r = await decideAction(proposal.id, "confirm");
    expect(r.status).toBe("expired");
    expect(r.message).toContain("Nothing was written");
    expect(await expectedDate(po.id)).toBe("2026-12-01");
    expect((await actionRow(proposal.id)).status).toBe("expired");
  });

  it("is stale if the date changed since the proposal, and does not overwrite it", async () => {
    const po = await tempOrder();
    const { proposal } = await proposeFor(po);
    await appPool().query("UPDATE purchase_orders SET expected_delivery_date = '2026-12-20' WHERE id = $1", [po.id]);
    const r = await decideAction(proposal.id, "confirm");
    expect(r.status).toBe("stale");
    expect(r.message).toContain("expected 2026-12-20 (Sun)");
    expect(await expectedDate(po.id)).toBe("2026-12-20");
    expect(await auditRows(proposal.id)).toEqual([]);
  });

  it("is stale if the order was delivered since the proposal", async () => {
    const po = await tempOrder();
    const { proposal } = await proposeFor(po);
    await appPool().query("UPDATE purchase_orders SET status = 'delivered' WHERE id = $1", [po.id]);
    expect((await decideAction(proposal.id, "confirm")).status).toBe("stale");
    expect(await expectedDate(po.id)).toBe("2026-12-01");
  });

  it("checks the conversation's stored role again", async () => {
    const po = await tempOrder();
    const { proposal, conversationId } = await proposeFor(po);
    await appPool().query("UPDATE conversations SET role = 'accounts' WHERE id = $1", [conversationId]);
    await expect(decideAction(proposal.id, "confirm")).rejects.toMatchObject({ status: 403 });
    expect(await expectedDate(po.id)).toBe("2026-12-01");
    expect((await actionRow(proposal.id)).status).toBe("pending");
  });
});

describe("cancel", () => {
  it("writes nothing, and a later confirm stays cancelled", async () => {
    const po = await tempOrder();
    const { proposal, conversationId } = await proposeFor(po);
    expect((await decideAction(proposal.id, "cancel")).status).toBe("cancelled");
    expect((await decideAction(proposal.id, "confirm")).status).toBe("cancelled");
    expect(await expectedDate(po.id)).toBe("2026-12-01");
    const history = await loadHistory(conversationId);
    assertAlternates(history);
    expect(JSON.stringify(history.at(-1))).toContain("Nothing was written");
  });
});

describe("action routes", () => {
  const call = async (route: typeof confirmRoute, id: string, body?: unknown) => {
    const req = new Request("http://test", { method: "POST", body: body ? JSON.stringify(body) : undefined });
    const res = await route(req, { params: Promise.resolve({ id }) });
    return { status: res.status, body: await res.json() };
  };

  it("returns 400 for a malformed id and 404 for an unknown one", async () => {
    expect((await call(confirmRoute, "nope")).status).toBe(400);
    expect((await call(cancelRoute, "3f2b8c1e-5d4a-4b6f-9c7d-1a2b3c4d5e6f")).status).toBe(404);
  });

  it("ignores a role, date or order sent in the request body", async () => {
    const po = await tempOrder();
    const { proposal, conversationId } = await proposeFor(po);
    const body = { role: "admin", new_value: "2027-01-01", po_id: 1 };
    await appPool().query("UPDATE conversations SET role = 'accounts' WHERE id = $1", [conversationId]);
    expect((await call(confirmRoute, proposal.id, body)).status).toBe(403);
    await appPool().query("UPDATE conversations SET role = 'warehouse' WHERE id = $1", [conversationId]);
    expect(await call(confirmRoute, proposal.id, body)).toMatchObject({ status: 200, body: { status: "confirmed" } });
    expect(await expectedDate(po.id)).toBe("2026-12-06");
  });
});

describe("saveMessages", () => {
  it("keeps roles alternating when turns are saved at the same moment", async () => {
    const { id } = await createConversation("warehouse");
    conversationIds.push(id);
    const pair = (n: number): MessageParam[] => [
      { role: "user", content: `q${n}` },
      { role: "assistant", content: [{ type: "text", text: `a${n}` }] },
    ];
    await Promise.all([1, 2, 3, 4, 5].map((n) => saveMessages(id, pair(n))));
    const history = await loadHistory(id);
    expect(history).toHaveLength(10);
    assertAlternates(history);
  });
});
