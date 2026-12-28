/** A fake `consent-layer guard`: writes down each event, and gives the next answer of a list. */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const folder = process.argv[2]!;
const event = JSON.parse(readFileSync(0, "utf8")) as { event: string };
appendFileSync(join(folder, "events"), JSON.stringify(event) + "\n");
if (event.event === "call") {
  const file = join(folder, "answers");
  const [first, ...rest] = JSON.parse(readFileSync(file, "utf8")) as unknown[];
  // The last answer stays.
  writeFileSync(file, JSON.stringify(rest.length ? rest : [first]));
  console.log(typeof first === "string" ? first : JSON.stringify(first));
} else if (existsSync(join(folder, "deaf"))) process.exitCode = 1;
else console.log('{"ok":true}');
