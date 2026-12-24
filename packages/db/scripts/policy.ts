import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { generateDrizzleJson } from "drizzle-kit/api";
import { installContent, installPath, workspace } from "./preflight";
import * as schema from "../schema";

const release=".github/workflows/release.yml";
const workflow = ".github/workflows/ci.yml";
export const migrations = "packages/db/migrations/";
const journal = migrations+"meta/_journal.json";
export const baseExpression = "${{ github.event.pull_request.base.sha || github.event.before }}";
const run = (command:string) => z.strictObject({run:z.literal(command)});
const action = (name:string) => z.string().regex(new RegExp("^"+name+"@[0-9a-f]{40}$"));

// Deliberately narrow. Review changes to privileged actions, events, runner
// selection and gating commands alongside the policy and its negative tests.
const ci = z.strictObject({
  name:z.literal("CI"),
  on:z.strictObject({pull_request:z.null(),push:z.strictObject({branches:z.tuple([z.literal("main")])})}),
  permissions:z.strictObject({contents:z.literal("read")}),
  env:z.strictObject({NEXT_TELEMETRY_DISABLED:z.literal("1"),POLICY_BASE:z.literal(baseExpression)}),
  jobs:z.strictObject({checks:z.strictObject({
    "runs-on":z.literal("ubuntu-latest"),"timeout-minutes":z.int().min(1).max(40),
    steps:z.tuple([
      z.strictObject({uses:action("actions/checkout"),with:z.strictObject({
        "persist-credentials":z.literal(false),"fetch-depth":z.literal(0),
      })}),
      z.strictObject({uses:action("actions/setup-node"),with:z.strictObject({"node-version":z.literal(24),"package-manager-cache":z.literal(false)})}),
      run("node packages/db/scripts/preflight.ts"),
      z.strictObject({uses:action("pnpm/action-setup")}),
      run("rustup toolchain install stable --profile minimal --component rustfmt,clippy"),
      run("rustup default stable"),run("pnpm install --frozen-lockfile --ignore-scripts"),
      run("pnpm policy"),run("pnpm typecheck"),run("pnpm lint"),run("pnpm test"),
      run("pnpm --filter @weight-index/db exec playwright install --with-deps chromium --only-shell"),
      run("pnpm test:browser"),run("pnpm --filter @weight-index/db exec tsx --test scripts/release.rehearsal.ts"),
      run("cargo fmt --check"),run("cargo clippy --locked -- -D warnings"),
      run("cargo test --locked"),
    ]),
  })}),
});

export function checkWorkflow(source:string) {
  if (!ci.safeParse(parse(source,{maxAliasCount:0})).success) throw new Error("Unsafe or incomplete CI workflow");
}

// Canonical thin adapters. Keep disclosure and authorization in the reviewed DB handlers.
const routes = new Map<string,string>();
routes.set("apps/web/app/catalog.jsonl/route.ts","import { handleExport } from \"@weight-index/db/catalog\";\nexport const runtime = \"nodejs\";\nexport const dynamic = \"force-dynamic\";\nexport function GET() { return handleExport(); }\n");
function route(path:string,method:"GET"|"POST",module:string,handler:string,arg?:string) {
  const extra = module==="catalog" ? 'export const dynamic = "force-dynamic";' : "";
  routes.set("apps/web/app/api/"+path+"/route.ts",`import { ${handler} } from "@weight-index/db/${module}";
    export const runtime = "nodejs"; ${extra}
    export function ${method}(request: Request) { return ${handler}(request${arg ? ", "+JSON.stringify(arg) : ""}); }`);
}
for (const name of ["models","stats","manifest"]) route(name,"GET","catalog","handleCatalog",name);
for (const name of ["request","verify"]) route("challenges/"+name,"POST","challenges","handleChallenge","/api/challenges/"+name);
for (const name of ["register","capacity"]) route("nodes/"+name,"POST","api","handleNodeWrite","/api/nodes/"+name);
for (const name of ["recommend","reserve","release"]) route("assignments/"+name,"POST","assignments","handleAssignment",name);
for (const name of ["list","withdraw"]) route("backups/"+name,"POST","backups","handleBackup",name);
for (const name of ["report","stop"]) route("seeding/"+name,"POST","seeding","handleSeeding",name);
route("sharing","GET","sharing","handleSharing");
route("submit","POST","api","handleSubmit");
route("activity","GET","profiles","handleActivity");
route("mirrors","POST","mirrors","handleMirror");
route("models/[id]","GET","catalog","handleCatalog","model");
route("profile","POST","profiles","handleProfile");

