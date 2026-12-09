import { providerConfigured } from "@/server/provider";
import { DEFAULT_PLAN_DEADLINE_MS } from "@/server/deadline";
import { isLocalQualification, maximumQuality } from "@/server/inference-profile";
import { hostedWindowHasRoom } from "@/server/modal-serving";

export const dynamic = "force-dynamic";

export function GET() {
  const deadline = isLocalQualification(process.env) ? maximumQuality.minimumOperationMs + maximumQuality.verificationMs : DEFAULT_PLAN_DEADLINE_MS;
  const needed = deadline + (process.env.AI_PROVIDER === "gemini" ? 0 : 4_000);
  return Response.json({ configured: providerConfigured() && hostedWindowHasRoom(process.env, needed) },
    { headers: { "Cache-Control": "no-store" } });
}
