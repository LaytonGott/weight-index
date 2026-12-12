import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "./globals.css";
import type { ReactNode } from "react";

export const metadata = { title: "weight-index", description: "Open-weight model preservation registry" };

// Next fetches Google Fonts at build time. The browser only contacts the registry.
const sans = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--sans" });
const mono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--mono" });

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en" className={sans.variable + " " + mono.variable}><body>{children}</body></html>;
}
