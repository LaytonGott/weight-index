"use client";

import {useParams} from "next/navigation";
import {useEffect,useState,type CSSProperties} from "react";
import {allFiles,bytes,family,useCatalog,type Model} from "../../../registry";
import {CopyValue,Details} from "../../../panels";
import {Publisher,tint} from "../../../marks";
import {licenseName} from "../../../model-ui";

type Files=Awaited<ReturnType<typeof allFiles>>;
const quants=["Q4_K_M","Q6_K","Q8_0","BF16"] as const;
const contexts=[4096,8192,32768];

function Memory({pin,related}:{pin:Model,related:Model[]}){
  const [files,setFiles]=useState<Files>();
  const [error,setError]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    allFiles(pin,controller.signal).then(setFiles).catch(()=>{if(!controller.signal.aborted)setError(true);});
    return ()=>controller.abort();
  },[pin]);
  if(error)return <p>File list unavailable. Refresh to retry.</p>;
  if(!files)return <p role="status">Reading pinned file sizes...</p>;
  const config=pin.kv?pin:related.find(x=>x.kv&&x.variant!=="uncensored");
  const count=Number(/(?:^|[-_])(\d+(?:\.\d+)?)b(?:[-_.]|$)/i.exec(pin.title)?.[1]);
  const tensorFiles=files.filter(f=>/\.safetensors$/i.test(f.path));
  const total=tensorFiles.reduce((sum,f)=>sum+Number(f.size_bytes),0);
  const supported=!!config||!!count||pin.format==="gguf";
  if(!supported)return <p>Context estimates are unavailable for this architecture. The pinned files total {bytes(pin.total_bytes)}.</p>;
  const kv=config?.kv??(count>=60?327680:count>=14?196608:131072);
  const limit=pin.context??config?.context;
  return <section className="memory">
    <h2>GPU memory by context</h2>
    <p>Estimated GiB for one sequence with all weights on the GPU. Select a GGUF variant for file-specific sizes.</p>
    <table><thead><tr><th>Weights</th>{contexts.map(c=><th key={c}>{c/1024}K</th>)}</tr></thead>
    <tbody>{quants.map((q,i)=>{
      const groups=new Map<string,number>();
      for(const f of files){
        if(!/\.gguf$/i.test(f.path)||/mmproj|imatrix|(^|\/)(mtp|dflash|draft|projector)[-_/]/i.test(f.path))continue;
        if(!new RegExp("(?:^|[-_.])"+q+"(?:[-_.]|$)","i").test(f.path.split("/").at(-1)!))continue;
        const name=f.path.replace(/-\d{5}-of-\d{5}\.gguf$/i,".gguf");
        groups.set(name,(groups.get(name)??0)+Number(f.size_bytes));
      }
      const actual=groups.size?Math.min(...groups.values()):0;
      const estimate=actual||(i===3&&total&&pin.format==="safetensors"&&count&&Math.abs(total/(count*2e9)-1)<0.15?total:count*1e9*[4.85,6.57,8.5,16][i]!/8);
      return <tr key={q}><td>{q}<small>{actual?"Pinned GGUF":estimate?"Projected":"Unavailable"}</small></td>
        {contexts.map(c=><td key={c}>{!estimate||limit&&c>limit?"-":((estimate+c*kv)/2**30+1).toFixed(1)}</td>)}</tr>;
    })}</tbody></table>
    <p className="fine">Includes 1 GiB of runtime overhead and {Math.round(kv/1024)} KiB per token for the FP16 cache {config?(config.id===pin.id?"from the pinned configuration":"from "+config.repo):"as a rough architecture estimate"}. Projected rows use approximate weight sizes and may have no downloadable file. A dash means unknown size or context beyond the published limit.</p>
    {pin.eligible&&!pin.files_missing_sha256&&pin.format==="gguf"&&files.some(f=>/q4_k_m.*\.gguf$/i.test(f.path))&&
      <CopyValue label="quant example" text={'weight-index pull '+pin.repo+' "*Q4_K_M*.gguf"'}/>}
    <p>Start with Q4_K_M when memory is tight. Q6_K and Q8_0 use more space for higher precision. BF16 retains 16-bit weights.</p>
  </section>;
}

export default function ModelPage(){
  const {org,repo}=useParams<{org:string,repo:string}>();
  const catalog=useCatalog("/api/models?limit=100",0);
  const pin=catalog?.data?.find(m=>m.repo.toLowerCase()===(org+"/"+repo).toLowerCase());
  const related=pin?catalog?.data?.filter(m=>family(m.title)===family(pin.title)).sort((a,b)=>b.downloads-a.downloads)??[]:[];
  return <main className="discovery">
    <a href="/">&larr; Model registry</a>
    {!catalog?<p role="status">Loading model family...</p>:!catalog.data?<p>Registry unavailable. Refresh to retry.</p>:!pin?<p>Repository not indexed. <a href="/submit">Submit it for indexing</a></p>:<>
      <header className="hero" style={{"--tint":tint(pin.repo)} as CSSProperties}>
        <div className="aura" aria-hidden="true"/>
        <div className="orb"><Publisher repo={pin.repo}/></div>
        <h1>{pin.title}</h1>
        <p className="pills"><span>{pin.publisher}</span><span>{bytes(pin.total_bytes)}</span>
          <span className={pin.eligible?"shareable":undefined}>{licenseName(pin.license_name)}{pin.eligible?" · pull eligible":""}</span>
          <span>{pin.format==="gguf"?"GGUF":"Safetensors"} &middot; {pin.file_count} files</span></p>
        <div className="spots" role="img" aria-label={pin.verified_backup_count+" of 3 verified copies"}>
          {[0,1,2].map(i=><span key={i} className={pin.verified_backup_count>i?"held":undefined}/>)}
        </div>
        <p className={"held "+pin.risk}><strong>{pin.verified_backup_count} of 3</strong> verified copies</p>
      </header>
      {related.length>1&&<section><h2>Model family</h2>
        {related.map(m=><a className="variant" key={m.id} href={"/models/"+m.repo} aria-current={m.id===pin.id?"page":undefined}>
          <span>{m.repo}</span><span>{m.variant} &middot; {m.format}</span>
        </a>)}</section>}
      <Memory pin={pin} related={related} key={pin.id}/>
      <section className="details"><Details pin={pin} key={pin.id}/></section>
    </>}
  </main>;
}
