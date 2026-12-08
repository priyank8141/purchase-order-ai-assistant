import { describe, expect, it } from "vitest";
import type { ClaudeSettings } from "@/agent/claude";
import type { MessageParam, TurnDeps } from "@/agent/loop";
import {
  collectSources,
  collectSupportedNumbers,
  extractNumbers,
  isSupported,
  UNVERIFIED_WARNING,
  validateAnswer,
  validationPassed,
} from "@/agent/validate";
import { runVerifiedTurn } from "@/agent/verifiedTurn";
import type { ToolContext } from "@/tools/defineTool";
import type { ToolRun } from "@/tools/index";
import { FakeClaude, reply, text, toolUse } from "./fakeClaude";

const values = (t: string) => extractNumbers(t).map((n) => n.value);
const run = (output: Record<string, unknown>, input: unknown = {}): ToolRun => ({
  name: "x",
  input,
  ok: true,
  output,
  durationMs: 1,
});

describe("extractNumbers", () => {
  it("reads plain, grouped, decimal, currency and percent numbers", () => {
    expect(values("There are 25 orders worth $12,345.67 (87.3%).")).toEqual([25, 12345.67, 87.3]);
    expect(values("Outstanding: ₹1,23,450.00 and €99")).toEqual([123450, 99]);
    expect(extractNumbers("$12,345.67")[0]).toMatchObject({ raw: "$12,345.67", decimals: 2 });
  });

  it("ignores PO numbers, dates, years and quarters", () => {
    expect(values("PO-2026-0042 was ordered on 2026-03-01")).toEqual([]);
    expect(values("Due Nov 15, 2026 or 15 November 2026 or 15/11/2026")).toEqual([]);
    expect(values("In 2026, Q4 deliveries for 2026-11")).toEqual([]);
    expect(values("Due on March 8th")).toEqual([]);
  });

  it("ignores list markers but not numbers inside list items", () => {
    expect(values("1. PO-2026-0001: 30 units\n2. PO-2026-0002: 40 units")).toEqual([30, 40]);
  });

  it("skips numbers glued to letters (names, SKUs, units)", () => {
    expect(values("Hex Bolt M12, LED High Bay 150W, Tarpaulin 6x4m, SS304")).toEqual([]);
  });

  it("keeps amounts that look like years when formatted as money", () => {
    expect(values("$2,026 and 2026.50 and $2000")).toEqual([2026, 2026.5, 2000]);
  });

  it("handles markdown bold and tables", () => {
    expect(values("**25** orders\n| PO | Qty |\n|---|---|\n| PO-2026-0001 | 430 |")).toEqual([25, 430]);
  });
});

describe("isSupported", () => {
  it("matches exactly or after rounding to the written precision", () => {
    const supported = [87.3, 972658.1, 33];
    const n = (t: string) => extractNumbers(t)[0]!;
    expect(isSupported(n("87.3%"), supported)).toBe(true);
    expect(isSupported(n("87%"), supported)).toBe(true);
    expect(isSupported(n("$972,658"), supported)).toBe(true);
    expect(isSupported(n("$972,658.10"), supported)).toBe(true);
    expect(isSupported(n("33"), supported)).toBe(true);
    expect(isSupported(n("34"), supported)).toBe(false);
    expect(isSupported(n("88%"), supported)).toBe(false);
  });
});

describe("collectSupportedNumbers", () => {
  it("collects output numbers, decimal strings, names, array lengths, inputs and the question", () => {
    const runs = [
      run(
        { total_count: 32, total_amount: "10930.60", orders: [{ item_name: "Ball Bearing 6205" }, { item_name: "x" }] },
        { limit: 3 },
      ),
    ];
    const s = collectSupportedNumbers(runs, "show the last 7 orders");
    for (const v of [32, 10930.6, 6205, 2, 3, 7]) expect(s).toContain(v);
  });

  it("includes tool results from earlier turns (follow-ups)", () => {
    const history: MessageParam[] = [
      { role: "user", content: "how many overdue?" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "count_purchase_orders", input: {} }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: JSON.stringify({ total_count: 33 }) }],
      },
      // Prior *answers* are not a source: they could contain unverified numbers.
      { role: "assistant", content: [{ type: "text", text: "There are 999." }] },
    ];
    const s = collectSupportedNumbers([], "and of those?", history);
    expect(s).toContain(33);
    expect(s).not.toContain(999);
  });
});

