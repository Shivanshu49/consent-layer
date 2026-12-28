const MAX_INPUT = 5_000_000;

/** One JSON value from stdin. Throws if it is too long, no UTF-8 or no JSON. */
export async function readJson(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const data = Buffer.from(chunk as Uint8Array);
    size += data.length;
    if (size > MAX_INPUT) throw new Error("Too long");
    chunks.push(data);
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  ) as unknown;
}
