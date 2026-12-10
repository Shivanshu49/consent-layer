"use client";

import { useEffect, useRef, useState } from "react";
import { countdown, crossing } from "../lib/actions";

interface Props {
  /** When it ends (ISO time from the API). */
  to: string;
  /** Before the end: "Expires in" or "Runs in". */
  running: string;
  /** After it: "Expired" or "Due now". */
  ended: string;
  /** What is said at zero, e.g. "mail.send expired." */
  spokenEnd: string;
  /** The action's name, for the announcements. */
  label: string;
  /** The page's polite live region. */
  announce: (text: string) => void;
  /** Once, when it is (or already was) over. */
  onEnd?: () => void;
}

/**
 * Time left, ticking every second for the eye only (aria-hidden). Screen readers get the end time
 * once, and an announcement when it passes 5 minutes, 1 minute and zero while the page is open.
 */
export function Countdown({
  to,
  running,
  ended,
  spokenEnd,
  label,
  announce,
  onEnd,
}: Props) {
  const end = Date.parse(to);
  const [now, setNow] = useState(() => Date.now());
  const last = useRef(now);
  const over = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const mark = crossing(end - last.current, end - now);
    last.current = now;
    if (mark === "end") announce(spokenEnd);
    else if (mark) announce(`${label} ${running.toLowerCase()} ${mark}.`);
    if (end - now <= 0 && !over.current) {
      over.current = true;
      onEnd?.();
    }
  }, [now, end, label, running, spokenEnd, announce, onEnd]);

  const left = end - now;
  const at = new Date(end).toLocaleTimeString();
  return (
    <span>
      <span aria-hidden="true">
        {left > 0 ? `${running} ${countdown(left)}` : ended}
      </span>
      <span className="sr-only">
        {left > 0 ? `${running.replace(/ in$/, " at")} ${at}` : ended}
      </span>
    </span>
  );
}
