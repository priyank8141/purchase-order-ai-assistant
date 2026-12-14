import { NextResponse } from "next/server";
import { z } from "zod";
import { ActionError, decideAction, type Decision } from "@/agent/actions";

/** Shared by the confirm and cancel routes. The request body is never read: the id decides everything. */
export async function handleDecision(id: string, decision: Decision): Promise<NextResponse> {
  if (!z.uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  try {
    return NextResponse.json(await decideAction(id, decision));
  } catch (err) {
    if (err instanceof ActionError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error(`[api/actions] ${decision} ${id}`, err);
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
}
