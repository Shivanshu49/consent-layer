import type { Metadata } from "next";
import { isActionId } from "../../../lib/actions";
import { Rules } from "./Rules";

export const metadata: Metadata = { title: "Rules" };

/** `?trust=<id>` opens one kind of call: the approval page links to it. */
export default async function RulesPage({
  searchParams,
}: {
  searchParams: Promise<{ trust?: string | string[] }>;
}) {
  const { trust } = await searchParams;
  return (
    <Rules
      trust={typeof trust === "string" && isActionId(trust) ? trust : undefined}
    />
  );
}
