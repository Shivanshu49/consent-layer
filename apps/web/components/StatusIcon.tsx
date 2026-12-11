const SHAPES = {
  // Done: a check.
  done: <path d="m4 10.5 4 4 8-9" />,
  // Failed: a cross in a circle.
  failed: (
    <>
      <circle cx="10" cy="10" r="7.5" />
      <path d="m7 7 6 6m0-6-6 6" />
    </>
  ),
  // Denied, cancelled, expired: stopped before it ran (a circle, struck through).
  stopped: (
    <>
      <circle cx="10" cy="10" r="7.5" />
      <path d="m4.7 15.3 10.6-10.6" />
    </>
  ),
  // Waiting for approval or scheduled: a clock.
  waiting: (
    <>
      <circle cx="10" cy="10" r="7.5" />
      <path d="M10 6v4.5l3 2" />
    </>
  ),
  // Running: a play triangle.
  running: <path d="M6.5 4.5v11l9-5.5z" />,
  // A status this page does not know: a dot.
  other: <circle cx="10" cy="10" r="2.5" />,
} as const;

// A Map: the status is API text, and a plain object would answer "constructor" too.
const GROUP = new Map<string, keyof typeof SHAPES>([
  ["done", "done"],
  ["failed", "failed"],
  ["denied", "stopped"],
  ["cancelled", "stopped"],
  ["expired", "stopped"],
  ["proposed", "waiting"],
  ["pending_approval", "waiting"],
  ["approved", "waiting"],
  ["staged", "waiting"],
  ["executing", "running"],
]);

/** An action's status as a shape (never colour alone); its words always sit next to it. */
export function StatusIcon({
  status,
  className,
}: {
  status: string;
  className?: string;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 20 20"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {SHAPES[GROUP.get(status) ?? "other"]}
    </svg>
  );
}
