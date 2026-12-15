import { handleBackup } from "@weight-index/db/backups";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleBackup(request, "withdraw");
}
