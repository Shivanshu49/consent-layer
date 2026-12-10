import type { Metadata } from "next";
import styles from "./page.module.css";

export const metadata: Metadata = { title: "Approvals" };

export default function Home() {
  return (
    <>
      <h1>Approvals</h1>
      <p className={styles.lead}>
        To see and approve waiting actions, run{" "}
        <code>pnpm consent:approve</code> in your terminal.
      </p>
    </>
  );
}
