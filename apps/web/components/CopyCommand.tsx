"use client";

import { useState } from "react";
import { Button, type Variant } from "./Button";

/** Copies the command or ID shown next to this button. */
export function CopyCommand({
  command,
  label = "Copy command",
  variant = "secondary",
  block = false,
}: {
  command: string;
  label?: string;
  variant?: Variant;
  block?: boolean;
}) {
  const [copied, setCopied] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied("Copied");
    } catch {
      setCopied("Couldn't copy. Select the text above.");
    }
  }

  return (
    <Button variant={variant} block={block} onClick={() => void copy()}>
      {copied || label}
    </Button>
  );
}
