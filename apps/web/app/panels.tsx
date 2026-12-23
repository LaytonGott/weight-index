import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronRight, Copy, Download, File, Magnet, X } from "lucide-react";
import { reviewedLicense, type LicenseText } from "@weight-index/db/licenses";
import { Activity } from "./activity";
import { CoverageRing, licenseName, risks } from "./model-ui";
import { Publisher } from "./marks";
import { storageGB } from "./storage";
import { bytes, freshMagnet, manifest, readManifest, useRead, type ManifestFile, type Model } from "./registry";

export function Modal({ close, children }: { close: () => void, children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog ref={dialog} onClick={event => {
    if (event.target !== event.currentTarget) return;
    const box = event.currentTarget.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
      event.currentTarget.close(); close();
    }
  }} onCancel={event => {
    event.preventDefault();
    event.currentTarget.close();
    close();
  }} aria-labelledby="panel-title">
    <button className="dismiss" aria-label="Close" onClick={() => { dialog.current?.close(); close(); }}><X size={19}/></button>
    <div className="panel-body">{children}</div>
  </dialog>;
}

export function CopyValue({ text, label = "command" }: { text: string, label?: string }) {
  const [result, setResult] = useState("");
  return <div className="copy-value">
    <code>{text}</code>
    <button aria-label={"Copy " + label} title={"Copy " + label} onClick={async () => {
      try { await navigator.clipboard.writeText(text); setResult("Copied"); }
      catch { setResult("Select the text to copy it manually."); }
    }}>{result === "Copied" ? <Check size={16}/> : <Copy size={16}/>}</button>
    {result && <span role="status">{result}</span>}
  </div>;
}

// Shell arguments below are restricted to validated repo IDs, hashes, UUIDs and numeric budgets.
export function registryOrigin() {
  const origin = location.origin;
  return /^(https:\/\/[a-z0-9.-]+|http:\/\/(127\.0\.0\.1|localhost))(:[0-9]+)?$/.test(origin)
    ? origin : null;
}

// One install command, for the visitor's own system first.
function Install({ origin, title }: { origin: string, title: ReactNode }) {
  const [windows, setWindows] = useState(() => navigator.userAgent.includes("Windows"));
  return <>
    <div className="install">
      {title}
      <div role="group" aria-label="Your computer">
        <button aria-pressed={windows} onClick={() => setWindows(true)}>Windows</button>
        <button aria-pressed={!windows} onClick={() => setWindows(false)}>Mac or Linux</button>
      </div>
    </div>
    <span>{windows ? "Open the Start menu, type PowerShell, and paste this in." : "Open Terminal and paste this in. Then open a new window."}</span>
    {windows ? <CopyValue key="windows" text={"irm " + origin + "/install.ps1 | iex"} label="PowerShell installer"/>
      : <CopyValue key="shell" text={"curl -fsSL " + origin + "/install.sh | sh"} label="shell installer"/>}
  </>;
}

function Setup({ space = 50 }: { space?: number }) {
  const origin = registryOrigin();
  const [input, setInput] = useState(String(space));
  const budget = BigInt(storageGB(input)) * 1000000000n;
  const valid = budget > 0n;
  return <>
    <p>Keep a model on your own disk. The CLI sends signed proofs without uploading your files. Seeding is optional.</p>
    {origin ? <Install origin={origin} title={<h3>1. Install the tool</h3>}/> : <h3>1. Install the tool</h3>}
    <p>Review the installer first. It verifies the release checksum.</p>
    <h3>2. Create a private key once</h3>
    <p>Skip this if you have a key. Keep a private backup. Lost keys cannot be recovered.</p>
    <CopyValue text="weight-index init" label="key command"/>
    {origin ? <>
      <h3>3. Register your storage budget</h3>
      <p>Choose how much space to offer. Registration leaves your disk unchanged. Confirm the registry address before signing.</p>
      <label className="budget">Available space <input inputMode="numeric" value={input} maxLength={7}
        aria-invalid={!valid} onChange={event => setInput(event.target.value)}/> GB</label>
      {valid ? <CopyValue key={String(budget)} label="registration command"
        text={"weight-index register --registry " + origin + " --bytes " + budget}/> :
        <p role="alert">Enter a whole number from 1 to 9,007,199 GB.</p>}
      <h3>4. Find a model that fits</h3>
      <CopyValue text={"weight-index recommend --registry " + origin} label="recommendation command"/>
      <p>Check the publisher terms and obtain the exact revision independently. Open the model in the registry for verification steps.</p>
      <details className="more">
        <summary>Optional public profile<ChevronRight size={16}/></summary>
        <p>Your profile starts private. Publishing links future verified backups, model names and UTC dates to a random ID. Hiding it removes the feed entries. Others may have saved them.</p>
        <h4>Publish profile</h4>
        <CopyValue text={"weight-index profile publish --registry " + origin} label="publish command"/>
        <h4>Hide profile</h4>
        <CopyValue text={"weight-index profile hide --registry " + origin} label="hide command"/>
      </details>
    </> : <p>Open the registry over HTTPS to register.</p>}
  </>;
}

