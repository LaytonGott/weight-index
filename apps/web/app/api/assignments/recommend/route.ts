import { handleAssignment } from "@weight-index/db/assignments";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleAssignment(request, "recommend");
}
