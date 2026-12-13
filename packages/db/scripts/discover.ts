import { z } from "zod";
import { fetchRevision } from "./huggingface";

export const labs:Record<string,string>={
  Qwen:"CN","deepseek-ai":"CN",mistralai:"FR","meta-llama":"US",google:"US",allenai:"US",
  LiquidAI:"US",moonshotai:"CN","zai-org":"CN",nvidia:"US",microsoft:"US",stabilityai:"GB","black-forest-labs":"DE"
};
export function canonical(repo:string,org:string){
  const [owner,name]=repo.split("/");
  return owner===org && !!name && /^[a-z0-9][\w.-]*$/i.test(name) && repo.split("/").length===2 &&
    !/gguf|awq|gptq|mlx|adapter|lora|onnx|quant|distill-|int[48]|fp[48]|nvfp|bnb|[48]bit|draft|reward|rerank|embed|guard|safety|tokeniz|pruned|checkpoint|unet|controlnet|benchmark|debug|test|tiny|random|preview-|toolkit|classifier|audiocodec|sdxl-turbo/i.test(name);
}
const item=z.object({id:z.string(),downloads:z.number(),likes:z.number(),pipeline_tag:z.string().optional(),tags:z.array(z.string())});
const sources: Record<string,string>={...labs,MiniMaxAI:"CN","Amazon-FMR":"US"};
const quantizers=["unsloth","bartowski","ggml-org","Qwen","MaziyarPanahi"];
const builders=["huihui-ai","0bserverx","mlabonne","failspy","richardyoung"];
export const featured=[
  "openai/gpt-oss-120b","openai/gpt-oss-20b","Qwen/Qwen3-Coder-Next",
  "mistralai/Devstral-Small-2505","mistralai/Mistral-Large-4-1T-A52B",
  "NousResearch/Hermes-4.3-36B","allenai/Olmo-3-32B-Think-SFT","hexgrad/Kokoro-82M",
  "openai/whisper-large-v3","openai/whisper-large-v3-turbo","Wan-AI/Wan2.2-TI2V-5B",
  "unsloth/Qwen3-32B-GGUF","Qwen/Qwen3-32B"
];
export async function discover(existing:Set<string>,target=345){
  const priority=await Promise.all(featured.filter(repo=>!existing.has(repo)).map(repo=>
    fetchRevision({repo,originCountry:sources[repo.split("/")[0]!]??(repo.startsWith("openai/")?"US":"")})));
  if(existing.size+priority.length>=target)return priority;
  const queries=[
    ...Object.keys(sources).map(org=>({org,kind:"official"})),
    ...quantizers.map(org=>({org,kind:"gguf"})),
    ...builders.map(org=>({org,kind:"build"}))
  ];
  const groups=await Promise.all(queries.map(async ({org,kind})=>{
    const filter=kind==="gguf"?"gguf":"safetensors";
    const r=await fetch("https://huggingface.co/api/models?author="+org+"&filter="+filter+"&sort=downloads&limit=200",
      {signal:AbortSignal.timeout(30000),redirect:"error"});
    if(!r.ok)throw Error("Organization query failed: "+org);
    return z.array(item).parse(await r.json()).filter(m=>{
      if(existing.has(m.id)||m.id.split("/")[0]!==org||m.tags.includes("peft")||/adapter|lora|imatrix|test-|mmproj/i.test(m.id))return false;
      if(kind==="gguf")return /gguf/i.test(m.id);
      if(kind==="build")return /abliter|uncensored|unfiltered/i.test(m.id);
      return canonical(m.id,org)&&(/^(text-generation|image-text-to-text|any-to-any)$/.test(m.pipeline_tag??"")||/Ergo|MiniMax|Kimi|GLM-/i.test(m.id));
    }).sort((a,b)=>Number(frontier(b.id))-Number(frontier(a.id))||b.downloads-a.downloads)
      .map(m=>({repo:m.id,originCountry:sources[org]??"",kind}));
  }));
  function frontier(id:string){return /deepseek-v4|glm-5|qwen[34]\.|qwen4|kimi-k3|minimax-m3|gemma-4|ergo/i.test(id)}
  const interleave=(kind:string)=>Array.from({length:200},(_,i)=>groups.flatMap(g=>g[i]?.kind===kind?[g[i]!]:[])).flat();
  const official=interleave("official").sort((a,b)=>Number(frontier(b.repo))-Number(frontier(a.repo)));
  const gguf=interleave("gguf"),build=interleave("build");
  const queue=[...official.filter(m=>m.repo==="Amazon-FMR/Ergo"||m.repo==="Amazon-FMR/Ergo-bf16"),...official.slice(0,48),...build.slice(0,48),...gguf.slice(0,100),...official.slice(48),...gguf.slice(100)];
  const seen=new Set(existing);
  const selected=[...priority];
  for(const rev of priority)seen.add(rev.model.hfRepoId);
  while(queue.length && seen.size<target){
    const batch=queue.splice(0,8);
    const results=await Promise.allSettled(batch.map(async e=>{
      const rev=await fetchRevision(e);
      const weights=rev.files.filter(f=>f.isLfs && (e.kind==="gguf"?/\.gguf$/i:/\.safetensors$/i).test(f.path));
      if(weights.reduce((n,f)=>n+f.sizeBytes,0)<500_000_000 ||
        rev.files.length>500 || rev.files.some(f=>!f.isLfs && f.sizeBytes>64*1024*1024) ||
        rev.files.some(f=>/adapter_model\.safetensors/i.test(f.path)))return;
      return rev;
    }));
    for(const result of results){
      if(result.status==="rejected"){console.warn("Unavailable metadata");continue;}
      const rev=result.value;
      if(!rev||seen.has(rev.model.hfRepoId)||seen.size>=target)continue;
      seen.add(rev.model.hfRepoId);
      selected.push(rev);
    }
  }
  if(seen.size<target)throw Error("Insufficient eligible revisions");
  return selected;
}
