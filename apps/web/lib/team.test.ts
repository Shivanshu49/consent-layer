import { expect, it } from "vitest";
import { axisTop } from "./team";

it("puts the top of the axis at a round number above the highest day", () => {
  for (const [max, top] of [
    [0, 4],
    [1, 4],
    [4, 4],
    [5, 10],
    [11, 20],
    [21, 40],
    [41, 100],
    [150, 200],
    [999, 1000],
    [1001, 2000],
  ] as const)
    // prettier-ignore
    expect(axisTop(max), String(max)).toBe(top);
});
