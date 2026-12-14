import { handleDecision } from "@/app/api/actions/handleDecision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleDecision((await params).id, "confirm");
}
