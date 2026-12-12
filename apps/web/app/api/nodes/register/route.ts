import { handleNodeWrite } from "@weight-index/db/api";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleNodeWrite(request, "/api/nodes/register");
}
