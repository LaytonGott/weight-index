import { handleMirror } from "@weight-index/db/mirrors";
export const runtime = "nodejs";
export function POST(request: Request) { return handleMirror(request); }
