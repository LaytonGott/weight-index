import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { completePin } from "./remote";
import { parseRevision, saveRevision } from "./huggingface";
import { testPostgres } from "./test-postgres";

test("remote bank validates pinned metadata, redirects and exact ranges before publishing",async t=>{
  const {db,pool}=await testPostgres(t);
  const pin={repo:"Test/Base",commit:"a".repeat(40)};
  const git=Buffer.from("abc");
  const weights=Buffer.alloc(8192,7);
  const sha256=createHash("sha256").update(weights).digest("hex");
  const blobId=createHash("sha1").update("blob 3\0").update(git).digest("hex");
  await saveRevision(db,parseRevision({...pin,originCountry:"US"},{id:pin.repo,sha:pin.commit,siblings:[
    {rfilename:"config a",size:3,blobId},{rfilename:"w",size:weights.length,blobId,lfs:{size:weights.length,sha256}}
  ]}));
  let mode="";
  t.mock.method(globalThis,"fetch",async (url:URL,init:RequestInit)=>{
    const headers=new Headers(init.headers);
    if(url.hostname==="huggingface.co") {
      assert.ok(url.pathname.includes("/resolve/"+pin.commit+"/"));
      if(url.pathname.endsWith("config%20a")) return new Response(mode==="git"?"abd":"abc");
      return new Response(null,{status:302,headers:{location:mode==="redirect"?"https://example.org/x":"https://cdn.hf.co/x",
        "x-linked-etag":mode==="oid"?"0".repeat(64):sha256,"x-repo-commit":pin.commit}});
    }
    assert.equal(headers.has("authorization"),false);
    const range=headers.get("range")!;
    const start=Number(range.split("=")[1]!.split("-")[0]);
    return new Response(weights.subarray(start,start+(mode==="short"?4095:4096)),{status:mode==="full"?200:206,
      headers:{"content-range":mode==="wrong"?"bytes 1-2/3":range.replace("="," ")+"/8192"}});
  });
  for(mode of ["git","redirect","oid","wrong","full","short"]) {
    await assert.rejects(completePin(db,pin,2));
    assert.equal((await pool.query("SELECT count(*) FROM file_checksums")).rows[0].count,"0");
    assert.equal((await pool.query("SELECT count(*) FROM verification_challenges")).rows[0].count,"0");
  }
  mode="";
  const ready=async()=> (await pool.query("SELECT bank_ready ok FROM verified_backup_counts")).rows[0].ok;
  await completePin(db,pin,0);
  assert.equal(await ready(),false);
  assert.equal((await completePin(db,pin,2)).challenges,4);
  assert.equal(await ready(),true);
  for(const row of (await pool.query('SELECT nonce,"offset",length,expected_digest FROM verification_challenges')).rows) {
    const data=row.length===3?git:weights;
    assert.equal(row.expected_digest,createHash("sha256").update(Buffer.from(row.nonce,"hex"))
      .update(data.subarray(Number(row.offset),Number(row.offset)+row.length)).digest("hex"));
  }
});
