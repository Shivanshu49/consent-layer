import type { Metadata } from "next";
import { SignedOut } from "../../components/SignedOut";
import { PairForm } from "./PairForm";

export const metadata: Metadata = { title: "Pair this phone" };

export default function PairPage() {
  return (
    <SignedOut>
      <PairForm />
    </SignedOut>
  );
}
