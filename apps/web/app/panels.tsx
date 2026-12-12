import { useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, Magnet, X } from "lucide-react";
import { bytes, freshMagnet, manifest, useRead, type Model } from "./registry";

export function Modal({ close, children }: { close: () => void, children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog ref={dialog} onCancel={event => {
    event.preventDefault();
    event.currentTarget.close();
    close();
  }} aria-labelledby="panel-title">
    <button className="dismiss" aria-label="Close" onClick={() => { dialog.current?.close(); close(); }}><X size={19}/></button>
    {children}
  </dialog>;
}

function Command({ text }: { text: string }) {
  const [status, setStatus] = useState("");
  return <>
    <div className="command"><code>{text}</code><button aria-label="Copy command" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setStatus("Copied"); }
      catch { setStatus("Select the command to copy it manually."); }
    }}><Copy size={16}/></button></div>
    <span role="status">{status}</span>
  </>;
}

// No URL components, paths or repository names supplied by the API enter a command.
function registryOrigin() {
  const origin = location.origin;
  return /^(https:\/\/[a-z0-9.-]+|http:\/\/(127\.0\.0\.1|localhost))(:[0-9]+)?$/.test(origin)
    ? origin : null;
}

export function Guide({ join }: { join: boolean }) {
  const origin = registryOrigin();
  if (!join) return <>
    <h2 id="panel-title">How it works</h2>
    <h3>What counts as a backup?</h3>
    <p>The CLI checks every local file against its SHA-256. The registry samples a random range in each nonempty file and checks a signed answer. Only complete sets of recent passes count.</p>
    <p>Verified storage sums the size of each current revision once per verified key. Sampling cannot prove every byte is intact or that keys use separate disks.</p>
    <h3>Which models need help?</h3>
    <p>Critical models have no verified backups. At risk means one or two. Healthy models have at least three. The headline counts every model with at least one backup.</p>
    <h3>What is an active seeder?</h3>
    <p>A verified key reporting that it shares a revision through an external client. Reports expire after an hour. Each key and revision pair counts once. Reachability is unconfirmed.</p>
  </>;
  return <>
    <h2 id="panel-title">Contribute storage</h2>
    <p>Use the Rust CLI from the weight-index repository. Your files stay on your disk. Seeding is optional.</p>
    <h3><span className="mono">1.</span> Create your private key once</h3>
    <Command text="cargo run --locked -- init"/>
    <p>Keep the key private and backed up. There is no account recovery.</p>
    {origin ? <>
      <h3><span className="mono">2.</span> Register your storage budget</h3>
      <p>Replace the <span className="mono">50 GB</span> example with your available bytes. Confirm the registry address before signing.</p>
      <Command text={"cargo run --locked -- register --registry " + origin + " --bytes 50000000000"}/>
      <h3><span className="mono">3.</span> Find a model that fits</h3>
      <Command text={"cargo run --locked -- recommend --registry " + origin}/>
      <p>Check the publisher terms and obtain the exact revision independently. Open its model details for the verification command.</p>
      <h3>Optional public profile</h3>
      <p>Private by default. Publishing links future complete backups to a random ID, model names and UTC dates. Others can record these links. Hiding removes them from the feed.</p>
      <Command text={"cargo run --locked -- profile publish --registry " + origin}/>
      <Command text={"cargo run --locked -- profile hide --registry " + origin}/>
    </> : <p>Open the registry over HTTPS to register.</p>}
  </>;
}

