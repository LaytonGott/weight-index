"use client";

import {useState} from "react";
import {ArrowLeft} from "lucide-react";
import {submitRepo} from "../registry";
import {TopBar} from "../top-bar";

export default function Submit(){
  const [input,setInput]=useState("");
  const [message,setMessage]=useState("");
  const [pending,setPending]=useState(false);
  const [indexed,setIndexed]=useState("");
  return <><TopBar current="submit"/><main className="discovery submit">
    <a href="/" className="back"><ArrowLeft size={15} aria-hidden="true"/>All models</a>
    <h1>Add a model</h1>
    <p className="intro">Paste the link to a public model on Hugging Face. It needs GGUF or Safetensors files.</p>
    <form onSubmit={async e=>{
      e.preventDefault();
      const repo=/^https:\/\/huggingface\.co\/([a-z0-9][\w.-]*\/[a-z0-9][\w.-]*)\/?$/i.exec(input.trim())?.[1];
      if(!repo||repo.length>96){setMessage("Enter the repository URL without a file path or query.");return;}
      setPending(true);setMessage("Checking the model and listing its files...");
      try{
        const status=await submitRepo(repo);
        if(status===200){setIndexed(repo);setMessage("This model is in the list.");}
        else setMessage(status===429?"Submission limit reached. Try again later.":status===409?"Already submitted. Check the list or try again in ten minutes.":status===422?"Check the exact spelling and make sure the repository is public, ungated and contains supported weights.":"Could not add models right now. Try again later.");
      }catch{setMessage("Could not submit. Check your connection and browser support for Ed25519.");}
      finally{setPending(false);}
    }}>
      <label>Hugging Face URL<input type="url" required disabled={pending} value={input} placeholder="huggingface.co/org/model" onChange={e=>{setInput(e.target.value);setIndexed("");setMessage("");}}/></label>
      <button disabled={pending} className="action">{pending?"Adding...":"Add model"}</button>
    </form>
    <p role="status">{message} {indexed&&<a href={"/models/"+indexed}>View model &rarr;</a>}</p>
    <small>No account needed. Adding a model lists its files here. It does not make a copy.</small>
  </main></>;
}