export function checkPath(path:string) {
  installPath(path);
  if (/^(?:apps\/(?!web\/)|packages\/(?!db\/))/.test(path)) throw new Error("Unreviewed workspace");
  if (path!==".env.example" && /(?:^|\/)\.env(?:\.|$)|\.(?:key|pem|pfx|torrent|safetensors|gguf|onnx|ckpt|pt|pth|bin)$/i.test(path))
    throw new Error("Forbidden artifact");
  if (/(^|\/)(package-lock\.json|yarn\.lock|npm-shrinkwrap\.json|bun\.lockb?)$/i.test(path))
    throw new Error("Non-pnpm lockfile");
  if (path.startsWith(".github/workflows/") && path!==workflow && path!==release) throw new Error("Unreviewed workflow");
  if (/^apps\/web\/(?:src\/)?(?:pages\/|next\.config\.|.*\/route\.[cm]?[jt]sx?$|(?:proxy|middleware)\.)/.test(path) && !routes.has(path))
    throw new Error("Unreviewed route");
}

export function checkSource(path:string,source:string) {
  const adapter=routes.get(path);
  if (adapter && source.replace(/\s/g,"")!==adapter.replace(/\s/g,"")) throw new Error("Route adapter changed");
  if (/\b(?:test|it|describe|t)\s*\.\s*(skip|only|todo)\b|\b(?:skip|only|todo)\s*:|#\[\s*(?:cfg_attr\([^\]]*)?ignore\b/.test(source))
    throw new Error("Disabled test");
  const web=path.startsWith("apps/web/") && path!=="apps/web/test-server.mjs";
  const server=path.startsWith("packages/db/") && !path.includes("/scripts/");
  if (!web && !server) return;
  if(web && /["']use server["']/.test(source)) throw new Error("Unreviewed server action");
  const client=path==="apps/web/app/registry.ts";
  if (!client && path!=="packages/db/retrieval.ts" && /magnet\s*:|\.magnet\b/i.test(source))
    throw new Error("Unreviewed magnet output");
  if (web && !client && /bt_v2_infohash|btV2Infohash|\brevision\b\s*:/.test(source))
    throw new Error("Private projection field");
  if (/\b(?:x-forwarded-for|user-agent|remoteAddress|x-real-ip)\b|console\.(?!error\("[A-Za-z ]+"\))/.test(source))
    throw new Error("Request metadata or unsafe logging");
  // Sharing asks a published tracker for one total. No other server code may reach out.
  const calls=path==="packages/db/sharing.ts" ? source.replace("await fetch(page,","") : source;
  // Only the detail panel's pinned publisher link may contain an external origin.
  const networkSource=path==="apps/web/app/panels.tsx"
    ? source.replace('return "https://huggingface.co/"+pin.repo+"/resolve/"+pin.hf_commit_sha+', 'return pinnedPath+')
    // The removal page may open one form on this project's own repository.
    : path==="apps/web/app/takedown/page.tsx"
      ? source.replace('const form = "https://github.com/LaytonGott/weight-index/issues/new?template=takedown.yml";', "")
    // The only trackers this server may ask for a count. Adding one needs its own review.
    : path==="packages/db/sharing.ts"
      ? source.replace('["http://tracker.pirateface.co:6969/announce","http://tracker.pirateface.co:6969/scrape"]', "")
        .replace('["udp://tracker.opentrackr.org:1337/announce","http://tracker.opentrackr.org:1337/scrape"]', "")
      : source;
  if (/node:(?:fs|http|https|net|dgram|child_process)|\b(?:redirect|createReadStream|sendFile|WebSocket)\s*\(|https?:\/\//i.test(networkSource)
    || (!client && /\bfetch\s*\(/.test(calls))) throw new Error("Unexpected network or file access");
}

const history = z.object({entries:z.array(z.object({idx:z.int(),when:z.int(),tag:z.string().regex(/^\d{4}_[a-z0-9_]+$/)}).passthrough()).min(1)});
export function checkHistory(files:Map<string,string>,previous?:Map<string,string>) {
  const entries=history.parse(JSON.parse(files.get(journal) ?? "null")).entries;
  if (previous?.has(journal)) {
    const prior=history.parse(JSON.parse(previous.get(journal)!)).entries;
    if (!isDeepStrictEqual(entries.slice(0,prior.length),prior)) throw new Error("Migration journal rewritten");
    for(const [file,data] of previous) if(file!==journal && files.get(file)!==data) throw new Error("Shipped migration changed");
  }
  let prev="00000000-0000-0000-0000-000000000000";
  let snapshot: ReturnType<typeof generateDrizzleJson> | undefined;
  const ids=new Set([prev]);
  for(const [i,e] of entries.entries()) {
    const number=String(i).padStart(4,"0");
    if(e.idx!==i || !e.tag.startsWith(number+"_") || e.when<=(entries[i-1]?.when??0) ||
      !files.get(migrations+e.tag+".sql")?.trim()) throw new Error("Broken migration sequence");
    snapshot=JSON.parse(files.get(migrations+"meta/"+number+"_snapshot.json") ?? "null");
    if(!snapshot || snapshot.prevId!==prev || !z.uuid().safeParse(snapshot.id).success || ids.has(snapshot.id))
      throw new Error("Broken snapshot chain");
    ids.add(snapshot.id);
    prev=snapshot.id;
  }
  if(!snapshot || files.size!==1+entries.length*2) throw new Error("Unjournaled migration");
  const generated=JSON.parse(JSON.stringify(generateDrizzleJson(schema,snapshot.prevId)));
  generated.id=snapshot.id;
  if(!isDeepStrictEqual(snapshot,generated)) throw new Error("Drizzle schema drift");
}

const scripts: Record<string,Record<string,string>> = {
  "package.json":{
    policy:"pnpm --filter @weight-index/db exec tsx scripts/check-policy.ts",
    typecheck:"pnpm -r typecheck",lint:"eslint . --max-warnings 0",test:"pnpm -r test",
    build:"pnpm --filter @weight-index/web build",
    rehearse:"pnpm build && pnpm --filter @weight-index/db exec tsx --test scripts/release.rehearsal.ts",
    "test:browser":"pnpm build && pnpm --filter @weight-index/db exec tsx --test scripts/dashboard.browser.ts",
  },
  "apps/web/package.json":{build:"next build",typecheck:"tsc --noEmit"},
  "packages/db/package.json":{typecheck:"tsc --noEmit",test:"tsx --test --test-concurrency=2 scripts/*.test.ts"},
};
export function checkScripts(path:string,source:string) {
  installContent(path,source);
  const manifest=JSON.parse(source);
  for(const [key,command] of Object.entries(scripts[path]??{})) {
    if(manifest.scripts?.[key]!==command) throw new Error("Missing or altered check command");
  }
}

export function baseCommit(env:Record<string,string|undefined>) {
  const base=env.POLICY_BASE;
  if(base===undefined && env.GITHUB_ACTIONS!=="true") return;
  if(base==="0".repeat(40) && env.GITHUB_EVENT_NAME==="push") return;
  if(!base || !/^[a-f0-9]{40}$/.test(base) || base==="0".repeat(40)) throw new Error("Expected base commit");
  return base;
}

export const securityTests=["assignments","auth","backups","bank","catalog","challenges","nodes","policy",
  "profiles","proof","registry","sharing","swarm","verify"].map(name=>"packages/db/scripts/"+name+".test.ts")
  .concat("packages/db/scripts/dashboard.browser.ts","packages/db/scripts/release.rehearsal.ts");

export function checkRepo(files:Map<string,string>,previous?:Map<string,string>) {
  for(const path of [...securityTests,...routes.keys(),...Object.keys(scripts),workspace,workflow,"pnpm-lock.yaml","Cargo.lock","AGENTS.md","SECURITY.md","CONTRIBUTING.md"])
    if(!files.has(path)) throw new Error("Required file missing: "+path);
  installContent(workspace,files.get(workspace)!);
  checkWorkflow(files.get(workflow)!);
  const releaseSource=files.get(release);
  if(!releaseSource || createHash("sha256").update(releaseSource).digest("hex")!=="f980a361f05d4aaf450a2567a8d58fd1a35fc49ec5923df0f3ab5f7436623359")
    throw Error("Release workflow requires independent review");
  for(const [path,content] of files) {
    checkPath(path);
    if (/(^|\/)package\.json$/.test(path)) checkScripts(path,content);
    if (/\.[cm]?[jt]sx?$|\.rs$/.test(path)) checkSource(path,content);
  }
  checkHistory(new Map([...files].filter(([path])=>path.startsWith(migrations))),previous);
}
