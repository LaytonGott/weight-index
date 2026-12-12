import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export function profileSigner() {
  const pair = generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({type:"spki",format:"der"}).subarray(-32).toString("hex");
  function signed(origin:string, input:object|string, ts=Math.floor(Date.now()/1000), target="/api/profile") {
    const body = typeof input==="string" ? input : JSON.stringify(input);
    const nonce = randomBytes(32).toString("hex");
    const digest = createHash("sha256").update(body).digest("hex");
    const message = ["weight-index/v2",origin,"POST",target,ts,nonce,digest].join("\n");
    const signature = sign(null,Buffer.from(message),pair.privateKey).toString("hex");
    return new Request(origin+"/api/profile",{method:"POST",body,headers:{
      "Content-Type":"application/json",
      Authorization:`Ed25519 key=${key},ts=${ts},nonce=${nonce},sig=${signature}`,
    }});
  }
  return {key,signed};
}
