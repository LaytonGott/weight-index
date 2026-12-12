import { handleChallenge } from "@weight-index/db/challenges";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleChallenge(request, "/api/challenges/request");
}
