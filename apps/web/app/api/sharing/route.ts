import { handleSharing } from "@weight-index/db/sharing";
export const runtime = "nodejs";
export function GET(request: Request) { return handleSharing(request); }
