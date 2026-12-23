import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { commandPrefix } from "../lib/command";
import "./tokens.css";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Consent Layer", template: "%s – Consent Layer" },
  applicationName: "Consent Layer",
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f4f6f5" },
    { media: "(prefers-color-scheme: dark)", color: "#14171c" },
  ],
  colorScheme: "light dark",
};

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  // Every page renders per request, so Next can put this request's CSP nonce on its scripts.
  await connection();
  return (
    <html lang="en" data-command-prefix={commandPrefix()}>
      <body>{children}</body>
    </html>
  );
}
