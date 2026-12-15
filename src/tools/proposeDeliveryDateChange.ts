import { z } from "zod";
import { addDays, daysBetween } from "../lib/dates";
import { isoDate } from "./common";
import { defineTool } from "./defineTool";
import { ToolError } from "./errors";

/** Furthest a delivery can be moved, counted from today. */
export const MAX_DAYS_AHEAD = 180;

/** What the tool returns and the app saves as a pending action. */
export interface DeliveryDateProposal {
  po_number: string;
  supplier: string;
  old_date: string;
  new_date: string;
  reason: string | null;
}

const refuse = (code: "not_found" | "not_allowed" | "invalid_input", message: string) =>
  new ToolError(code, `${message} Explain this to the user. Do not choose a different date or order yourself.`);

/**
 * A terminal tool that only reads and validates. It never writes: the app saves
 * the result as a pending action, and a person has to confirm it.
 */
export const proposeDeliveryDateChange = defineTool({
  name: "propose_delivery_date_change",
  description:
    "Propose a new expected delivery date for ONE purchase order. This does NOT change anything: the user sees a card " +
    "and must click Confirm. Give exactly one of new_date or delay_days. Use delay_days for wording like '5 days late' " +
    "(counted from the order's current expected date), so you never calculate a date yourself. Never call it more than " +
    "once per question; if the user wants to change several orders, use ask_clarification to ask which single one.",
  input: z
    .object({
      po_number: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^PO-\d{4}-\d{4}$/, "PO numbers look like PO-2026-0042")
        .describe("Exact PO number, format PO-YYYY-NNNN."),
      new_date: isoDate.optional().describe("The new expected delivery date (YYYY-MM-DD)."),
      delay_days: z
        .number()
        .int()
        .min(-365)
        .max(365)
        .optional()
        .describe("Days to move the current expected date: 5 = five days later, -2 = two days earlier."),
      reason: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("The reason the user gave, in a few words. Omit it if they gave none; never make one up."),
    })
    .refine((i) => (i.new_date === undefined) !== (i.delay_days === undefined), {
      message: "Give exactly one of new_date or delay_days",
    }),
  async run({ po_number, new_date, delay_days, reason }, ctx) {
    const { rows } = await ctx.db.query<{
      supplier: string;
      status: string;
      order_date: string;
      expected_delivery_date: string;
    }>(
      `SELECT s.name AS supplier, po.status, po.order_date, po.expected_delivery_date
         FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id
        WHERE po.po_number = $1`,
      [po_number],
    );
    const po = rows[0];
    if (!po) throw refuse("not_found", `No purchase order ${po_number} exists.`);
    if (po.status === "delivered" || po.status === "cancelled") {
      throw refuse("not_allowed", `${po_number} is already ${po.status}, so its delivery date can't be changed.`);
    }

    const oldDate = po.expected_delivery_date;
    const newDate = new_date ?? addDays(oldDate, delay_days!);
    if (newDate === oldDate) {
      throw refuse("invalid_input", `${po_number} is already expected on ${oldDate}, so there is nothing to change.`);
    }
    if (newDate < po.order_date) {
      throw refuse("invalid_input", `${newDate} is before ${po_number} was ordered (${po.order_date}).`);
    }
    if (newDate < ctx.today) {
      throw refuse(
        "invalid_input",
        `The new date would be ${newDate}, which is in the past (today is ${ctx.today}). ` +
          `${po_number} is currently expected on ${oldDate}.`,
      );
    }
    if (daysBetween(ctx.today, newDate) > MAX_DAYS_AHEAD) {
      throw refuse("invalid_input", `${newDate} is more than ${MAX_DAYS_AHEAD} days from today (${ctx.today}).`);
    }

    const proposal: DeliveryDateProposal = {
      po_number,
      supplier: po.supplier,
      old_date: oldDate,
      new_date: newDate,
      reason: reason ?? null,
    };
    return { ...proposal };
  },
});
