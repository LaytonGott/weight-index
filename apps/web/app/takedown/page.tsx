"use client";

import {ArrowLeft} from "lucide-react";
import {TopBar} from "../top-bar";

// The only way out to another site from this page. The source policy pins this exact address.
const form = "https://github.com/LaytonGott/weight-index/issues/new?template=takedown.yml";

export default function Takedown(){
  return <><TopBar/><main className="discovery submit takedown">
    <a href="/" className="back"><ArrowLeft size={15} aria-hidden="true"/>All models</a>
    <h1>Request a removal</h1>
    <p className="intro">Do you own a model that should not be shared here? Tell us and we will review it.</p>
    <ol className="steps">
      <li><strong>Send us the model</strong><span>Include its link on this site, what you own, and why it should come down.</span></li>
      <li><strong>We check it</strong><span>We may ask you for proof. We reply on your request.</span></li>
      <li><strong>We take it down</strong><span>If you are right, we turn off Download and Share for it.</span></li>
    </ol>
    <a className="action" href={form} target="_blank" rel="noreferrer">Start a request</a>
    <small>This opens a form on GitHub, where you need a free account. Requests are public, so leave out private details.</small>
    <small>We do not host model files. We can remove our link, but not copies on other people&apos;s computers.</small>
  </main></>;
}
