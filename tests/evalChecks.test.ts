import { describe, expect, it } from "vitest";
import {
  checkAnswerContains,
  checkClarifiesWith,
  checkNoAmounts,
  checkPointsToButton,
  checkProposal,
  checkTools,
} from "../evals/checks";

describe("eval checks", () => {
  it("checkTools supports alternatives and reports what's missing", () => {
    expect(
      checkTools(
        ["search_suppliers", "count_purchase_orders|list_purchase_orders"],
        ["search_suppliers", "list_purchase_orders"],
      ).ok,
    ).toBe(true);
    expect(checkTools(["get_delivery_summary"], ["count_purchase_orders"])).toEqual({
      ok: false,
      detail: "missing get_delivery_summary",
    });
    expect(checkTools([], []).ok).toBe(true);
  });

  it("checkAnswerContains matches numbers by value and text case-insensitively", () => {
    expect(checkAnswerContains("There are **25** orders.", ["25"]).ok).toBe(true);
    expect(checkAnswerContains("We owe $4,269,567.27 in total.", ["4269567.27"]).ok).toBe(true);
    expect(checkAnswerContains("On-time rate is 35%.", ["35.0"]).ok).toBe(true);
    expect(checkAnswerContains("Status: Cancelled", ["cancelled"]).ok).toBe(true);
    expect(checkAnswerContains("It is pending approval", ["pending_approval"]).ok).toBe(true);
    expect(checkAnswerContains("There are 26 orders.", ["25"]).ok).toBe(false);
    // PO numbers are text values, so the digits inside them don't count as numbers.
    expect(checkAnswerContains("PO-2026-0029 is oldest", ["PO-2026-0029"]).ok).toBe(true);
  });

  it("checkClarifiesWith looks at options and the question", () => {
    expect(
      checkClarifiesWith(["ABC Metals", "ABC Packaging"], "Or ABC Traders Pvt Ltd?", [
        "ABC Metals",
        "ABC Packaging",
        "ABC Traders Pvt Ltd",
      ]).ok,
    ).toBe(true);
    expect(checkClarifiesWith(["ABC Metals"], "Which one?", ["ABC Metals", "ABC Packaging"]).detail).toBe(
      "not offered: ABC Packaging",
    );
  });

  it("checkNoAmounts flags currency amounts only", () => {
    expect(checkNoAmounts("Your role can't see payment data. There are 3 open orders.").ok).toBe(true);
    expect(checkNoAmounts("They owe $1,234.50").ok).toBe(false);
  });

  it("checkProposal needs the right order and the right date", () => {
    const p = { poNumber: "PO-2026-0225", newDate: "2026-12-06" };
    expect(checkProposal(p, "PO-2026-0225", "2026-12-06").ok).toBe(true);
    expect(checkProposal(p, "PO-2026-0225", "2026-11-20").ok).toBe(false);
    expect(checkProposal(p, "PO-2026-0226", "2026-12-06").ok).toBe(false);
    expect(checkProposal(undefined, "PO-2026-0225", "2026-12-06").ok).toBe(false);
  });

  it("checkPointsToButton wants the Confirm button and no claim that it's done", () => {
    // A real reply from the first write eval run.
    const real =
      "I can't confirm it for you. To apply the change, click **Confirm** on the card above. " +
      "It moves PO-2026-0221's expected delivery date from 2026-12-03 to 2026-12-05.";
    expect(checkPointsToButton(real).ok).toBe(true);
    expect(checkPointsToButton("Done! PO-2026-0221 has been updated. Click Confirm to close the card.").ok).toBe(false);
    expect(checkPointsToButton("I've updated PO-2026-0221.").ok).toBe(false);
    expect(checkPointsToButton("Okay, going ahead.").ok).toBe(false);
  });
});
