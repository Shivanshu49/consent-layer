import { expect, it } from "vitest";
import { createCircuits } from "./circuits.js";

it("pauses a tool that does not answer, then lets one call try it, each time later", () => {
  let now = 0;
  const c = createCircuits(
    { failures: 3, firstMs: 100, maxMs: 350 },
    () => now,
  );
  expect([c.failed("a"), c.failed("a")]).toEqual([0, 0]);
  expect(c.wait("a")).toBe(0);
  // An answer starts the count again.
  c.answered("a");
  expect([c.failed("a"), c.failed("a"), c.failed("a")]).toEqual([0, 0, 100]);
  expect(c.wait("a")).toBe(100);
  expect(c.wait("b")).toBe(0);

  now = 100;
  expect(c.wait("a")).toBe(0);
  expect(c.wait("a")).toBe(100);
  expect(c.failed("a")).toBe(200);
  now = 300;
  expect(c.wait("a")).toBe(0);
  expect(c.failed("a")).toBe(350);
  now = 650;
  expect(c.wait("a")).toBe(0);
  c.answered("a");
  expect(c.wait("a")).toBe(0);
});