// Command line setup, opened from the storage page.
export function SetupGuide({ space }: { space?: number }) {
  return <>
    <h2 id="panel-title" tabIndex={-1}>Set up the CLI</h2>
    <Setup space={space}/>
  </>;
}

export function Guide() {
  const [activity, setActivity] = useState(false);
  const shown = useRef(activity);
  useEffect(() => {
    // Switching views removes the focused button, so move focus to the new title.
    if (shown.current === activity) return;
    shown.current = activity;
    const title = document.getElementById("panel-title");
    title?.focus({ preventScroll: true });
    title?.closest(".panel-body")?.scrollTo(0, 0);
  }, [activity]);
  if (activity) return <>
    <button className="help" onClick={() => setActivity(false)}><ArrowLeft size={15}/>How it works</button>
    <Activity/>
  </>;
  return <>
    <h2 id="panel-title" tabIndex={-1}>How it works</h2>
    <ol className="steps">
      <li><strong>Pick a model</strong><span>Each one needs three copies.</span></li>
      <li><strong>Keep it on your drive</strong><span>We never upload your files.</span></li>
      <li><strong>We check your copy</strong><span>Renew it every 30 days.</span></li>
    </ol>
    <a className="action" href="/contribute">Find a model to keep</a>
    <details className="more">
      <summary>More<ChevronRight size={16}/></summary>
      <div className="guide-links">
        <a href="/submit">Add a model</a>
        <button onClick={() => setActivity(true)}>Recent activity</button>
        <a href="/catalog.jsonl" download>Download catalog</a>
        <a href="/agent-setup.txt">Agent guide</a>
        <a href="/takedown">Request a removal</a>
      </div>
    </details>
  </>;
}

function Retrieval({ pin, open = false, agree }: { pin: Model, open?: boolean, agree?: "download" | "share" }) {
  const [status, setStatus] = useState<"idle" | "pending" | "revoked" | "copied" | "opened" | "error">("idle");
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
  // Hand a fresh link to the visitor's own torrent app. Nothing downloads in the browser.
  async function launch() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus("pending");
    try {
      const magnet = await freshMagnet(pin, controller.signal);
      controller.signal.throwIfAborted();
      if (magnet) location.assign(magnet);
      setStatus(magnet ? "opened" : "revoked");
    } catch { setStatus("error"); }
    finally { pending.current = null; }
  }
  const said = <span role="status">
    {status === "copied" && (open ? "Link copied" : "Magnet copied")}
    {status === "opened" && "Nothing opened? Install a torrent app first, or copy the link into yours."}
    {status === "pending" && "Checking permission..."}
    {status === "error" && (open ? "That did not work. Try again." : "Could not copy. Check permission and try again.")}
  </span>;
  if (pin.seeders === undefined || status === "revoked") return <section className="retrieval">
    <p role="status">No BitTorrent magnet available.</p>
  </section>;
  if (open) return <section className="retrieval open">
    <button className="action" onClick={launch} disabled={status === "pending"}><Magnet size={16}/>{agree ? "Agree and " + agree : "Open in torrent app"}</button>
    <button className="secondary" onClick={copy} disabled={status === "pending"}><Copy size={16}/>{agree ? "Agree and copy link" : "Copy link"}</button>
    {said}
  </section>;
  return <section className="retrieval">
    {pin.shared ? <p>People share this model over BitTorrent. They can see your IP address.</p> :
    <p><span className="mono">{pin.seeders}</span> active {pin.seeders === 1 ? "seeder" : "seeders"} reported. Reachability is unconfirmed. Check the publisher terms. Using a public DHT reveals your network address to peers.</p>}
    <button className="secondary" onClick={copy} disabled={status === "pending"}><Magnet size={16}/>Copy magnet</button>
    {said}
  </section>;
}