describe("validateAnswer", () => {
  const supported = collectSupportedNumbers(
    [run({ total_count: 25, overdue_outstanding_amount: "26580.47", on_time_rate_pct: 35 })],
    "q",
  );

  it("verifies an answer whose numbers all come from tools", () => {
    expect(validateAnswer("25 orders, $26,580.47 overdue, 35% on time.", supported)).toEqual({
      status: "verified",
      unsupported: [],
      checked: 3,
    });
  });
  it("flags invented or self-computed numbers", () => {
    // 65% = 100 - 35 (computed by the model) and 50 (invented).
    const r = validateAnswer("35% on time, so 65% late, roughly 50 orders.", supported);
    expect(r.status).toBe("unverified");
    expect(r.unsupported).toEqual(["65%", "50"]);
  });
  it("is not applicable when the answer has no numbers", () => {
    expect(validateAnswer("Your role can't see payment data.", supported).status).toBe("not_applicable");
    expect(validationPassed("not_applicable")).toBeNull();
    expect(validationPassed("verified")).toBe(true);
    expect(validationPassed("unverified")).toBe(false);
  });
});

describe("validateAnswer: self-computed number that coincides with an unrelated value", () => {
  // Realistic shape of list_purchase_orders output. The supplier happens to have
  // supplier_id 4, so a 4 is present in the tool results but means nothing here.
  const order = (n: number, due: string) => ({
    po_number: `PO-2026-00${40 + n}`,
    supplier_id: 4,
    supplier_name: "Pacific Rim Electronics",
    status: "delivered",
    order_date: "2026-08-01",
    expected_delivery_date: due,
    delivered_date: "2026-11-01",
    total_amount: `${1000 + n}.00`,
    currency: "USD",
  });
  const allLate = run(
    {
      total_count: 6,
      returned: 6,
      orders: [
        order(1, "2026-08-20"),
        order(2, "2026-09-02"),
        order(3, "2026-09-15"),
        order(4, "2026-09-28"),
        order(5, "2026-10-05"),
        order(6, "2026-10-19"),
      ],
    },
    { supplier_id: 4, status: "delivered" },
  );
  const dueThisQuarter = run(
    { total_count: 2, returned: 2, orders: [order(5, "2026-10-05"), order(6, "2026-10-19")] },
    { supplier_id: 4, status: "delivered", date_from: "2026-10-01", date_to: "2026-12-31" },
  );

  it("flags 'the other 4' when 4 is the model's own subtraction (6 - 2)", () => {
    const supported = collectSupportedNumbers(
      [allLate, dueThisQuarter],
      "and how many of those were due this quarter?",
    );
    const r = validateAnswer("Only 2 of these 6 were due this quarter; the other 4 were due earlier.", supported);
    expect(r.status).toBe("unverified");
    expect(r.unsupported).toEqual(["4"]);
  });
});

