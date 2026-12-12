import "@fontsource-variable/inter/index.css";
import "./globals.css";
import type { ReactNode } from "react";

export const metadata = { title: "weight-index", description: "Open-weight model preservation registry" };

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body className="min-h-screen bg-[#f9f9f9] text-zinc-950 antialiased">{children}</body></html>;
}
