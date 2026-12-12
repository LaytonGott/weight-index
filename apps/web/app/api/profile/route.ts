import { handleProfile } from "@weight-index/db/profiles";

export const runtime = "nodejs";
export function POST(request: Request) {
  return handleProfile(request);
}
