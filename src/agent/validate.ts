import type { ToolRun } from "../tools/index";
import type { MessageParam } from "./loop";

/**
 * Response validation: every number Claude states must come from data it was
 * given. This catches invented or self-computed numbers (sums, differences,
 * estimates). An arithmetic tripwire also catches self-computed numbers that
 * only match by coincidence. It cannot catch a correct number attached to the
 * wrong label; see the README for limits.
 */

export interface ExtractedNumber {
  /** As written in the text, e.g. "$12,345.67" or "87%". */
  raw: string;
  value: number;
  /** Decimal places as written; matching rounds the source value to this precision. */
  decimals: number;
}

const MONTHS =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

/** Spans removed before extraction: identifiers and dates are not "numbers" to verify. */
const IGNORED_SPANS: RegExp[] = [
  /\bPO-\d{4}-\d{4}\b/gi, // PO numbers
  /\bSUP-\d+\b/gi, // supplier codes
  /\b\d{4}-\d{2}-\d{2}\b/g, // 2026-11-15
  /\b\d{4}-\d{2}\b/g, // 2026-11
  /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, // 15/11/2026
  new RegExp(`\\b(?:${MONTHS})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, "gi"), // Nov 15, 2026
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${MONTHS})\\.?(?:,?\\s+\\d{4})?\\b`, "gi"), // 15 November 2026
  /\bQ[1-4]\b/gi, // quarters
  /^\s*\d+[.)]\s/gm, // markdown list markers "1. "
];

/**
 * A standalone number: optional currency symbol, thousands separators (Western
 * or Indian grouping), decimals, optional %. Numbers glued to letters (M12,
 * 150W, 6x4m) are part of names and skipped.
 */
const NUMBER = /(?<![\w./])([$₹€£]\s?)?(\d{1,3}(?:,\d{2,3})+|\d+)(?:\.(\d+))?(\s?%)?(?![\w])/g;

export function extractNumbers(text: string): ExtractedNumber[] {
  let cleaned = text;
  for (const re of IGNORED_SPANS) cleaned = cleaned.replace(re, " ");
  const out: ExtractedNumber[] = [];
  for (const m of cleaned.matchAll(NUMBER)) {
    const [raw, currency, intPart, decPart] = m;
    const grouped = intPart!.includes(",");
    const value = Number(`${intPart!.replace(/,/g, "")}${decPart ? `.${decPart}` : ""}`);
    // A bare 4-digit year ("in 2026") is a date, not a quantity.
    if (!currency && !grouped && !decPart && value >= 1900 && value <= 2100) continue;
    out.push({ raw: raw.trim(), value, decimals: decPart?.length ?? 0 });
  }
  return out;
}

/**
 * Numbers Claude could legitimately cite this turn, as two lists:
 * - supported: every source (values, row counts, numbers in names, tool inputs, the question);
 * - values: only numeric fields of this turn's tool results, the strongest evidence.
 * Ids (`id`, `*_id`) are labels, not quantities, so they support nothing.
 */
export type Sources = [supported: number[], values: number[]];

const isIdKey = (key: string) => key === "id" || key.endsWith("_id");

export function collectSources(runs: ToolRun[], question: string, history: MessageParam[] = []): Sources {
  const supported: number[] = [];
  const values: number[] = [];
  /** `isResult`: numbers here are real fields of this turn's tool results. */
  const walk = (v: unknown, isResult: boolean): void => {
    if (typeof v === "number" && Number.isFinite(v)) {
      supported.push(v);
      if (isResult) values.push(v);
    } else if (typeof v === "string") {
      if (/^-?\d+(\.\d+)?$/.test(v)) {
        // Decimal amounts like "12345.67".
        supported.push(Number(v));
        if (isResult) values.push(Number(v));
      } else for (const n of extractNumbers(v)) supported.push(n.value); // numbers inside names
    } else if (Array.isArray(v)) {
      supported.push(v.length); // derived: "showing 5 orders"
      v.forEach((x) => walk(x, isResult));
    } else if (v && typeof v === "object") {
      for (const [key, x] of Object.entries(v)) if (!isIdKey(key)) walk(x, isResult);
    }
  };

  for (const run of runs) {
    walk(run.output, true);
    walk(run.input, false); // e.g. limit: 3 -> "top 3 suppliers"
  }
  // Follow-ups may restate numbers from earlier turns' tool results.
  for (const m of history) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b.type !== "tool_result" || typeof b.content !== "string") continue;
      try {
        // Supported, but not `values`: an earlier result is context, not evidence for a new breakdown.
        walk(JSON.parse(b.content), false);
      } catch {
        // Non-JSON tool content: nothing to collect.
      }
    }
  }
  for (const n of extractNumbers(question)) supported.push(n.value);
  return [supported, values];
}