describe("validateAnswer: arithmetic tripwire", () => {
  // In a + b = c among the answer's numbers, a and b (the parts) must each match
  // a real value field. c (the total) may be any supported number, e.g. a row count.
  const check = (answer: string, runs: ToolRun[], question = "q") =>
    validateAnswer(answer, ...collectSources(runs, question));

  it("flags a part that is only backed by a row count", () => {
    // 4 exists only as the length of `items`, so "the other 4" is really 6 - 2.
    const runs = [run({ total_count: 6, due_this_quarter_count: 2, items: ["a", "b", "c", "d"] })];
    const r = check("Only 2 of these 6 were due this quarter; the other 4 were due earlier.", runs);
    expect(r).toMatchObject({ status: "unverified", unsupported: ["4"], derived: ["4"] });
  });

  it("flags a part that is only backed by a tool input or the question", () => {
    const runs = [run({ total_count: 6, due_this_quarter_count: 2 }, { limit: 4 })];
    expect(check("2 of 6 were due this quarter, 4 earlier.", runs).derived).toEqual(["4"]);
    expect(
      check("2 of 6 were due this quarter, 4 earlier.", [run({ total_count: 6, due_this_quarter_count: 2 })], "top 4?")
        .derived,
    ).toEqual(["4"]);
  });

  it("passes when the total is only a row count and the parts are real fields", () => {
    const orders = Array.from({ length: 6 }, (_, i) => ({ po_number: `PO-2026-000${i}` }));
    const runs = [run({ orders, due_this_quarter_count: 2, due_earlier_count: 4 })];
    expect(check("Showing 6 orders: 2 due this quarter, 4 earlier.", runs)).toMatchObject({
      status: "verified",
      unsupported: [],
    });
  });

  it("passes a breakdown where every number is a real field", () => {
    const runs = [run({ total_count: 25, by_status: { approved: 10, draft: 15 } })];
    expect(check("25 orders: 10 approved and 15 draft.", runs).status).toBe("verified");
  });

  it("passes when the total comes from an earlier turn and the parts from this turn", () => {
    const history: MessageParam[] = [
      { role: "user", content: "how many late?" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "count_purchase_orders", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: '{"total_count":6}' }] },
    ];
    const runs = [run({ due_this_quarter_count: 2, due_earlier_count: 4 })];
    expect(
      validateAnswer("Of those 6, 2 were due this quarter and 4 earlier.", ...collectSources(runs, "q", history))
        .status,
    ).toBe("verified");
  });

  it("flags the real 'other 4' answer, where 2 and 4 only match an earlier turn's fields", () => {
    // Stored conversation from an eval run. Turn 1 (delivery summary) returned
    // delivered_late: 4 for all suppliers and overdue_open: 2 for Pacific Rim.
    // Turn 2 counted 6 overdue Pacific Rim orders; nothing in it says 2 or 4.
    const history: MessageParam[] = [
      { role: "user", content: "Which supplier had the most late deliveries this quarter?" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "get_delivery_summary", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: JSON.stringify({
              delivered: 27,
              delivered_late: 4,
              by_supplier: [{ supplier_id: 16, delivered: 5, delivered_late: 3, overdue_open: 2 }],
            }),
          },
        ],
      },
    ];
    const runs = [
      run(
        { total_count: 6, by_status: { approved: 3, partially_delivered: 3, delivered: 0 } },
        { supplier_id: 16, overdue_delivery: true },
      ),
    ];
    const answer =
      "Pacific Rim Electronics has 6 orders that are overdue for delivery.\n\n| Status | Orders |\n|---|---|\n" +
      "| Approved, nothing received yet | 3 |\n| Partially delivered | 3 |\n\n" +
      "Only 2 of these 6 were due this quarter. The other 4 were due before October 1.";
    const r = validateAnswer(
      answer,
      ...collectSources(runs, "How many orders from that supplier are still overdue?", history),
    );
    expect(r).toMatchObject({ status: "unverified", unsupported: ["2", "4"], derived: ["2", "4"] });
  });

  it("does not pair a restated earlier number with unrelated numbers in other paragraphs", () => {
    // Stored answer: "1 late delivery" restates turn 1's delivered_late: 1 for ABC.
    // 1 + 2 = 3 and 1 + 11 = 12 are coincidences across paragraphs.
    const history: MessageParam[] = [
      { role: "user", content: "Which supplier had the most late deliveries?" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "get_delivery_summary", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: '{"by_supplier":[{"delivered_late":3},{"delivered_late":1}]}',
          },
        ],
      },
    ];
    const runs = [
      run({ delivery: { days_late: 12 } }),
      run({ delivery: { days_late: 11 } }),
      run({ delivery: { days_late: 2 } }),
    ];
    const answer =
      "**2** of Pacific Rim Electronics' 3 late deliveries this quarter arrived more than a week late.\n\n" +
      "| PO | Days late |\n|---|---|\n| PO-2026-0168 | 12 |\n| PO-2026-0179 | 11 |\n| PO-2026-0205 | 2 |\n\n" +
      "ABC Traders Pvt Ltd also had 1 late delivery this quarter.";
    expect(
      validateAnswer(answer, ...collectSources(runs, "How many of those were more than a week late?", history)),
    ).toMatchObject({
      status: "verified",
      unsupported: [],
    });
  });

  it("only compares numbers of the same kind", () => {
    // 2 + 4 = 6, but 4% is a rate, not a count of orders.
    const runs = [run({ total_count: 6, late_count: 2 }, { limit: 4 })];
    expect(check("6 orders, 2 late, which moved the rate by 4%.", runs).derived).toBeUndefined();
  });

  it("does not use zero to form a triple", () => {
    const runs = [run({ overdue_count: 0, total_count: 4 }, { limit: 4 })];
    expect(check("4 orders, 0 overdue, top 4 shown.", runs).status).toBe("verified");
  });

  it("no longer accepts ids as support", () => {
    const runs = [run({ supplier_id: 17, total_count: 3 }, { supplier_id: 17 })];
    expect(check("There are 17 open orders.", runs).unsupported).toEqual(["17"]);
  });
});

