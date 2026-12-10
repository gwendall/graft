import type { Metadata } from "next";
import { assetPath } from "@/lib/paths";
import "./globals.css";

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

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased selection:bg-[#34d399]/30 selection:text-white">
        {children}
      </body>
    </html>
  );
}