/** Every number Claude could legitimately cite this turn (see `collectSources`). */
export function collectSupportedNumbers(runs: ToolRun[], question: string, history: MessageParam[] = []): number[] {
  return collectSources(runs, question, history)[0];
}

/** True if `n` equals some supported value rounded to the precision it was written with. */
export function isSupported(n: ExtractedNumber, supported: number[]): boolean {
  const factor = 10 ** n.decimals;
  return supported.some((s) => Math.round(Math.abs(s) * factor) === Math.round(n.value * factor));
}

export type ValidationStatus = "verified" | "unverified" | "not_applicable";

export interface ValidationResult {
  status: ValidationStatus;
  /** Numbers in the answer that no source supports, as written. Includes `derived`. */
  unsupported: string[];
  checked: number;
  /** Set when the arithmetic tripwire fired: supported numbers that look computed. */
  derived?: string[];
}

/**
 * Checks every number in `answer`. Each must match a supported number. In
 * addition, the arithmetic tripwire: when a + b = c among the answer's own
 * numbers (same kind, non-zero), with a and b in the same paragraph, the parts
 * a and b must each match a real value field of this turn's tool results
 * (`values`). The total c can be anywhere and only needs ordinary support,
 * since a row count or an earlier turn's count is a legitimate total.
 * This catches "2 of these 6 ... the other 4" when 4 = 6 - 2 and only matched
 * an unrelated number elsewhere.
 * `values` defaults to `supported`, which turns the tripwire off.
 */
export function validateAnswer(answer: string, supported: number[], values: number[] = supported): ValidationResult {
  // Extracted per paragraph: the tripwire only pairs parts that sit together.
  const paragraphs = answer.split(/\n\s*\n/).map(extractNumbers);
  const numbers = paragraphs.flat();
  if (numbers.length === 0) return { status: "not_applicable", unsupported: [], checked: 0 };
  const missing = numbers.filter((n) => !isSupported(n, supported));
  const derived = arithmeticParts(paragraphs).filter((n) => !missing.includes(n) && !isSupported(n, values));
  const flagged = numbers.filter((n) => missing.includes(n) || derived.includes(n));
  const unsupported = [...new Set(flagged.map((n) => n.raw))];
  const result: ValidationResult = {
    status: unsupported.length ? "unverified" : "verified",
    unsupported,
    checked: numbers.length,
  };
  if (derived.length) result.derived = [...new Set(derived.map((n) => n.raw))];
  return result;
}

const kindOf = (n: ExtractedNumber) => (n.raw.endsWith("%") ? "percent" : /^[$₹€£]/.test(n.raw) ? "money" : "plain");
const cents = (v: number) => Math.round(v * 100);

/**
 * Numbers that are a part (a or b) in some a + b = c, where a and b share a
 * paragraph and c is any other number in the answer.
 */
function arithmeticParts(paragraphs: ExtractedNumber[][]): ExtractedNumber[] {
  const nonZero = (ns: ExtractedNumber[]) => ns.filter((n) => n.value !== 0);
  const all = nonZero(paragraphs.flat());
  const parts = new Set<ExtractedNumber>();
  for (const paragraph of paragraphs.map(nonZero)) {
    for (const [i, a] of paragraph.entries()) {
      for (const b of paragraph.slice(i + 1)) {
        if (kindOf(a) !== kindOf(b)) continue;
        const total = all.some(
          (c) => c !== a && c !== b && kindOf(c) === kindOf(a) && cents(c.value) === cents(a.value) + cents(b.value),
        );
        if (total) parts.add(a).add(b);
      }
    }
  }
  return [...parts];
}

/** For the traces table: true/false, or null when there was nothing to check. */
export function validationPassed(status: ValidationStatus): boolean | null {
  return status === "not_applicable" ? null : status === "verified";
}

export function retryInstruction(unsupported: string[], derived: string[] = []): string {
  const computed = derived.length
    ? ` ${derived.join(", ")} looks calculated from other numbers in your answer, not taken from a tool result.`
    : "";
  return (
    `Automatic check: your answer contains numbers that do not appear in any tool result: ${unsupported.join(", ")}.${computed} ` +
    "Rewrite the answer using only numbers that appear exactly in the tool results. Do not add, subtract or estimate. " +
    "You may call tools again if you need a number you don't have. Do not mention this check."
  );
}

export const UNVERIFIED_WARNING = "⚠️ Some numbers could not be verified.";
