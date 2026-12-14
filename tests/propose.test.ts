import { afterAll, describe, expect, it } from "vitest";
import type { ClaudeSettings } from "@/agent/claude";
import { runAgentTurn, type TurnDeps } from "@/agent/loop";
import type { Role } from "@/agent/roles";
import { buildSystemPrompt } from "@/agent/systemPrompt";
import { closePools } from "@/db/client";
import { runTool, toolContextFor } from "@/tools/index";
import { FakeClaude, reply, text, toolUse } from "./fakeClaude";
import { ordersFingerprint, removeTempOrders, tempOrder } from "./tempOrder";

afterAll(async () => {
  await removeTempOrders();
  await closePools();
});

const PROPOSE = "propose_delivery_date_change";
// Pinned here too, so the boundaries below don't depend on the local .env.
const ctx = (role: Role = "warehouse") => ({ ...toolContextFor(role), today: "2026-11-15" });
const propose = (input: unknown, role: Role = "warehouse") => runTool(PROPOSE, input, ctx(role));

describe("propose_delivery_date_change", () => {
  it("returns old and new date, supplier and reason, without writing", async () => {
    const po = await tempOrder();
    const before = await ordersFingerprint();
    const run = await propose({ po_number: po.po_number, new_date: "2026-12-06", reason: "Supplier delay" });
    expect(run.output).toEqual({
      po_number: po.po_number,
      supplier: expect.any(String),
      old_date: "2026-12-01",
      new_date: "2026-12-06",
      reason: "Supplier delay",
    });
    expect(await ordersFingerprint()).toBe(before);
  });

  it("computes delay_days from the order's current expected date, across month ends", async () => {
    const po = await tempOrder({ expected: "2026-11-28" });
    const later = await propose({ po_number: po.po_number, delay_days: 5 });
    expect(later.output).toMatchObject({ new_date: "2026-12-03", reason: null });
    const earlier = await propose({ po_number: po.po_number, delay_days: -2 });
    expect(earlier.output).toMatchObject({ new_date: "2026-11-26" });
  });

  it("needs exactly one of new_date and delay_days, and a real date", async () => {
    const { po_number } = await tempOrder();
    for (const bad of [
      {},
      { new_date: "2026-12-06", delay_days: 5 },
      { new_date: "2026-02-30" },
      { delay_days: 1.5 },
    ]) {
      expect(await propose({ po_number, ...bad })).toMatchObject({ ok: false, errorCode: "invalid_input" });
    }
  });

  it("refuses an unknown PO", async () => {
    expect(await propose({ po_number: "PO-9999-9999", delay_days: 5 })).toMatchObject({
      ok: false,
      errorCode: "not_found",
    });
  });

  it.each(["delivered", "cancelled"])("refuses a %s order", async (status) => {
    const po = await tempOrder({ status });
    const run = await propose({ po_number: po.po_number, delay_days: 5 });
    expect(run).toMatchObject({ ok: false, errorCode: "not_allowed" });
    expect(run.output.message).toContain(status);
  });

  it("refuses the same date, dates before the order date and dates in the past", async () => {
    const po = await tempOrder();
    const message = async (poNumber: string, input: object) =>
      String((await propose({ po_number: poNumber, ...input })).output.message);
    expect(await message(po.po_number, { new_date: "2026-12-01" })).toContain("nothing to change");
    expect(await message(po.po_number, { delay_days: 0 })).toContain("nothing to change");
    expect(await message(po.po_number, { new_date: "2026-10-31" })).toContain("before");
    expect(await message(po.po_number, { new_date: "2026-11-14" })).toContain("in the past");
    // Already overdue: five days later is still in the past.
    const overdue = await tempOrder({ expected: "2026-11-05" });
    expect(await message(overdue.po_number, { delay_days: 5 })).toContain("2026-11-10, which is in the past");
  });

  it("accepts today and exactly 180 days ahead, refuses 181", async () => {
    const { po_number } = await tempOrder();
    expect((await propose({ po_number, new_date: "2026-11-15" })).ok).toBe(true);
    expect((await propose({ po_number, new_date: "2027-05-14" })).ok).toBe(true);
    expect((await propose({ po_number, new_date: "2027-05-15" })).ok).toBe(false);
  });

  it("accounts is refused by the tool itself, even if it is called", async () => {
    const { po_number } = await tempOrder();
    expect(await propose({ po_number, delay_days: 5 }, "accounts")).toMatchObject({
      ok: false,
      errorCode: "permission_denied",
    });
    expect((await propose({ po_number, delay_days: 5 }, "admin")).ok).toBe(true);
  });
});