function Retrieval({ pin }: { pin: Model }) {
  const [status, setStatus] = useState<"idle" | "pending" | "revoked" | "copied" | "error">("idle");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function copy() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus("pending");
    try {
      // Start the write inside the tap. WebKit expires user activation across fetch.
      const payload = freshMagnet(pin, controller.signal).then(magnet => {
        controller.signal.throwIfAborted();
        if (!magnet) {
          setStatus("revoked");
          throw new Error("Unavailable");
        }
        return new Blob([magnet], { type: "text/plain" });
      });
      // Observe both failures, even if the browser denies clipboard access first.
      void payload.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": payload })]);
      setStatus("copied");
    } catch {
      setStatus(current => current === "revoked" ? current : "error");
    } finally { pending.current = null; }
  }
  return <section>
    <h3>Community retrieval</h3>
    {pin.seeders === undefined || status === "revoked"
      ? <p role="status">Retrieval unavailable for this revision.</p>
      : <>
        <p><span className="mono">{pin.seeders}</span> active {pin.seeders === 1 ? "seeder" : "seeders"} reported. Reachability is unconfirmed. Check the publisher terms. Using a public DHT reveals your network address to peers.</p>
        <button className="secondary" onClick={copy} disabled={status === "pending"}><Magnet size={16}/>Copy magnet</button>
        <span role="status">
          {status === "copied" && "Magnet copied"}
          {status === "pending" && "Checking permission..."}
          {status === "error" && "Could not copy. Check permission and try again."}
        </span>
      </>}
  </section>;
}

function Files({ pin }: { pin: Model }) {
  const [pages, setPages] = useState<string[]>([]);
  const [version, setVersion] = useState(0);
  const cursor = pages.at(-1);
  const result = useRead("/api/manifest?snapshot_id=" + pin.id + "&limit=5" +
    (cursor ? "&cursor=" + cursor : ""), manifest, version);
  const data = result?.data;
  if (!result) return <p role="status">Loading files...</p>;
  if (!data || data.snapshot_id !== pin.id || data.hf_repo_id !== pin.repo ||
    data.hf_commit_sha !== pin.hf_commit_sha || !data.files.length)
    return <p role="alert">Manifest unavailable. <button onClick={() => { document.getElementById("files")?.focus(); setVersion(v => v+1); }}>Retry</button></p>;
  const next = data.next_cursor;
  return <>
    <ul>{data.files.map(f => <li key={f.file_id}>
      <strong><bdi>{f.path}</bdi></strong> <span className="mono">({bytes(f.size_bytes)})</span>
      <code>{f.sha256 ?? "SHA-256 pending"}</code>
    </li>)}</ul>
    {(next || cursor) && <div className="paging"><span>Page {pages.length+1}</span>
      <button disabled={!cursor} onClick={() => { document.getElementById("files")?.focus(); setPages(p => p.slice(0,-1)); }}>Previous files</button>
      <button disabled={!next} onClick={() => { document.getElementById("files")?.focus(); if (next) setPages(p => [...p,next]); }}>Next files</button></div>}
  </>;
}

export function Details({ pin }: { pin: Model }) {
  const origin = registryOrigin();
  return <>
    <h2 id="panel-title" className="mono">{pin.repo}</h2>
    <p><span className="mono">{bytes(pin.total_bytes)}</span> &middot; {pin.license_name ?? "Unknown license"} &middot; <span className="mono">{pin.verified_backup_count}</span> verified {pin.verified_backup_count === 1 ? "backup" : "backups"}</p>
    <h3>Hugging Face commit</h3><code>{pin.hf_commit_sha}</code>
    <h3>Snapshot ID</h3><code>{pin.id}</code>
    <Retrieval pin={pin}/>
    <h3>Verify a local copy</h3>
    {pin.files_missing_sha256 ? <p>Waiting for <span className="mono">{pin.files_missing_sha256}</span> trusted checksums.</p> :
      origin ? <>
        <p>Use your registered key. Replace ./model with the dedicated read-only folder for this exact commit.</p>
        <Command text={"cargo run --locked -- verify --registry " + origin + " --snapshot " + pin.id + " --root ./model"}/>
      </> : <p>Use HTTPS for CLI instructions.</p>}
    <h3 id="files" tabIndex={-1}>Files and SHA-256 <span className="mono">({pin.file_count})</span></h3>
    <Files pin={pin}/>
  </>;
}
