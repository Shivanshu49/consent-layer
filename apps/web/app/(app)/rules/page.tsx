import type { Metadata } from "next";
import { Rules } from "./Rules";

export const metadata: Metadata = { title: "Rules" };

export default function RulesPage() {
  return <Rules />;
}
