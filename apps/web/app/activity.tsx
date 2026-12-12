import { useEffect, useRef, useState } from "react";
import { ArrowLeft, RefreshCw, ShieldCheck } from "lucide-react";
import { z } from "zod";
import { useRead } from "./registry";

const activity = z.strictObject({
  events: z.array(z.strictObject({
    profile_id: z.uuidv4(),
    hf_repo_id: z.string().regex(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/),
    verified_day: z.iso.date(),
  })).max(20),
});

function Events({ profile, select }: { profile?: string, select: (id: string) => void }) {
  const [version, setVersion] = useState(0);
  const result = useRead("/api/activity" + (profile ? "?profile_id=" + profile : ""), activity, version, true);
  const events = result?.data?.events;
  useEffect(() => {
    const timer = setInterval(() => setVersion(n => n+1), 30000);
    return () => clearInterval(timer);
  }, []);
  return <>
    <button className="help" aria-disabled={!result || result.refreshing} onClick={() => result && !result.refreshing && setVersion(n => n+1)}>
      <RefreshCw size={14}/>Refresh activity
    </button>
    {!result ? <p role="status">Checking public proofs...</p> :
      !events || (profile && events.some(e => e.profile_id !== profile)) ?
        <p role="alert">Could not load activity. Try refreshing.</p> :
      !events.length ? <p role="status">No public proofs to show.</p> :
      <>{profile && <code>{profile}</code>}<ul aria-live="polite" aria-relevant="additions removals">{events.map(e => <li key={e.profile_id + "/" + e.hf_repo_id} className="event">
        <div><ShieldCheck size={17}/><strong>{e.hf_repo_id}</strong></div>
        <div>{!profile && <button onClick={() => select(e.profile_id)}>
          Contributor <span className="mono">{e.profile_id.slice(0,13)}</span>
        </button>}<time dateTime={e.verified_day}>{e.verified_day}</time></div>
      </li>)}</ul></>}
  </>;
}

export function Activity() {
  const [profile, setProfile] = useState<string>();
  const [visible, setVisible] = useState(!document.hidden);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  function select(id?:string) {
    setProfile(id);
    title.current?.focus();
  }
  return <>
    <h2 id="panel-title" ref={title} tabIndex={-1}>{profile ? "Contributor profile" : "Recent activity"}</h2>
    {profile && <button className="help" onClick={() => select()}><ArrowLeft size={16}/>All activity</button>}
    <p>Up to <span className="mono">20</span> current backups from contributors who opted in. Dates are in UTC. Updates every <span className="mono">30</span> seconds while open.</p>
    {visible && <Events key={profile ?? "feed"} profile={profile} select={select}/>}
  </>;
}
