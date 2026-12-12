import { handleSeeding } from "@weight-index/db/seeding";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleSeeding(request, "report");
}