function direct(pin:Model,path:string){
  if(!pin.eligible || path.split("/").some(p=>!p||p==="."||p===".."||p.includes("\\")))return;
  return "https://huggingface.co/"+pin.repo+"/resolve/"+pin.hf_commit_sha+"/"+path.split("/").map(encodeURIComponent).join("/")+"?download=true";
}

function QuantFiles({pin,command}:{pin:Model,command:string}){
  const [cursor,setCursor]=useState("");
  const [choice,setChoice]=useState("");
  const page=useRead("/api/manifest?snapshot_id="+pin.id+"&limit=100"+(cursor?"&cursor="+cursor:""),manifest,0)?.data;
  if(!page || page.snapshot_id!==pin.id || page.hf_repo_id!==pin.repo || page.hf_commit_sha!==pin.hf_commit_sha)return <p>See individual downloads in Files.</p>;
  const files=page.files.filter(f=>f.sha256 && /\.gguf$/i.test(f.path) && !/mmproj|imatrix|(^|\/)(mtp|dflash|draft|projector)[-_/]/i.test(f.path)).sort((a,b)=>a.path.localeCompare(b.path));
  const file=files.find(f=>f.path===choice)??files.find(f=>/q4_k_m/i.test(f.path)&&!/-\d+-of-\d+/i.test(f.path))??files[0];
  return <>
    {file && <>
      <select className="quant" aria-label="GGUF file" value={file.path} onChange={e=>setChoice(e.target.value)}>
        {files.map(f=><option key={f.file_id} value={f.path}>{f.path} ({bytes(f.size_bytes)})</option>)}
      </select>
      <a className="download" href={direct(pin,file.path)} rel="noreferrer">Download GGUF ({bytes(file.size_bytes)})</a>
      {/-\d+-of-\d+/i.test(file.path)&&<p>This is one shard. Download all parts of this quant.</p>}
      {/^[a-z0-9_./+-]+$/i.test(file.path)&&!file.path.startsWith("-")&&!pin.files_missing_sha256&&<CopyValue label="single file command" text={command+" --file "+file.path}/>}
    </>}
    {page.next_cursor&&<button onClick={()=>setCursor(page.next_cursor!)}>More files</button>}
    {cursor&&<button onClick={()=>setCursor("")}>First files</button>}
  </>;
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
    <ul className="manifest">{data.files.map(f => <li key={f.file_id}>
      <details>
        <summary><File size={15} aria-hidden="true"/><bdi>{f.path}</bdi> <span>({bytes(f.size_bytes)})</span><ChevronRight size={14}/></summary>
        {f.sha256 ? <CopyValue text={f.sha256} label="SHA-256"/> : <p>SHA-256 pending</p>}
      </details>
      {pin.eligible && f.sha256 && <a href={direct(pin,f.path)} rel="noreferrer">Download file</a>}
    </li>)}</ul>
    {(next || cursor) && <div className="paging"><span>Page {pages.length+1}</span>
      <button disabled={!cursor} onClick={() => { document.getElementById("files")?.focus(); setPages(p => p.slice(0,-1)); }}>Previous files</button>
      <button disabled={!next} onClick={() => { document.getElementById("files")?.focus(); if (next) setPages(p => [...p,next]); }}>Next files</button></div>}
  </>;
}

function Revision({ pin }: { pin: Model }) {
  return <details className="more">
    <summary>Revision details<ChevronRight size={16}/></summary>
    <h4>Hugging Face repository</h4>
    <CopyValue text={pin.repo} label="repository"/>
    <h4>Snapshot ID</h4>
    <CopyValue text={pin.id} label="snapshot ID"/>
  </details>;
}

function useBudget(pin: Model, spaceGB = 0) {
  const minimum = (BigInt(pin.total_bytes) + 999999999n) / 1000000000n;
  const [space, setSpace] = useState(String(BigInt(spaceGB) >= minimum ? spaceGB : minimum));
  const budget = BigInt(storageGB(space));
  return { space, setSpace, minimum, budget, valid: budget > 0n && budget >= minimum };
}

