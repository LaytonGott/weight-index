import { eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { z } from "zod";
import { modelFiles, models, modelSnapshots, type Model } from "../schema";
import { parse } from "yaml";
import { reviewedLicense, sharingPolicy } from "../licenses";
import seed from "./models.json";

const repoId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const seeds = z.array(z.object({
  repo: repoId,
  originCountry: z.string().regex(/^[A-Z]{2}$/),
})).parse(seed);

const sha1 = z.string().regex(/^[a-f0-9]{40}$/);
const bytes = z.int().nonnegative();
const license = z.string().regex(/^[a-zA-Z0-9.+_-]{1,80}$/);
const revision = z.object({
  id: repoId,
  sha: sha1,
  downloads: bytes.optional(),
  tags: z.array(z.string()).optional(),
  gated: z.unknown().optional(),
  cardData: z.object({
    license: z.unknown().optional(),
    license_name: z.unknown().optional(),
  }).nullish(),
  siblings: z.array(z.object({
    rfilename: z.string().min(1).max(2048).refine(path =>
      !/[\\:\p{Cc}]/u.test(path) &&
      path.split("/").every(part => part && part !== "." && part !== "..")),
    size: bytes,
    blobId: sha1,
    lfs: z.object({
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      size: bytes,
    }).nullish(),
  })).min(1),
});

const permissive = new Map<string, Model["licenseType"]>([
  ["apache-2.0", "apache_2_0"], ["mit", "mit"],
  ["bsd-2-clause", "bsd_2_clause"], ["bsd-3-clause", "bsd_3_clause"],
]);
const licenses = new Map<string, Model["licenseType"]>([
  ...permissive, ["gemma", "gemma"],
  ["llama3.1", "llama_community"], ["llama3.2", "llama_community"],
  ["qwen", "qwen"], ["deepseek", "deepseek"],
]);

export function parseRevision(entry: typeof seeds[number], payload: unknown) {
  const data = revision.parse(payload);
  if (entry.repo !== data.id) throw new Error("Repository mismatch");
  const paths = new Set<string>();
  const files = data.siblings.map(({ rfilename: path, size, blobId, lfs }) => {
    if (paths.has(path) || (lfs && lfs.size !== size)) throw new Error("Invalid manifest");
    paths.add(path);
    return {
      path, sizeBytes: size, isLfs: !!lfs, sha256: lfs?.sha256 ?? null,
      sha256Source: lfs ? "hf_lfs" as const : null,
      gitBlobSha1: lfs ? null : blobId,
    };
  });
  if (!files.some(file => file.isLfs && file.sizeBytes > 0)) throw new Error("Missing LFS metadata");

  const tags = data.tags?.filter(tag => tag.startsWith("license:")).map(tag => tag.slice(8)) ?? [];
  const declared = data.cardData?.license ?? tags;
  const names = z.array(license).max(8).safeParse(typeof declared === "string" ? [declared] : declared);
  const name = names.success ? names.data.join(",") || null : null;
  const custom = license.safeParse(data.cardData?.license_name);
  const licenseName = name === "other" && custom.success ? custom.data : name;
  const licenseType = licenses.get(licenseName?.toLowerCase() ?? "") ?? "unknown" as const;
  // A custom display name (e.g. "other" named "MIT") cannot authorize sharing.
  // A license with terms also needs its exact reviewed text among the files.
  const id = name?.toLowerCase() ?? "";
  const redistributionAllowed = (permissive.has(id)
      ? data.cardData?.license_name == null || (custom.success && custom.data.toLowerCase() === id)
      : sharingPolicy(licenseType, licenseName) === "terms" && !!reviewedLicense(licenseName, files))
    && tags.every(tag => tag.toLowerCase() === id)
    && (data.gated === undefined || data.gated === false);
  const [publisher, displayName] = data.id.split("/");
  if (!publisher || !displayName) throw new Error("Invalid repository");
  const gguf=files.filter(f=>/\.gguf$/i.test(f.path)&& !/mmproj|imatrix|(^|\/)(mtp|dflash|draft|projector)[-_/]/i.test(f.path));
  const format:Model["format"]=gguf.length?"gguf":/exl2/i.test(displayName)?"exl2":/fp8/i.test(displayName)?"fp8":"safetensors";
  const variantType:Model["variantType"]=/abliter|uncensored|unfiltered/i.test(displayName)?"uncensored":
    format!=="safetensors"?"quant":/instruct|chat|[-_]it\b/i.test(displayName)?"instruct":"base";
  const groups=new Map<string,number>();
  for(const file of gguf){
    const name=file.path.replace(/-\d{5}-of-\d{5}\.gguf$/i,".gguf");
    groups.set(name,(groups.get(name)??0)+file.sizeBytes);
  }
  const size=gguf.length?Math.min(...groups.values()):files.filter(f=>f.path.endsWith(".safetensors")).reduce((sum,f)=>sum+f.sizeBytes,0);
  return {
    model: {
      format,variantType,vramGbEstimate:size?Math.ceil(size/1e9*1.1)+1:null,downloads:data.downloads??0,
      hfRepoId: data.id, displayName, publisher, originCountry: entry.originCountry || null,
      redistributionAllowed,
      licenseName, licenseType,
    },
    commit: data.sha,
    files,
  };
}

export function memoryConfig(input:unknown){
  const number=z.int().positive().max(1_000_000);
  const schema=z.object({num_hidden_layers:number,num_attention_heads:number,num_key_value_heads:number.optional(),
    hidden_size:number,head_dim:number.optional(),max_position_embeddings:z.int().positive().max(100_000_000).optional(),
    layer_types:z.array(z.string()).optional(),kv_lora_rank:number.optional()});
  const parsed=schema.safeParse(z.object({text_config:z.unknown()}).safeParse(input).data?.text_config??input);
  if(!parsed.success)return {};
  const c=parsed.data;
  const layers=c.layer_types?.filter(x=>x==="full_attention").length??c.num_hidden_layers;
  const stride=4*layers*(c.num_key_value_heads??c.num_attention_heads)*(c.head_dim??c.hidden_size/c.num_attention_heads);
  return {maxContext:c.max_position_embeddings,kvBytes:!c.kv_lora_rank&&Number.isInteger(stride)&&stride>0&&stride<2**30?stride:undefined};
}

export async function fetchRevision(entry: typeof seeds[number], pin?:string,publicOnly=false) {
  // blobs=true includes the recursive file list and LFS pointers for this exact SHA.
  const repo = repoId.parse(entry.repo);
  const ref=pin?sha1.parse(pin):"main";
  const response = await fetch(
    `https://huggingface.co/api/models/${repo}/revision/${ref}?blobs=true`,
    { redirect: "error", signal: AbortSignal.timeout(30_000),
      headers:!publicOnly && process.env.HF_TOKEN ? {Authorization:"Bearer "+process.env.HF_TOKEN} : {} },
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data=revision.parse(await response.json());
  if(data.id!==repo || (pin && data.sha!==pin))throw Error("Mismatched publisher");
  if(publicOnly && (data.gated || data.siblings.length>500 || !data.siblings.some(f=>f.lfs&&/\.(safetensors|gguf)$/i.test(f.rfilename))))throw Error("Unsupported public model");
  if(!publicOnly && data.cardData?.license==null && !data.tags?.some(tag=>tag.startsWith("license:")) &&
    data.siblings.some(f=>f.rfilename==="README.md" && !f.lfs && f.size<1048576)){
    const readme=await fetch("https://huggingface.co/"+repo+"/raw/"+data.sha+"/README.md",
      {redirect:"error",signal:AbortSignal.timeout(15000),headers:process.env.HF_TOKEN?{Authorization:"Bearer "+process.env.HF_TOKEN}:{}});
    if(readme.ok){
      const text=await readme.text();
      const front=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      if(front)data.cardData=z.object({license:z.unknown().optional(),license_name:z.unknown().optional()}).parse(parse(front[1]!,{maxAliasCount:0}));
      else if(repo.startsWith("deepseek-ai/") && text.includes("(LICENSE-MODEL)"))data.cardData={license:"deepseek"};
    }
  }
  const rev=parseRevision(entry,data);
  let memory:ReturnType<typeof memoryConfig>={};
  if(!publicOnly && rev.files.some(f=>f.path==="config.json"&&!f.isLfs&&f.sizeBytes<524288)){
    try{
      const config=await fetch("https://huggingface.co/"+repo+"/raw/"+data.sha+"/config.json",
        {redirect:"error",signal:AbortSignal.timeout(10000)});
      if(config.ok)memory=memoryConfig(await config.json());
    }catch{ /* Optional configuration may require publisher access. */ }
  }
  return {...rev,model:{...rev.model,...memory}};
}

export async function saveRevision<T extends PgQueryResultHKT>(
  db: PgDatabase<T>,
  { model, commit, files }: ReturnType<typeof parseRevision>,
) {
  return db.transaction(async tx => {
    const current = { ...model, currentHfCommitSha: commit };
    // The database clears stale swarm metadata on commit or policy changes.
    const [saved] = await tx.insert(models).values(current)
      .onConflictDoUpdate({ target: models.hfRepoId, set: current }).returning();
    if (!saved) throw new Error("Missing model");
    const [snapshot] = await tx.insert(modelSnapshots)
      .values({
        modelId: saved.id, hfCommitSha: commit, originCountry: model.originCountry,
        licenseName: model.licenseName, licenseType: model.licenseType,
      })
      .onConflictDoNothing().returning();
    if (!snapshot) {
      const [existing] = await tx.select().from(modelSnapshots)
        .where(sql`${modelSnapshots.modelId} = ${saved.id} AND ${modelSnapshots.hfCommitSha} = ${commit}`);
      if (!existing?.sealedAt) throw new Error("Existing snapshot is incomplete");
      return "unchanged";
    }
    for (let i = 0; i < files.length; i += 500) {
      await tx.insert(modelFiles).values(files.slice(i, i + 500)
        .map(file => ({ ...file, snapshotId: snapshot.id })));
    }
    await tx.update(modelSnapshots).set({ sealedAt: sql`now()` })
      .where(eq(modelSnapshots.id, snapshot.id));
    return "sealed";
  });
}
