import type { Metadata } from "next";
import Link from "next/link";
import { SignedOut } from "../components/SignedOut";
import auth from "./auth.module.css";

export const metadata: Metadata = { title: "Page not found" };

/** Any unknown path. Our own page: Next's built-in one carries inline styles the CSP refuses. */
export default function NotFound() {
  return (
    <SignedOut>
      <div className={auth.stack}>
        <h1>Page not found</h1>
        <p className={auth.lead}>
          There is nothing at this address. Check the link, or start from the
          inbox.
        </p>
        <Link href="/">Go to the inbox</Link>
      </div>
    </SignedOut>
  );
}
