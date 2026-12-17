import { handleSubmit } from "@weight-index/db/api";
export const runtime = "nodejs";
export function POST(request: Request) { return handleSubmit(request); }
