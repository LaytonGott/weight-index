"use client";

import {useParams} from "next/navigation";
import {useEffect,useRef,useState,type CSSProperties} from "react";
import {ArrowLeft,Check,HardDrive} from "lucide-react";
import {bytes,family,manifest,useCatalog,useRead,type Model} from "../../../registry";
import {AllFiles,Details,Guide,KeepCopy,Modal} from "../../../panels";
import {Activity} from "../../../activity";
import {Publisher,tint} from "../../../marks";
import {CoverageRing,licenseName} from "../../../model-ui";
import {pickerSpace} from "../../../storage";
import {TopBar,type Panel} from "../../../top-bar";

const day=new Intl.DateTimeFormat("en-US",{month:"short",day:"numeric",year:"numeric",timeZone:"UTC"});

// The first files of the pinned revision.
function FirstFiles({pin}:{pin:Model}){
  const page=useRead("/api/manifest?snapshot_id="+pin.id+"&limit=3",manifest,0);
  const data=page?.data;
  const valid=data&&data.snapshot_id===pin.id&&data.hf_repo_id===pin.repo&&data.hf_commit_sha===pin.hf_commit_sha;
  return <section className="files">
    <h2>Files <span>&middot; {pin.file_count.toLocaleString("en-US")}</span></h2>
    {!page?<p role="status">Loading files...</p>:!valid?<p role="alert">File list unavailable. Refresh to retry.</p>:<>
      <ul>{data.files.map(f=><li key={f.file_id}><bdi>{f.path}</bdi><span>{bytes(f.size_bytes)}</span></li>)}</ul>
    </>}
  </section>;
}

export default function ModelPage(){
  const {org,repo}=useParams<{org:string,repo:string}>();
  const catalog=useCatalog("/api/models?limit=100",0);
  const [panel,show]=useState<Panel|"copy"|"details"|"files">();
  const [input,setInput]=useState("");
  const [space,setSpace]=useState(0);
  useEffect(()=>{ setSpace(pickerSpace()); },[]);
  const search=useRef<HTMLInputElement>(null);
  const pin=catalog?.data?.find(m=>m.repo.toLowerCase()===(org+"/"+repo).toLowerCase());
  const variants=pin?catalog?.data?.filter(m=>m.id!==pin.id&&family(m.title)===family(pin.title))
    .sort((a,b)=>b.downloads-a.downloads)??[]:[];
  useEffect(()=>{
    // Switching from Keep a copy to all steps removes the focused button, so move focus to the new title.
    if(panel==="details")document.getElementById("panel-title")?.focus();
  },[panel]);
  const copies=pin?.verified_backup_count??0;
  const paused=pin&&(!pin.bank_ready||pin.files_missing_sha256>0);
  return <>
    <TopBar input={input} setInput={setInput} search={search} show={show}
      submit={()=>{ if(input.trim())location.assign("/?q="+encodeURIComponent(input.trim())); }}/>
    <main className="discovery">
      <a href={space?"/contribute#space="+space:"/"} className="back"><ArrowLeft size={15} aria-hidden="true"/>{space?"Matching models":"All models"}</a>
      {!catalog?<p role="status">Loading model...</p>:!catalog.data?<p>Registry unavailable. Refresh to retry.</p>:!pin?<p>Repository not indexed. <a href="/submit">Submit it for indexing</a></p>:<>
        <header className="hero" style={{"--tint":tint(pin.repo)} as CSSProperties}>
          <div className="aura" aria-hidden="true"/>
          <div className="orb"><Publisher repo={pin.repo}/></div>
          <h1>{pin.title}</h1>
          <p className="pills"><span>{pin.publisher}</span><span>{bytes(pin.total_bytes)}</span>
            <span className={pin.eligible?"shareable":undefined}>{licenseName(pin)}{pin.eligible?" \u00b7 Shareable":""}</span></p>
          <div className="spots" aria-hidden="true">
            {[0,1,2].map(i=><span key={i} className={copies>i?"held":undefined}>{copies>i&&<Check size={18} strokeWidth={2.5}/>}</span>)}
          </div>
          <p className="coverage"><strong>{copies.toLocaleString("en-US")} verified {copies===1?"copy":"copies"}</strong>
            {" \u00b7 "}{copies<3?(3-copies)+" more needed":"Goal of 3 met"}</p>
          {paused&&<p className="paused">Verification paused</p>}
          <div className="keep">
            <button className="action" onClick={()=>show(pin.eligible||paused?"copy":"details")}>
              <HardDrive size={16} aria-hidden="true"/>{paused?"Setup details":pin.eligible?"Keep a copy":"Verify my copy"}
            </button>
            <button className="view-files" onClick={()=>show("files")}>View all files</button>
          </div>
        </header>
        <div className="facts">
          <section>
            <h2>Snapshot</h2>
            <dl>
              <dt>Commit</dt><dd className="mono" title={pin.hf_commit_sha}>{pin.hf_commit_sha.slice(0,7)}</dd>
              <dt>Sealed</dt><dd>{day.format(new Date(pin.sealed))}</dd>
              <dt>Checksums</dt>{pin.files_missing_sha256
                ?<dd className="pending">{pin.files_missing_sha256} pending</dd>
                :<dd className="complete">Complete</dd>}
              <dt>Public mirrors</dt><dd>{!pin.eligible?"Verification only":pin.mirrors.length?pin.mirrors.length+" verified":"None verified"}</dd>
              {pin.seeders!==undefined&&<><dt>Seeders</dt><dd>{pin.seeders.toLocaleString("en-US")}</dd></>}
            </dl>
          </section>
          <FirstFiles pin={pin}/>
          {!!variants.length&&<section className="related">
            <h2>Variants</h2>
            <ul className="variants">{variants.map(m=><li key={m.id} style={{"--tint":tint(m.repo)} as CSSProperties}>
              <Publisher repo={m.repo}/>
              <div className="min-w-0"><a href={"/models/"+m.repo}>{m.title}</a><span>{bytes(m.total_bytes)}</span></div>
              <div className="copies" title={m.verified_backup_count+" verified copies"}>
                <CoverageRing model={m} size={36}/>
                <span className="count">{m.verified_backup_count}<span className="sr-only"> verified copies</span></span>
              </div>
            </li>)}</ul>
          </section>}
        </div>
      </>}
    </main>
    {panel&&<Modal close={()=>show(undefined)}>
      {panel==="activity"?<Activity/>:panel==="guide"||panel==="join"?<Guide join={panel==="join"}/>:
        !pin?null:panel==="copy"?<KeepCopy pin={pin} spaceGB={space} more={()=>show("details")}/>:panel==="files"?<AllFiles pin={pin}/>:<Details pin={pin} spaceGB={space}/>}
    </Modal>}
  </>;
}
