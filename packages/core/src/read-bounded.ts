import {
  type Stats,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import { open } from "node:fs/promises";

/** Enough for any package.json, config, manifest or secret file. */
const MAX_FILE_BYTES = 1024 * 1024;
// Not blocking: opening a named pipe would otherwise wait for a writer, past any time limit.
const FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** Room for one byte more than the file says it holds, to see whether there is more. */
function roomFor(stat: Stats, limit: number): Buffer {
  if (!stat.isFile()) throw new Error("not a regular file");
  if (stat.size > limit) throw new Error(`larger than ${limit} bytes`);
  return Buffer.alloc(stat.size + 1);
}

function textIn(bytes: Buffer, read: number): string {
  if (read === bytes.length) throw new Error("holds more than its size says");
  return bytes.toString("utf8", 0, read);
}

/**
 * The text of a regular file of at most `limit` bytes. Throws for anything else, and for a file
 * that holds more than it says: files in /proc say 0 bytes, and some never end. Opened once, so
 * what is checked is what is read.
 */
export function readBounded(path: string, limit = MAX_FILE_BYTES): string {
  const fd = openSync(path, FLAGS);
  try {
    const bytes = roomFor(fstatSync(fd), limit);
    let read = 0;
    for (let n = 1; n > 0 && read < bytes.length; read += n)
      n = readSync(fd, bytes, read, bytes.length - read, null);
    return textIn(bytes, read);
  } finally {
    closeSync(fd);
  }
}

/** The same without holding up the event loop, for the gateway's config and manifests. */
export async function readBoundedAsync(
  path: string,
  limit = MAX_FILE_BYTES,
): Promise<string> {
  const file = await open(path, FLAGS);
  try {
    const bytes = roomFor(await file.stat(), limit);
    let read = 0;
    for (let n = 1; n > 0 && read < bytes.length; read += n)
      n = (await file.read(bytes, read, bytes.length - read, null)).bytesRead;
    return textIn(bytes, read);
  } finally {
    await file.close();
  }
}