export function Details({ pin, spaceGB }: { pin: Model, spaceGB?: number }) {
  const origin = registryOrigin();
  const copies = pin.verified_backup_count;
  const needed = 3 - copies;
  const { space, setSpace, minimum, budget, valid } = useBudget(pin, spaceGB);
  const folder="./model-"+pin.id;
  const pull="weight-index pull "+pin.repo+" --registry "+origin+" --out "+folder;
  const verify="weight-index verify --registry "+origin+" --snapshot "+pin.id+" --root "+folder;
  const register="weight-index register --registry "+origin+" --bytes "+budget*1000000000n;
  return <>
    <div className="model-title">
      <Publisher repo={pin.repo}/>
      <div>
        <h2 tabIndex={-1} id="panel-title"><bdi>{pin.title}</bdi></h2>
        <p><bdi>{pin.publisher}</bdi> &middot; {bytes(pin.total_bytes)} &middot; {licenseName(pin)}</p>
      </div>
    </div>
    <div>
      <div className="preservation">
        <CoverageRing model={pin} size={28}/>
        <div>
          <strong>{copies} verified {copies === 1 ? "backup" : "backups"}</strong>
          <p><span className={pin.risk}>{risks[pin.risk]}</span> &middot; {needed > 0 ? needed + " more needed" : "Target reached"}</p>
        </div>
      </div>
      {!pin.bank_ready && <p role="status">{pin.files_missing_sha256 ?
        "Waiting for "+pin.files_missing_sha256+" trusted "+(pin.files_missing_sha256===1?"checksum.":"checksums.") :
        "Verification is paused until new challenges are available."}</p>}
      {pin.eligible && origin ? <>
        <h3>Download / Retrieve</h3>
        {pin.format==="gguf"&&<QuantFiles pin={pin} command={pull}/>}
        <p>Pull downloads the entire revision ({bytes(pin.total_bytes)}) from verified mirrors or Hugging Face and checks each SHA-256. The source sees your IP.</p>
        {!pin.files_missing_sha256 && <CopyValue label="pull command" text={pull}/>}
        <a className="download" href="#files">Download individual files</a>
        {pin.mirrors.length ? <><h4>Verified HTTPS mirrors</h4>
          {pin.mirrors.map(base=><CopyValue key={base} label="mirror URL" text={base}/>)}</> :
          <p>No verified HTTPS mirrors yet. Pull uses the pinned Hugging Face revision.</p>}
        <Retrieval pin={pin}/>
      </> : <strong className="private-copy">{pin.terms && pin.shared ? "This model has license terms. Use Download on its page." :
        "Verification only. Direct mirrors disabled by model license."}</strong>}
      {pin.eligible && <>
      <h3>Download from Hugging Face</h3>
      <p>Check the license and request access if needed. Use the Hugging Face CLI for publisher downloads.</p>
      <CopyValue label="download command" text={"hf download "+pin.repo+" --revision "+pin.hf_commit_sha+" --local-dir "+folder}/>
      </>}
      <h4>Pinned commit</h4>
      <CopyValue text={pin.hf_commit_sha} label="commit"/>
      <h3>Verify your copy</h3>
      {!pin.eligible && <p>Use your own authorized copy of this commit. Replace the path after <code>--root</code> with your local folder.</p>}
      {pin.files_missing_sha256 || !pin.bank_ready ? <p>This revision cannot count toward the board yet. Wait for verification before setting up a new copy.</p> :
        !origin ? <p>Use HTTPS for CLI instructions.</p> : <>
        <p>Keep the downloaded folder read-only. New contributors run all three commands once. Already registered? Run only the last line.</p>
        <label className="budget">Available space <input inputMode="numeric" value={space} maxLength={7}
          aria-invalid={!valid} onChange={e=>setSpace(e.target.value)}/> GB</label>
        {valid ?
          <CopyValue label="verification commands" text={["weight-index init",register,verify].join("\n")}/> :
          <p role="alert">Enter a whole number from {String(minimum)} to 9,007,199 GB.</p>}
        <p>After the checks pass, refresh the registry to see the count. Keep your private key safe and renew proofs within 30 days.</p>
      </>}
      <h3 id="files" tabIndex={-1}>Files <span>({pin.file_count})</span></h3>
      <p className="hint">Select a file to view or copy its SHA-256.</p>
      <Files pin={pin}/>
      <Revision pin={pin}/>
    </div>
  </>;
}

