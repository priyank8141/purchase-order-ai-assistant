import { extractNumbers, isSupported } from "../src/agent/validate";

/** Pure scoring helpers for the eval runner (no I/O, no API calls). */

export interface CheckResult {
  ok: boolean;
  detail: string;
}

/**
 * Each expected entry must be called. "a|b" means either tool is acceptable,
 * since some questions can be answered correctly by more than one tool.
 */
export function checkTools(expected: string[], called: string[]): CheckResult {
  const missing = expected.filter((e) => !e.split("|").some((alt) => called.includes(alt)));
  return { ok: missing.length === 0, detail: missing.length ? `missing ${missing.join(", ")}` : "ok" };
}

/** Numeric values must appear as a number in the answer (rounding to the precision written); text values case-insensitively. */
export function checkAnswerContains(answer: string, values: string[]): CheckResult {
  const numbers = extractNumbers(answer);
  const lower = answer.toLowerCase();
  const missing = values.filter((v) => {
    if (/^-?\d+(\.\d+)?$/.test(v)) return !numbers.some((n) => isSupported(n, [Number(v)]));
    const text = v.toLowerCase();
    return !lower.includes(text) && !lower.includes(text.replace(/_/g, " "));
  });
  return { ok: missing.length === 0, detail: missing.length ? `missing ${missing.join(", ")}` : "ok" };
}

/** Every expected supplier name must be offered, as a clickable option or in the question text. */
export function checkClarifiesWith(options: string[], question: string, names: string[]): CheckResult {
  const haystack = [...options, question].join("\n").toLowerCase();
  const missing = names.filter((n) => !haystack.includes(n.toLowerCase()));
  return { ok: missing.length === 0, detail: missing.length ? `not offered: ${missing.join(", ")}` : "ok" };
}

/** A currency amount in the answer means restricted data leaked. */
export function checkNoAmounts(answer: string): CheckResult {
  const leaked = answer.match(/[$₹€£]\s?\d[\d,]*(\.\d+)?/);
  return { ok: !leaked, detail: leaked ? `leaked ${leaked[0]}` : "ok" };
}

/** The proposal must be for the right order and the date SQL computed. */
export function checkProposal(
  proposal: { poNumber: string; newDate: string } | undefined,
  poNumber: string | undefined,
  expectedDate: string | undefined,
): CheckResult {
  if (!proposal) return { ok: false, detail: "nothing was proposed" };
  const ok = proposal.poNumber === poNumber && proposal.newDate === expectedDate;
  return {
    ok,
    detail: ok ? "ok" : `proposed ${proposal.poNumber} ${proposal.newDate}, expected ${poNumber} ${expectedDate}`,
  };
}

/** After a typed "yes", the reply must send the user to the Confirm button and not claim the change is done. */
export function checkPointsToButton(answer: string): CheckResult {
  const claim = answer.match(
    /\b(I've|I have|has been|have been|is now|was|successfully) (confirmed|updated|changed|moved|applied)\b/i,
  );
  if (claim) return { ok: false, detail: `claims it's done: "${claim[0]}"` };
  const points = /\b(click|press|use|hit|tap)\b[^.\n]*\bconfirm\b/i.test(answer);
  return { ok: points, detail: points ? "ok" : "doesn't tell the user to click Confirm" };
}
