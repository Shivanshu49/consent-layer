import type { Metadata } from "next";
import { Approval } from "./Approval";

export const metadata: Metadata = { title: "Review action" };

export default async function ReviewAction({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <Approval id={id} />;
}
