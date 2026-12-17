"use client";

import {useState} from "react";
import {submitRepo} from "../registry";

export default function Submit(){
  const [input,setInput]=useState("");
  const [message,setMessage]=useState("");
  const [pending,setPending]=useState(false);
  const [indexed,setIndexed]=useState("");
  return <main className="discovery submit">
    <a href="/">&larr; Model registry</a>
    <h1>Submit a public model</h1>
    <p>Paste the Hugging Face link to a public GGUF or Safetensors repository. We index the pinned file list. Verification and download access require separate checks.</p>
    <form onSubmit={async e=>{
      e.preventDefault();
      const repo=/^https:\/\/huggingface\.co\/([a-z0-9][\w.-]*\/[a-z0-9][\w.-]*)\/?$/i.exec(input.trim())?.[1];
      if(!repo||repo.length>96){setMessage("Enter the repository URL without a file path or query.");return;}
      setPending(true);setMessage("Checking the publisher and indexing files...");
      try{
        const status=await submitRepo(repo);
        if(status===200){setIndexed(repo);setMessage("This repository is in the registry.");}
        else setMessage(status===429?"Submission limit reached. Try again later.":status===409?"Already submitted. Check the registry or retry in ten minutes.":status===422?"Check the exact spelling and make sure the repository is public, ungated and contains supported weights.":"Indexing unavailable. Try again later.");
      }catch{setMessage("Could not submit. Check your connection and browser support for Ed25519.");}
      finally{setPending(false);}
    }}>
      <label>Hugging Face URL<input type="url" required disabled={pending} value={input} placeholder="huggingface.co/org/model" onChange={e=>{setInput(e.target.value);setIndexed("");setMessage("");}}/></label>
      <button disabled={pending} className="action">{pending?"Indexing...":"Submit model"}</button>
    </form>
    <p role="status">{message} {indexed&&<a href={"/models/"+indexed}>View model &rarr;</a>}</p>
    <small>Your browser signs this request with a temporary key. No account or storage pledge required.</small>
  </main>;
}