const addressNotice = "Other people, a public tracker and a public lookup network can see your IP address.";

function TorrentApp() {
  return <li>
    <strong>Get a torrent app</strong>
    <span>Skip this if you have one. A free one is qBittorrent, from qbittorrent.org.</span>
  </li>;
}

// The terms this model really contains: undefined while loading, null if we do not know the text.
function useTerms(pin: Model) {
  const [terms, setTerms] = useState<LicenseText | null>();
  useEffect(() => {
    if (!pin.terms) return;
    const controller = new AbortController();
    readManifest(pin, controller.signal).then(files => setTerms(reviewedLicense(pin.license_name, files) ?? null),
      () => { if (!controller.signal.aborted) setTerms(null); });
    return () => controller.abort();
  }, [pin]);
  return terms;
}

// Opens the model in the visitor's own app. With terms, the button is the agreement, so it never
// shows without them. Nobody signs in and we never learn or store who agreed.
function OpenStep({ pin, action, children }: { pin: Model, action: "download" | "share", children: ReactNode }) {
  const terms = useTerms(pin);
  return <li>
    <strong>{pin.terms ? "Agree and open the model in it" : "Open the model in it"}</strong>
    <span>{children}</span>
    <span className="notice">{addressNotice}</span>
    {!pin.terms ? <Retrieval pin={pin} open/> : terms === undefined ? <span role="status">Loading the license...</span> :
      !terms ? <span role="alert">Could not load the license. Close this and try again.</span> : <>
      <div className="terms">
        <strong>{terms.title}</strong>
        <p>Free to use, change and share.</p>
        {terms.limits.map(limit => <p key={limit}>{limit}</p>)}
        <a href={terms.copy} target="_blank" rel="noreferrer">Read the full license</a>
      </div>
      <Retrieval pin={pin} open agree={action}/>
    </>}
  </li>;
}

// Get the files from people who have them, or from Hugging Face while it still does.
export function GetModel({ pin, files }: { pin: Model, files: () => void }) {
  const origin = registryOrigin();
  return <>
    <h2 tabIndex={-1} id="panel-title">Download</h2>
    <p className="about">Get <bdi>{pin.title}</bdi> ({bytes(pin.total_bytes)}) from people who have it. Your torrent app checks every piece.</p>
    <ol className="steps commands">
      <TorrentApp/>
      <OpenStep pin={pin} action="download">The app also shares the model until you remove it there.</OpenStep>
    </ol>
    {/* The released tool only downloads models without extra terms. */}
    {pin.eligible && <details className="more other">
      <summary>Get it from Hugging Face instead<ChevronRight size={16}/></summary>
      {!origin ? <p>Open this page over HTTPS to get the commands.</p> : <ol className="steps commands">
        <li><Install origin={origin} title={<strong>Install the tool</strong>}/></li>
        <li>
          <strong>Download the model</strong>
          <span>Every file is checked. Nothing is shared.</span>
          <CopyValue label="download command" text={"weight-index pull " + pin.repo + " --registry " + origin}/>
        </li>
      </ol>}
      <button className="secondary" onClick={files}>Pick single files <ChevronRight size={15} aria-hidden="true"/></button>
    </details>}
  </>;
}

// Sharing happens only in the visitor's own torrent app, after they open the link.
export function ShareModel({ pin }: { pin: Model }) {
  return <>
    <h2 tabIndex={-1} id="panel-title">Share</h2>
    <p className="about">Let other people download <bdi>{pin.title}</bdi> from your computer. Nothing is shared until you open the link.</p>
    <ol className="steps commands">
      <TorrentApp/>
      <OpenStep pin={pin} action="share">Already have the files? Put them in a folder named <b>{pin.repo.replace("/", "__")}</b> and save to the folder above it.</OpenStep>
      <li>
        <strong>Leave the app running</strong>
        <span>You share while it runs. To stop, remove the model from the app.</span>
      </li>
    </ol>
  </>;
}

