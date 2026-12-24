import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import type { ReactNode } from "react";

export const metadata = {
  title: "Modelkeep",
  description: "Keep open models from disappearing. Keep a copy on your computer, so there is a backup.",
};

// Next fetches Google Fonts at build time. The browser only contacts the registry.
const sans = Inter({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--sans" });
const mono = JetBrains_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--mono" });

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en" className={sans.variable + " " + mono.variable}><body>{children}</body></html>;
}
