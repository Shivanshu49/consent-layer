import type { Metadata } from "next";
import { SignedOut } from "../../components/SignedOut";
import { EnrollForm } from "./EnrollForm";

export const metadata: Metadata = { title: "Add a passkey" };

export default function EnrollPage() {
  return (
    <SignedOut>
      <EnrollForm />
    </SignedOut>
  );
}
