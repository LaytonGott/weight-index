import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check, ChevronRight, Copy, File, Magnet, X } from "lucide-react";
import { CoverageRing, licenseName, risks } from "./model-ui";
import { Publisher } from "./marks";
import { bytes, freshMagnet, manifest, useRead, type Model } from "./registry";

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

function CopyValue({ text, label = "command" }: { text: string, label?: string }) {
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

// Never put paths, names or other free-form catalog fields in shell commands.
function registryOrigin() {
  const origin = location.origin;
  return /^(https:\/\/[a-z0-9.-]+|http:\/\/(127\.0\.0\.1|localhost))(:[0-9]+)?$/.test(origin)
    ? origin : null;
}

function Setup({ pin }: { pin?: Model }) {
  const origin = registryOrigin();
  const minimum = pin ? (BigInt(pin.total_bytes) + 999999999n) / 1000000000n : 1n;
  const [input, setInput] = useState(pin ? String(minimum) : "50");
  const budget = /^[1-9][0-9]{0,6}$/.test(input) ? BigInt(input) * 1000000000n : 0n;
  const valid = budget > 0n && budget <= BigInt(Number.MAX_SAFE_INTEGER) && (!pin || budget >= BigInt(pin.total_bytes));
  return <>
    <p>Keep a model on your own disk. The CLI sends signed proofs without uploading your files. Seeding is optional.</p>
    <h3>1. Set up the command line</h3>
    <p>Install Rust. Download and unpack LaytonGott/weight-index from GitHub, or clone it with the GitHub CLI. Run the remaining commands in the weight-index folder.</p>
    <CopyValue text={"gh repo clone LaytonGott/weight-index\ncd weight-index"} label="setup commands"/>
    <h3>2. Create a private key once</h3>
    <p>Skip this if you have a key. Keep a private backup. Lost keys cannot be recovered.</p>
    <CopyValue text="cargo run --locked -- init" label="key command"/>
    {origin ? <>
      <h3>3. Register your storage budget</h3>
      <p>Choose how much space to offer. Registration leaves your disk unchanged. Confirm the registry address before signing.</p>
      <label className="budget">Available space <input inputMode="numeric" value={input} maxLength={7}
        aria-invalid={!valid} onChange={event => setInput(event.target.value)}/> GB</label>
      {valid ? <CopyValue key={String(budget)} label="registration command"
        text={"cargo run --locked -- register --registry " + origin + " --bytes " + budget}/> :
        <p role="alert">{minimum > 9007199n ? "This revision exceeds the per-node storage limit." : "Enter a whole number from " + minimum + " to 9,007,199 GB."}</p>}
      {!pin && <>
        <h3>4. Find a model that fits</h3>
        <CopyValue text={"cargo run --locked -- recommend --registry " + origin} label="recommendation command"/>
        <p>Check the publisher terms and obtain the exact revision independently. Open that model in the registry and choose Verify a copy.</p>
        <details className="more">
          <summary>Optional public profile<ChevronRight size={16}/></summary>
          <p>Your profile starts private. Publishing links future verified backups, model names and UTC dates to a random ID. Hiding it removes the feed entries. Others may have saved them.</p>
          <h4>Publish profile</h4>
          <CopyValue text={"cargo run --locked -- profile publish --registry " + origin} label="publish command"/>
          <h4>Hide profile</h4>
          <CopyValue text={"cargo run --locked -- profile hide --registry " + origin} label="hide command"/>
        </details>
      </>}
    </> : <p>Open the registry over HTTPS to register.</p>}
  </>;
}

export function Guide({ join }: { join: boolean }) {
  const [setup, setSetup] = useState(join);
  const title = useRef<HTMLHeadingElement>(null);
  function switchGuide(next: boolean) {
    setSetup(next);
    title.current?.focus({preventScroll:true});
    title.current?.closest(".panel-body")?.scrollTo(0,0);
  }
  return <>
    {!join && setup && <button className="help" onClick={() => switchGuide(false)}><ArrowLeft size={15}/>How it works</button>}
    <h2 id="panel-title" tabIndex={-1} ref={title}>{setup ? "Contribute storage" : "How it works"}</h2>
    {setup ? <Setup/> : <>
      <p>Volunteers keep model files on their own disks. The registry tracks each revision and checks who still has a copy.</p>
      <h3>Which models need help?</h3>
      <dl className="legend">
        <dt className="critical">Critical</dt><dd>No verified backups</dd>
        <dt className="at_risk">At risk</dt><dd>One or two verified backups</dd>
        <dt className="healthy">Healthy</dt><dd>Three or more verified backups</dd>
      </dl>
      <h3>What counts as a backup?</h3>
      <p>The command line tool checks every file against its SHA-256. A key counts once it passes a random spot check on every nonempty file within 30 days.</p>
      <p>The headline counts models with at least one verified copy. Verified storage counts the revision size once per verified key. Keys may share a disk, and samples cannot prove every byte is intact.</p>
      <h3>Can I get files here?</h3>
      <p>The registry hosts no model files. For eligible revisions, verified contributors can report seeding through an external client. Each report lasts one hour and does not guarantee availability.</p>
      <button className="action" onClick={() => switchGuide(true)}>Contribute storage<ArrowRight size={16}/></button>
    </>}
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
  return <section className="retrieval">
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
    <ul className="manifest">{data.files.map(f => <li key={f.file_id}>
      <details>
        <summary><File size={15} aria-hidden="true"/><bdi>{f.path}</bdi> <span>({bytes(f.size_bytes)})</span><ChevronRight size={14}/></summary>
        {f.sha256 ? <CopyValue text={f.sha256} label="SHA-256"/> : <p>SHA-256 pending</p>}
      </details>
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
    <h4>Hugging Face commit</h4>
    <CopyValue text={pin.hf_commit_sha} label="commit"/>
    <h4>Snapshot ID</h4>
    <CopyValue text={pin.id} label="snapshot ID"/>
  </details>;
}

export function Details({ pin, find }: { pin: Model, find: () => void }) {
  const [view, setView] = useState<"overview" | "verify" | "setup">("overview");
  const heading = useRef<HTMLHeadingElement>(null);
  const origin = registryOrigin();
  const copies = pin.verified_backup_count;
  const needed = 3 - copies;
  function navigate(to: typeof view) {
    setView(to);
    heading.current?.focus({ preventScroll: true });
    heading.current?.closest(".panel-body")?.scrollTo(0,0);
  }
  return <>
    {view !== "overview" && <button className="help" onClick={() => navigate(view === "setup" ? "verify" : "overview")}>
      <ArrowLeft size={16}/>{view === "setup" ? "Back to verification" : "Back to model"}
    </button>}
    <div className="model-title">
      <Publisher repo={pin.repo}/>
      <div>
        <h2 ref={heading} tabIndex={-1} id="panel-title"><bdi>{pin.title}</bdi></h2>
        <p><bdi>{pin.publisher}</bdi> &middot; {bytes(pin.total_bytes)} &middot; {licenseName(pin.license_name)}</p>
      </div>
    </div>
    <div hidden={view !== "overview"}>
      <div className="preservation">
        <CoverageRing model={pin} size={28}/>
        <div>
          <strong>{copies} verified {copies === 1 ? "backup" : "backups"}</strong>
          <p><span className={pin.risk}>{risks[pin.risk]}</span> &middot; {needed > 0 ? needed + " more needed" : "Target reached"}</p>
        </div>
        {!pin.files_missing_sha256 && origin && <button className="action" onClick={() => navigate("verify")}>Verify a copy<ArrowRight size={16}/></button>}
      </div>
      {pin.files_missing_sha256 > 0 ? <>
        <p>Waiting for {pin.files_missing_sha256} trusted {pin.files_missing_sha256 === 1 ? "checksum" : "checksums"}.</p>
        <p>We can’t verify your copy until we have a checksum for every file. There’s nothing to fix on your end.</p>
        <button className="help" onClick={find}>Find another model to back up<ArrowRight size={15}/></button>
      </> : !origin && <p>Use HTTPS for CLI instructions.</p>}
      <h3 id="files" tabIndex={-1}>Files <span>({pin.file_count})</span></h3>
      <p className="hint">Select a file to view or copy its SHA-256.</p>
      <Files pin={pin}/>
      <Revision pin={pin}/>
      <Retrieval pin={pin}/>
    </div>
    {view === "verify" && origin && <>
      <h3>Verify a local copy</h3>
      <p>Find this repository on Hugging Face and check the publisher’s terms. Save {pin.file_count === 1 ? "the file" : "all " + pin.file_count + " files"} from the commit below in a dedicated, read-only folder.</p>
      <CopyValue text={pin.repo} label="repository"/>
      <h4>Match this Hugging Face commit</h4>
      <CopyValue text={pin.hf_commit_sha} label="commit"/>
      <button className="help" onClick={() => navigate("setup")}>First time? Set up a node<ArrowRight size={15}/></button>
      <h4>Run from the weight-index repository</h4>
      <p>Use your registered key. Replace <code>./model</code> with your folder path. Keep the key outside that folder.</p>
      <CopyValue text={"cargo run --locked -- verify --registry " + origin + " --snapshot " + pin.id + " --root ./model"}/>
      <p>After all checks pass, close this view and refresh the registry to see the updated count.</p>
    </>}
    {view === "setup" && <>
      <Setup pin={pin}/>
      <button className="action" onClick={() => navigate("verify")}>Continue to verification<ArrowRight size={16}/></button>
    </>}
  </>;
}
