"use client";

import { useState } from "react";
import type { ActionStatus, Decision, DecisionResult, ProposalView } from "@/agent/actions";
import { formatDate } from "@/lib/dates";

const FINAL: Record<Exclude<ActionStatus, "pending">, { title: string; className: string }> = {
  confirmed: { title: "✓ Updated", className: "text-emerald-700 dark:text-emerald-400" },
  cancelled: { title: "Cancelled", className: "text-zinc-600 dark:text-zinc-400" },
  expired: { title: "Expired", className: "text-amber-700 dark:text-amber-400" },
  stale: { title: "Changed since proposal", className: "text-amber-700 dark:text-amber-400" },
};

/** A change waiting for a person. The buttons call plain API routes; the model is not involved. */
export function ProposalCard({ proposal }: { proposal: ProposalView }) {
  const [result, setResult] = useState<DecisionResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function decide(decision: Decision) {
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch(`/api/actions/${proposal.id}/${decision}`, { method: "POST" });
      const data: unknown = await res.json();
      if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
      setResult(data as DecisionResult);
    } catch (err) {
      // Safe to try again: the server applies a decision at most once.
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  const final = result && result.status !== "pending" ? FINAL[result.status] : undefined;

  return (
    <section aria-label={`Proposed change to ${proposal.poNumber}`} className="min-w-72 text-[15px]">
      <h2 className="font-semibold">Change expected delivery date?</h2>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-zinc-500">Order</dt>
        <dd className="font-medium">{proposal.poNumber}</dd>
        <dt className="text-zinc-500">Supplier</dt>
        <dd>{proposal.supplier}</dd>
        <dt className="text-zinc-500">Date</dt>
        <dd>
          <span className="text-zinc-500">{formatDate(proposal.oldDate)}</span> →{" "}
          <strong>{formatDate(proposal.newDate)}</strong>
        </dd>
        <dt className="text-zinc-500">Reason</dt>
        <dd className="break-words">{proposal.reason ?? <span className="text-zinc-500">Not given</span>}</dd>
      </dl>

      <div className="mt-3 text-sm" aria-live="polite">
        {final ? (
          <p>
            <strong className={final.className}>{final.title}.</strong> {result!.message}
          </p>
        ) : (
          <>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => decide("confirm")}
                className="rounded-lg bg-zinc-900 px-4 py-1.5 font-medium text-white disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
              >
                Confirm
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => decide("cancel")}
                className="rounded-lg border border-zinc-300 px-4 py-1.5 font-medium disabled:opacity-40 dark:border-zinc-700"
              >
                Cancel
              </button>
            </div>
            <p className="mt-2 text-xs text-zinc-500">Nothing changes until you confirm. Expires after 10 minutes.</p>
          </>
        )}
        {error && <p className="mt-2 text-red-600 dark:text-red-400">{error}</p>}
      </div>
    </section>
  );
}