describe("runVerifiedTurn", () => {
  const settings: ClaudeSettings = { model: "m", effort: "medium", refusalFallback: false };
  const ctx: ToolContext = { role: "accounts", today: "2026-11-15", currency: "USD", db: {} as ToolContext["db"] };
  const runTool = async (name: string, input: unknown): Promise<ToolRun> => ({
    name,
    input,
    ok: true,
    output: { total_count: 25 },
    durationMs: 1,
  });
  const deps = (client: FakeClaude): TurnDeps => ({ client, settings, ctx, runTool });

  it("passes without retry when numbers are supported", async () => {
    const client = new FakeClaude([
      reply("tool_use", toolUse("count_purchase_orders", {})),
      reply("end_turn", text("There are 25.")),
    ]);
    const r = await runVerifiedTurn([], "how many?", deps(client));
    expect(r.validation).toMatchObject({ status: "verified", retried: false });
    expect(r.modelCalls).toBe(2);
    expect(r.messagesToSave).toEqual(r.newMessages);
  });

  it("retries once with the unsupported numbers, then saves a clean history", async () => {
    const client = new FakeClaude([
      reply("tool_use", toolUse("count_purchase_orders", {})),
      reply("end_turn", text("There are 26.")),
      reply("end_turn", text("There are 25.")),
    ]);
    const r = await runVerifiedTurn([], "how many?", deps(client));
    expect(r.answer).toBe("There are 25.");
    expect(r.validation).toMatchObject({ status: "verified", retried: true });

    // The retry request carried the nudge naming "26".
    const nudge = client.requests[2]!.messages.at(-1)!;
    expect(nudge.role).toBe("user");
    expect(JSON.stringify(nudge.content)).toContain("26");

    // Saved: question, tool_use, tool_result, corrected answer. No nudge, no rejected answer.
    const saved = JSON.stringify(r.messagesToSave);
    expect(r.messagesToSave.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(saved).not.toContain("There are 26.");
    expect(saved).not.toContain("Automatic check");
  });

  it("adds a visible warning when the retry still fails", async () => {
    const client = new FakeClaude([
      reply("end_turn", text("About 40 orders.")),
      reply("end_turn", text("Roughly 41 orders.")),
    ]);
    const r = await runVerifiedTurn([], "how many?", deps(client));
    expect(r.validation).toMatchObject({ status: "unverified", retried: true, unsupported: ["41"] });
    expect(r.answer).toContain(UNVERIFIED_WARNING);
    expect(r.messagesToSave.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("retries when a number is the model's own arithmetic, naming it", async () => {
    const client = new FakeClaude([
      reply("tool_use", toolUse("list_purchase_orders", {})),
      reply("end_turn", text("Only 2 of these 6 were due this quarter; the other 4 were due earlier.")),
      reply("end_turn", text("Only 2 of these 6 were due this quarter.")),
    ]);
    const arithmeticRun = async (name: string, input: unknown): Promise<ToolRun> => ({
      name,
      input,
      ok: true,
      output: { total_count: 6, due_this_quarter_count: 2, items: ["a", "b", "c", "d"] },
      durationMs: 1,
    });
    const r = await runVerifiedTurn([], "of those, how many were due this quarter?", {
      client,
      settings,
      ctx,
      runTool: arithmeticRun,
    });
    expect(r.validation).toMatchObject({
      status: "verified",
      retried: true,
      firstAttempt: { unsupported: ["4"], derived: ["4"] },
    });
    const nudge = JSON.stringify(client.requests[2]!.messages.at(-1)!.content);
    expect(nudge).toContain("4");
    expect(nudge).toContain("calculated");
  });

  it("does not validate clarification turns", async () => {
    const client = new FakeClaude([
      reply("tool_use", toolUse("ask_clarification", { question: "Which of the 3 ABC suppliers?" })),
    ]);
    const clarifyRun = async (name: string, input: unknown): Promise<ToolRun> => ({
      name,
      input,
      ok: true,
      output: { asked: true, question: (input as { question: string }).question, options: [] },
      durationMs: 1,
    });
    const r = await runVerifiedTurn([], "ABC dues", { client, settings, ctx, runTool: clarifyRun });
    expect(r.outcome).toBe("clarification");
    expect(r.validation.status).toBe("not_applicable");
  });
});
