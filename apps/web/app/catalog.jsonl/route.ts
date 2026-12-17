import { handleExport } from "@weight-index/db/catalog";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export function GET() { return handleExport(); }
