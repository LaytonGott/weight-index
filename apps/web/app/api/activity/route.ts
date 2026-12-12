import { handleActivity } from "@weight-index/db/profiles";

export const runtime = "nodejs";
export function GET(request: Request) {
  return handleActivity(request);
}
