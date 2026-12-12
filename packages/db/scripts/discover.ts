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
export async function discover(existing:Set<string>,target=175){
  const groups=await Promise.all(Object.entries(labs).map(async ([org,originCountry])=>{
    const r=await fetch("https://huggingface.co/api/models?author="+org+"&filter=safetensors&sort=downloads&limit=200",
      {signal:AbortSignal.timeout(30000),redirect:"error"});
    if(!r.ok)throw Error("Organization query failed: "+org);
    return z.array(item).parse(await r.json()).filter(m=>canonical(m.id,org)&&
      (m.likes>=20||m.downloads>=5000)&&!m.tags.includes("peft")&&
      (["text-generation","image-text-to-text","text-to-image","text-to-video","any-to-any"].includes(m.pipeline_tag??"")||
        /^(deepseek|glm|kimi|flux|lfm|mixtral|mistral)/i.test(m.id.split("/")[1]!)))
      .sort((a,b)=>(b.likes+Math.sqrt(b.downloads))-(a.likes+Math.sqrt(a.downloads)))
      .map(m=>({repo:m.id,originCountry}));
  }));
  const queue=[...Array.from({length:200},(_,i)=>groups.flatMap(g=>g[i]??[])).flat()];
  const seen=new Set(existing);
  const selected=[];
  while(queue.length && seen.size<target){
    const batch=queue.splice(0,10);
    const results=await Promise.allSettled(batch.map(async e=>{
      if(seen.has(e.repo))return;
      const revision=await fetchRevision(e);
      const weights=revision.files.filter(f=>f.isLfs && f.path.endsWith(".safetensors"));
      if(!weights.length || weights.reduce((n,f)=>n+f.sizeBytes,0)<500_000_000 ||
        revision.files.length>260 || revision.files.some(f=>!f.isLfs && f.sizeBytes>64*1024*1024) ||
        revision.files.some(f=>/adapter_model\.safetensors|\.gguf$/i.test(f.path)))return;
      return revision;
    }));
    for(const result of results){
      if(result.status==="rejected"){console.warn("Unavailable metadata");continue;}
      const rev=result.value;
      if(!rev||seen.has(rev.model.hfRepoId)||seen.size>=target)continue;
      seen.add(rev.model.hfRepoId);
      selected.push(rev);
    }
  }
  if(seen.size<150)throw Error("Insufficient eligible revisions");
  return selected;
}
