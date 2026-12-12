import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { regularFile, workspace } from "./preflight";
import { baseCommit, checkPath, checkRepo, migrations } from "./policy";

const cwd=resolve("../..");
const git=(...args:string[])=>execFileSync("git",args,{cwd,encoding:"utf8",maxBuffer:8*1024*1024});
function inputs() {
  const files=new Map<string,string>();
  for(const path of git("ls-files","--cached","--others","--exclude-standard","-z").split("\0").filter(Boolean)) {
    checkPath(path); // Reject forbidden names before opening anything.
    const absolute=regularFile(cwd,path);
    const required=path===workspace || path.startsWith(migrations) || path.startsWith(".github/workflows/") ||
      /\.[cm]?[jt]sx?$|\.rs$|(?:^|\/)package\.json$/.test(path);
    files.set(path,required ? readFileSync(absolute,"utf8").replaceAll("\r\n","\n") : "");
  }
  return files;
}

function previous() {
  const base=baseCommit(process.env);
  if(!base) return;
  const files=new Map<string,string>();
  for(const path of git("ls-tree","-r","--name-only","-z",base,"--",migrations).split("\0").filter(Boolean))
    files.set(path,git("show",base+":"+path).replaceAll("\r\n","\n"));
  return files;
}
const prior=previous();
checkRepo(inputs(),prior);
if (!prior) console.log("Migration base comparison skipped. Set POLICY_BASE to compare history.");
console.log("Workflow, source boundaries and migration checks passed.");
