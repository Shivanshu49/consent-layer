import { Logger } from "@nestjs/common";
import { afterEach, expect, it, vi } from "vitest";
import { JsonLog } from "./log.js";

afterEach(() => vi.restoreAllMocks());

it("writes each message as one JSON line, in the gateway's format", () => {
  const written: string[] = [];
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, "write").mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
  Logger.overrideLogger(new JsonLog());
  const logger = new Logger("Request");
  logger.log({ event: "request", path: "/health\n{}", status: 200 });
  logger.warn("Two\nlines \u001b[2J");
  logger.error(new Error("broken"));
  Logger.overrideLogger(false);
  vi.restoreAllMocks();

  expect(written.every((it) => it.indexOf("\n") === it.length - 1)).toBe(true);
  const lines = written.map((it) => JSON.parse(it) as Record<string, unknown>);
  const ts = expect.stringMatching(/^\d{4}-.*Z$/) as string;
  expect(lines).toMatchObject([
    { ts, level: "info", event: "request", source: "Request", status: 200 },
    { ts, level: "warn", event: "api", message: "Two\nlines \u001b[2J" },
    { ts, level: "error", event: "api" },
  ]);
  expect(JSON.stringify(lines[2])).toContain("broken");
});