// The short path: install, set up once, then one use command. Everything else sits behind "All steps and files".
export function KeepCopy({ pin, more, spaceGB }: { pin: Model, more: () => void, spaceGB?: number }) {
  const origin = registryOrigin();
  const { space, setSpace, minimum, budget, valid } = useBudget(pin, spaceGB);
  return <>
    <h2 tabIndex={-1} id="panel-title">Keep a copy</h2>
    <p className="about">Follow these steps to put <bdi>{pin.title}</bdi> on your drive.</p>
    {!origin ? <p>Open this page over HTTPS to get the commands.</p> : <>
      <ol className="steps commands">
        <li><Install origin={origin} title={<strong>Install the tool</strong>}/></li>
        <li>
          <strong>Set up once</strong>
          <span>Creates your private key. Skip this if you have one.</span>
          <label className="budget">Space to offer <input inputMode="numeric" value={space} maxLength={7}
            aria-invalid={!valid} onChange={e => setSpace(e.target.value)}/> GB</label>
          {valid ? <CopyValue label="setup commands"
            text={"weight-index init\nweight-index register --registry " + origin + " --bytes " + budget * 1000000000n}/> :
            <p role="alert">{minimum > 9007199n ? "This model is larger than one node can offer." : "Enter a whole number from " + minimum + " to 9,007,199 GB."}</p>}
        </li>
        {pin.bank_ready && !pin.files_missing_sha256 && <li>
          <strong>Get the model</strong>
          <span>Gives you two last commands: download it, then check it.</span>
          <CopyValue label="keep command" text={"weight-index use " + pin.repo + " --registry " + origin}/>
        </li>}
      </ol>
      {(!pin.bank_ready || !!pin.files_missing_sha256) &&
        <p role="status">Your copy will not count yet. We are waiting for checksums or new checks.</p>}
    </>}
    <button className="secondary" onClick={more}>All steps and files <ChevronRight size={15} aria-hidden="true"/></button>
  </>;
}

function CopyHash({ path, hash }: { path: string, hash: string }) {
  const [result, setResult] = useState("");
  return <button className="icon" aria-label={"Copy SHA-256 of " + path} title={result || "Copy SHA-256"} onClick={async () => {
    try { await navigator.clipboard.writeText(hash); setResult("Copied"); }
    catch { setResult("Could not copy"); }
  }}>{result === "Copied" ? <Check size={15}/> : <Copy size={15}/>}</button>;
}

// Show all: every file of the pinned revision, sorted by name, 50 to a page.
export function AllFiles({ pin }: { pin: Model }) {
  const [files, setFiles] = useState<ManifestFile[] | "error">();
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFiles(undefined);
    readManifest(pin, controller.signal).then(list => setFiles(list.length ? list : "error"),
      () => { if (!controller.signal.aborted) setFiles("error"); });
    return () => controller.abort();
  }, [pin, version]);
  const start = page * 50;
  const shown = Array.isArray(files) ? files.slice(start, start + 50) : [];
  const move = (next: number) => { document.getElementById("panel-title")?.focus(); setPage(next); };
  return <>
    <div className="model-title">
      <Publisher repo={pin.repo}/>
      <div>
        <h2 tabIndex={-1} id="panel-title">Files</h2>
        <p><bdi>{pin.title}</bdi> &middot; {pin.file_count.toLocaleString("en-US")} files &middot; {bytes(pin.total_bytes)}</p>
      </div>
    </div>
    {!files ? <p role="status">Loading files...</p> : files === "error" ?
      <p role="alert">File list unavailable. <button className="secondary" onClick={() => setVersion(v => v + 1)}>Retry</button></p> : <>
      <ul className="file-list">{shown.map(f => {
        const link = f.sha256 ? direct(pin, f.path) : undefined;
        return <li key={f.file_id}>
          <bdi title={f.path}>{f.path}</bdi>
          <span>{bytes(f.size_bytes)}</span>
          {f.sha256 ? <CopyHash path={f.path} hash={f.sha256}/> : <em title="Checksum pending">Pending</em>}
          {link ? <a className="icon" href={link} rel="noreferrer" aria-label={"Download " + f.path} title="Download from Hugging Face"><Download size={15}/></a> : <i/>}
        </li>;
      })}</ul>
      {files.length > 50 && <div className="file-pages">
        <span>{(start + 1).toLocaleString("en-US")}&ndash;{(start + shown.length).toLocaleString("en-US")} of {files.length.toLocaleString("en-US")}</span>
        <button disabled={!page} onClick={() => move(page - 1)}>Previous</button>
        <button disabled={start + 50 >= files.length} onClick={() => move(page + 1)}>Next</button>
      </div>}
    </>}
  </>;
}
