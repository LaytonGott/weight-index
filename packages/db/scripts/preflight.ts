// No third-party imports. CI runs this before setting up pnpm.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const manifests=["package.json","apps/web/package.json","packages/db/package.json"];
export const workspace="pnpm-workspace.yaml";
const expected=`packages:
  - apps/*
  - packages/*
onlyBuiltDependencies:
  - esbuild
  - sharp
`;

export function installPath(path:string) {
  if (/(^|\/)package\.json$/i.test(path) && !manifests.includes(path))
    throw new Error("Unreviewed workspace");
  if (/(^|\/)(\.npmrc$|\.?pnpmfile\.|patches\/|pnpm-workspace\.ya?ml$|\.pnpmrc$)/i.test(path) && path!==workspace)
    throw new Error("Unreviewed install configuration");
}

export function installContent(path:string,source:string) {
  installPath(path);
  if(path===workspace) {
    if(source!==expected) throw new Error("Workspace settings changed");
    return;
  }
  const manifest=JSON.parse(source);
  if(["pnpm","overrides","resolutions","workspaces"].some(key=>Object.hasOwn(manifest,key)) ||
    manifest.packageManager!==(path==="package.json"?"pnpm@10.34.10":undefined))
    throw new Error("Unreviewed package settings");
  if(Object.keys(manifest.scripts??{}).some(key=>/^(pnpm:devPreinstall|preinstall|install|postinstall|preprepare|prepare|postprepare)$/.test(key)))
    throw new Error("Unreviewed install script");
}

export function regularFile(root:string,path:string) {
  let absolute=root;
  const parts=path.split("/");
  for(const [i,part] of parts.entries()) {
    if(!part || part===".." || part==="." || /[\\:]/.test(part)) throw new Error("Invalid path");
    absolute=resolve(absolute,part);
    const stat=lstatSync(absolute,{throwIfNoEntry:false});
    if(!stat) throw new Error("Missing tracked file. Stage intentional removals before checking.");
    if(i<parts.length-1 ? !stat.isDirectory() : !stat.isFile() || stat.size>2*1024*1024)
      throw new Error("Unexpected file type or size");
  }
  return absolute;
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const paths=execFileSync("git",["ls-files","-z","--cached","--others","--exclude-standard"],{encoding:"utf8"}).split("\0");
  for(const path of paths.filter(Boolean)) {
    installPath(path);
    regularFile(process.cwd(),path);
  }
  for(const path of [...manifests,workspace]) {
    if(!paths.includes(path)) throw new Error("Missing workspace configuration");
    installContent(path,readFileSync(path,"utf8").replaceAll("\r\n","\n"));
  }
  console.log("Pre-install checks passed.");
}
