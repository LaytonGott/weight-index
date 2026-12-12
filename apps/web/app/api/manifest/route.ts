import { handleCatalog } from "@weight-index/db/catalog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleCatalog(request, "manifest");
}
