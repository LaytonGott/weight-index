"use client";

import {useParams} from "next/navigation";
import {useEffect,useRef,useState,type CSSProperties} from "react";
import {ArrowLeft} from "lucide-react";
import {bytes,family,manifest,useCatalog,useRead,type Model} from "../../../registry";
import {CopyValue,Details,Guide,KeepCopy,Modal,registryOrigin} from "../../../panels";
import {Activity} from "../../../activity";
import {Publisher,tint} from "../../../marks";
import {CoverageRing,licenseName} from "../../../model-ui";
import {TopBar,type Panel} from "../../../top-bar";

const day=new Intl.DateTimeFormat("en-US",{month:"short",day:"numeric",year:"numeric",timeZone:"UTC"});

// The first files of the pinned revision. Show all opens the full list.
function FirstFiles({pin,all}:{pin:Model,all:()=>void}){
  const page=useRead("/api/manifest?snapshot_id="+pin.id+"&limit=3",manifest,0);
  const data=page?.data;
  const valid=data&&data.snapshot_id===pin.id&&data.hf_repo_id===pin.repo&&data.hf_commit_sha===pin.hf_commit_sha;
  return <section className="files">
    <h2>Files <span>&middot; {pin.file_count.toLocaleString("en-US")}</span></h2>
    {!page?<p role="status">Loading files...</p>:!valid?<p role="alert">File list unavailable. Refresh to retry.</p>:<>
      <ul>{data.files.map(f=><li key={f.file_id}><bdi>{f.path}</bdi><span>{bytes(f.size_bytes)}</span></li>)}</ul>
      {pin.file_count>data.files.length&&<button onClick={all}>Show all</button>}
    </>}
  </section>;
}

export default function ModelPage(){
  const {org,repo}=useParams<{org:string,repo:string}>();
  const catalog=useCatalog("/api/models?limit=100",0);
  const [panel,show]=useState<Panel|"copy"|"details"|"files">();
  const [input,setInput]=useState("");
  const search=useRef<HTMLInputElement>(null);
  const pin=catalog?.data?.find(m=>m.repo.toLowerCase()===(org+"/"+repo).toLowerCase());
  const variants=pin?catalog?.data?.filter(m=>m.id!==pin.id&&family(m.title)===family(pin.title))
    .sort((a,b)=>b.downloads-a.downloads)??[]:[];
  useEffect(()=>{
    if(panel==="files")document.getElementById("files")?.scrollIntoView({block:"start"});
    // Switching from Keep a copy to all steps removes the focused button, so move focus to the new title.
    if(panel==="details")document.getElementById("panel-title")?.focus();
  },[panel]);
  const copies=pin?.verified_backup_count??0;
  return <>
    <TopBar input={input} setInput={setInput} search={search} show={show} nav={false}
      submit={()=>{ if(input.trim())location.assign("/?q="+encodeURIComponent(input.trim())); }}/>
    <main className="discovery">
      <a href="/" className="back"><ArrowLeft size={15} aria-hidden="true"/>All models</a>
      {!catalog?<p role="status">Loading model...</p>:!catalog.data?<p>Registry unavailable. Refresh to retry.</p>:!pin?<p>Repository not indexed. <a href="/submit">Submit it for indexing</a></p>:<>
        <header className="hero" style={{"--tint":tint(pin.repo)} as CSSProperties}>
          <div className="aura" aria-hidden="true"/>
          <div className="orb"><Publisher repo={pin.repo}/></div>
          <h1>{pin.title}</h1>
          <p className="pills"><span>{pin.publisher}</span><span>{bytes(pin.total_bytes)}</span>
            <span className={pin.eligible?"shareable":undefined}>{licenseName(pin.license_name)}{pin.eligible?" · shareable":""}</span></p>
          <div className="keep">
            <button className="action" onClick={()=>show("copy")}>Keep a copy</button>
            {/* Only rendered after the client loads the catalog, so location exists. */}
            <CopyValue label="use command" text={"weight-index use "+pin.repo+(registryOrigin()?" --registry "+registryOrigin():"")}/>
          </div>
          <div className="spots" role="img" aria-label={copies+" of 3 verified copies"}>
            {[0,1,2].map(i=><span key={i} className={copies>i?"held":undefined}/>)}
          </div>
          <p className={"held "+pin.risk}><strong>{copies} of 3</strong> copies.</p>
        </header>
        <div className={"facts"+(variants.length?"":" single")}>
          <div>
            <section>
              <h2>Snapshot</h2>
              <dl>
                <dt>Commit</dt><dd className="mono" title={pin.hf_commit_sha}>{pin.hf_commit_sha.slice(0,7)}</dd>
                <dt>Sealed</dt><dd>{day.format(new Date(pin.sealed))}</dd>
                <dt>Checksums</dt>{pin.files_missing_sha256
                  ?<dd className="pending">{pin.files_missing_sha256} pending</dd>
                  :<dd className="complete">Complete</dd>}
                {pin.eligible&&<><dt>Seeders</dt><dd>{(pin.seeders??0).toLocaleString("en-US")}</dd></>}
              </dl>
            </section>
            <FirstFiles pin={pin} all={()=>show("files")}/>
          </div>
          {!!variants.length&&<section>
            <h2>Variants</h2>
            <ul className="variants">{variants.map(m=><li key={m.id} style={{"--tint":tint(m.repo)} as CSSProperties}>
              <Publisher repo={m.repo}/>
              <div className="min-w-0"><a href={"/models/"+m.repo}>{m.title}</a><span>{bytes(m.total_bytes)}</span></div>
              <div className="copies" title={m.verified_backup_count+" of 3 verified copies"}>
                <CoverageRing model={m} size={36}/>
                <span className="count">{m.verified_backup_count}</span>
              </div>
            </li>)}</ul>
          </section>}
        </div>
      </>}
    </main>
    {panel&&<Modal close={()=>show(undefined)}>
      {panel==="activity"?<Activity/>:panel==="guide"||panel==="join"?<Guide join={panel==="join"}/>:
        !pin?null:panel==="copy"?<KeepCopy pin={pin} more={()=>show("details")}/>:<Details key={panel} pin={pin}/>}
    </Modal>}
  </>;
}