describe("proposal turns in the agent loop", () => {
  const settings: ClaudeSettings = { model: "m", effort: "medium", refusalFallback: false };
  const deps = (client: FakeClaude): TurnDeps => ({ client, settings, ctx: ctx() });

  it("ends the turn without calling Claude again, with text written by code", async () => {
    const po = await tempOrder();
    const client = new FakeClaude([reply("tool_use", toolUse(PROPOSE, { po_number: po.po_number, delay_days: 5 }))]);
    const r = await runAgentTurn({ history: [], question: "5 days late" }, deps(client));
    expect(r.outcome).toBe("proposal");
    expect(r.modelCalls).toBe(1);
    expect(r.proposal).toMatchObject({ po_number: po.po_number, new_date: "2026-12-06" });
    expect(r.answer).toContain("2026-12-01 (Tue) to 2026-12-06 (Sun)");
    expect(r.answer).toContain("Nothing has been changed yet");
    expect(r.newMessages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("rejects two proposals in one round and lets Claude ask instead", async () => {
    const [a, b] = [await tempOrder(), await tempOrder()];
    const client = new FakeClaude([
      reply(
        "tool_use",
        toolUse(PROPOSE, { po_number: a.po_number, delay_days: 7 }),
        toolUse(PROPOSE, { po_number: b.po_number, delay_days: 7 }),
      ),
      reply("tool_use", toolUse("ask_clarification", { question: "Which single order?" })),
    ]);
    const r = await runAgentTurn({ history: [], question: "push all orders" }, deps(client));
    expect(r.outcome).toBe("clarification");
    expect(r.proposal).toBeUndefined();
    expect(r.toolRuns.slice(0, 2).map((t) => t.errorCode)).toEqual(["not_allowed", "not_allowed"]);
  });

  it("a question wins over a proposal made in the same round", async () => {
    const po = await tempOrder();
    const client = new FakeClaude([
      reply(
        "tool_use",
        toolUse(PROPOSE, { po_number: po.po_number, delay_days: 7 }),
        toolUse("ask_clarification", { question: "Which order?" }),
      ),
    ]);
    const r = await runAgentTurn({ history: [], question: "q" }, deps(client));
    expect(r.outcome).toBe("clarification");
    expect(r.proposal).toBeUndefined();
    // The history must not say it was proposed.
    expect(JSON.stringify(r.newMessages)).toContain("Nothing was proposed");
  });

  it("a refused proposal goes back to Claude to explain", async () => {
    const po = await tempOrder({ status: "delivered" });
    const client = new FakeClaude([
      reply("tool_use", toolUse(PROPOSE, { po_number: po.po_number, delay_days: 5 })),
      reply("end_turn", text("That order was already delivered.")),
    ]);
    const r = await runAgentTurn({ history: [], question: "q" }, deps(client));
    expect(r.outcome).toBe("answered");
    expect(r.proposal).toBeUndefined();
  });
});

describe("system prompt for changes", () => {
  it("gives proposing roles the next seven weekdays, and tells accounts it can't change orders", () => {
    const warehouse = buildSystemPrompt("warehouse", "2026-11-15", "USD");
    expect(warehouse).toContain("Today is a Sunday");
    expect(warehouse).toContain("Friday 2026-11-20");
    expect(warehouse).toContain("Sunday 2026-11-22");
    const accounts = buildSystemPrompt("accounts", "2026-11-15", "USD");
    expect(accounts).not.toContain("propose_delivery_date_change");
    expect(accounts).toContain("can't change orders");
  });
});
