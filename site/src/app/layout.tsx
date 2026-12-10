import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { assetPath } from "@/lib/paths";
import "./globals.css";

const geistSans = Geist({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Graft | Share source folders across Git repos without monorepos or submodules",
  description:
    "Network-first source-synced vendoring across GitHub, GitLab, Bitbucket, Codeberg, Gitea, Forgejo, Azure DevOps, or any Git remote. Real Git 3-way merge, worktree-isolated PR pushes, intentional forks, and AI-agent provenance. Zero dependencies.",
  openGraph: {
    title: "Graft | Share source folders across Git repos",
    description:
      "Share real source code across Git repos over HTTPS/SSH with zero local clone required. Real Git 3-way merge, bidirectional PR pushes, intentional forks, and <50ms optional local watch.",
    siteName: "Graft",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Graft | Share source folders across Git repos",
    description:
      "Network-first source-synced vendoring across any Git forge. Real Git 3-way merge, worktree-isolated PR pushes, intentional forks, zero runtime dependencies.",
  },
  icons: {
    icon: assetPath("/favicon.svg"),
  },
};

const THEME_INIT_SCRIPT = `(function(){try{var s=localStorage.getItem("graft-theme");var d=s==="dark"||(s!=="light"&&window.matchMedia("(prefers-color-scheme: dark)").matches);if(d){document.documentElement.classList.add("dark");}else{document.documentElement.classList.remove("dark");}}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning className={`${geistSans.variable} ${geistMono.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen antialiased selection:bg-[#059669]/20">
        {children}
      </body>
    </html>
  );
}
