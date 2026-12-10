import type { ReactNode } from "react";
import styles from "./SignedOut.module.css";

/** The app's mark: the same drawing as app/icon.svg. */
export function Mark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="14" fill="var(--accent)" />
      <path
        d="M43.3 22.7a15 15 0 1 0 0 18.6"
        fill="none"
        stroke="var(--on-accent)"
        strokeWidth="7"
        strokeLinecap="round"
      />
      <circle cx="44.5" cy="32" r="4.5" fill="var(--on-accent)" />
    </svg>
  );
}

/** Sign-in and enrolment: one narrow column, the name at the top, nothing else around it. */
export function SignedOut({ children }: { children: ReactNode }) {
  return (
    <main className={styles.page}>
      <div className={styles.column}>
        <p className={styles.brand}>
          <Mark className={styles.mark} />
          Consent Layer
        </p>
        {children}
      </div>
    </main>
  );
}
