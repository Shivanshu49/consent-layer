import type { Metadata } from "next";
import { SignedOut } from "../../components/SignedOut";
import { SignInForm } from "./SignInForm";

export const metadata: Metadata = { title: "Sign in" };

export default function SignInPage() {
  return (
    <SignedOut>
      <SignInForm />
    </SignedOut>
  );
}
