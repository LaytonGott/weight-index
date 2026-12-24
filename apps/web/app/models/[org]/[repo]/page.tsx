"use client";

import {useParams} from "next/navigation";
import {useEffect,useState,type CSSProperties} from "react";
import {ArrowLeft} from "lucide-react";
import {bytes,family,manifest,sharing,useCatalog,useRead,type Model} from "../../../registry";
import {AllFiles,Details,GetModel,KeepCopy,Modal,ShareModel} from "../../../panels";
import {Publisher,tint} from "../../../marks";
import {licenseName} from "../../../model-ui";
import {pickerSpace} from "../../../storage";
import {TopBar} from "../../../top-bar";

const day=new Intl.DateTimeFormat("en-US",{month:"short",day:"numeric",year:"numeric",timeZone:"UTC"});

function coverage(copies:number){
  if(!copies)return "No one has kept a copy here yet. If the original goes offline, it could be lost.";
  if(copies===1)return "Only 1 copy is kept here. It needs 2 more to be safer.";
  if(copies===2)return "2 copies are kept here. It needs 1 more to be safer.";
  return copies.toLocaleString("en-US")+" copies are kept here. That meets the goal of 3, and more always help.";
}

// Why this model is safe, or not, from the number of people sharing it right now.
function Sharing({pin}:{pin:Model}){
  const page=useRead("/api/sharing?snapshot_id="+pin.id,sharing,0);
  const people=page?.data?.snapshot_id===pin.id?page.data.sharing:null;
  return <p className="why" role="status">{!page?"Checking who is sharing this...":people===null?
    "People can share this model with each other. We could not check how many are sharing right now.":!people?
    "Nobody is sharing this right now. If you have it, share it so others can still get it.":
    <><b>{people.toLocaleString("en-US")} sharing now.</b> You can get it from them even if Hugging Face takes it down.</>}</p>;
}

// The first files of the pinned revision.
function FirstFiles({pin,all}:{pin:Model,all:()=>void}){
  const page=useRead("/api/manifest?snapshot_id="+pin.id+"&limit=3",manifest,0);
  const data=page?.data;
  const valid=data&&data.snapshot_id===pin.id&&data.hf_repo_id===pin.repo&&data.hf_commit_sha===pin.hf_commit_sha;
  return <section className="files">
    <h2>Files</h2>
    {!page?<p role="status">Loading files...</p>:!valid?<p role="alert">File list unavailable. Refresh to retry.</p>:<>
      <ul>{data.files.map(f=><li key={f.file_id}><bdi>{f.path}</bdi><span>{bytes(f.size_bytes)}</span></li>)}</ul>
    </>}
    <button className="all" onClick={all}>{pin.file_count===1?"View file details":"View all "+pin.file_count.toLocaleString("en-US")+" files"}</button>
  </section>;
}

export default function ModelPage(){
  const {org,repo}=useParams<{org:string,repo:string}>();
  const catalog=useCatalog("/api/models?limit=100",0);
  const [panel,show]=useState<"get"|"share"|"copy"|"details"|"files">();
  const [space,setSpace]=useState(0);
  useEffect(()=>{ setSpace(pickerSpace()); },[]);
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
    <TopBar/>
    <main className="discovery">
      <a href={space?"/contribute#space="+space:"/"} className="back"><ArrowLeft size={15} aria-hidden="true"/>{space?"Matching models":"All models"}</a>
      {!catalog?<p role="status">Loading model...</p>:!catalog.data?<p>Could not load this model. Refresh to retry.</p>:!pin?<p>This model is not listed yet. <a href="/submit">Add it</a></p>:<>
        <header className="hero" style={{"--tint":tint(pin.repo)} as CSSProperties}>
          <div className="aura" aria-hidden="true"/>
          <div className="orb"><Publisher repo={pin.repo}/></div>
          <h1>{pin.title}</h1>
          <p className="line">{pin.publisher} &middot; {bytes(pin.total_bytes)} &middot; {licenseName(pin)}</p>
          {pin.shared?<><Sharing pin={pin}/>
          <div className="keep">
            <button className="action" onClick={()=>show("get")}>Download</button>
            <button className="action quiet" onClick={()=>show("share")}>Share</button>
          </div>
          <p className="need">Free. Download it to use it. Share it to keep it available.</p></>:<>
          <p className="why">{coverage(copies)}</p>
          <div className="keep">
            <button className="action" onClick={()=>show(pin.eligible||paused?"copy":"details")}>
              {paused?"Setup details":pin.eligible?"Keep a copy":"Verify my copy"}
            </button>
          </div>
          <p className="need">{paused?"New copies cannot be checked right now.":pin.eligible?
            "Free. Uses "+bytes(pin.total_bytes)+" on your drive.":"For people who already have this model."}</p></>}
        </header>
        <div className="facts">
          <section>
            <h2>Details</h2>
            <dl>
              <dt>Version</dt><dd className="mono" title={pin.hf_commit_sha}>{pin.hf_commit_sha.slice(0,7)}</dd>
              <dt>Added</dt><dd>{day.format(new Date(pin.sealed))}</dd>
              <dt>Checksums</dt>{pin.files_missing_sha256
                ?<dd className="pending">{pin.files_missing_sha256} pending</dd>
                :<dd className="complete">Complete</dd>}
              {pin.shared?<><dt>Checked copies</dt><dd><button className="inline" onClick={()=>show(pin.eligible?"copy":"details")}>{copies} of 3</button></dd></>:
                pin.seeders!==undefined&&<><dt>Seeders</dt><dd>{pin.seeders.toLocaleString("en-US")}</dd></>}
            </dl>
          </section>
          <FirstFiles pin={pin} all={()=>show("files")}/>
          {!!variants.length&&<section className="related">
            <h2>Other versions</h2>
            <ul className="variants">{variants.map(m=><li key={m.id} style={{"--tint":tint(m.repo)} as CSSProperties}>
              <Publisher repo={m.repo}/>
              <div className="min-w-0"><a href={"/models/"+m.repo}>{m.title}</a><span>{m.publisher}</span></div>
              <span>{bytes(m.total_bytes)}</span>
            </li>)}</ul>
          </section>}
          <p className="owner">Is this your model? <a href="/takedown">Request a removal</a></p>
        </div>
      </>}
    </main>
    {panel&&pin&&<Modal close={()=>show(undefined)}>
      {panel==="get"?<GetModel pin={pin} files={()=>show("files")}/>:panel==="share"?<ShareModel pin={pin}/>:panel==="copy"?<KeepCopy pin={pin} spaceGB={space} more={()=>show("details")}/>:panel==="files"?<AllFiles pin={pin}/>:<Details pin={pin} spaceGB={space}/>}
    </Modal>}
  </>;
}
