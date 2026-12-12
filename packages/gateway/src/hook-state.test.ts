import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HookState } from "./hook-state.js";
import { DEFAULT_BUFFER_LIMITS } from "./offline-buffer.js";

describe("hook state across short-lived processes", () => {
  it("shares an id, expires holds, and cannot reserve the same invocation twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-test-"));
    const a = new HookState(dir);
    const b = new HookState(dir);
    try {
      expect(b.gatewayId).toEqual(a.gatewayId);
      const id = ulid();
      expect(a.insert("run", id)).toBe(true);
      expect(b.insert("run", ulid())).toBe(false);
      expect(b.get("run", z.string())).toBe(id);
      expect(() => b.get("run", z.number())).toThrow();
      a.set("hold", "old", Date.now() - 1);
      expect(b.get("hold", z.string())).toBeUndefined();
      expect(statSync(join(dir, "claude-code")).mode & 0o077).toBe(0);
    } finally {
      a.close();
      b.close();
    }
  });

  it("keeps only the redacted result until delivery and enforces the offline cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-test-"));
    const a = new HookState(dir);
    try {
      const id = ulid();
      const entry = {
        kind: "result" as const,
        id,
        report: { gateway_id: a.gatewayId, status: "failed" as const },
      };
      a.queue(id, entry);
      expect(a.pending()).toEqual([entry]);
      a.sent(id);
      expect(a.pending()).toEqual([]);
      expect(() =>
        a.queue(id, {
          ...entry,
          report: { ...entry.report, error: "x".repeat(301) },
        }),
      ).toThrow();
      expect(
        readFileSync(join(dir, "claude-code", "state.sqlite")).includes(
          "x".repeat(301),
        ),
      ).toBe(false);
      const now = new Date().toISOString();
      expect(() =>
        a.queue(id, {
          kind: "action",
          action: {
            id,
            agent: "claude-code",
            server: "claude",
            tool: "Read",
            action: "claude.read",
            risk: 0,
            provenance: "agent",
            created_at: now,
            finished_at: now,
            decision: "ALLOW",
            status: "failed",
            rule_id: "risk_tier",
            reason: "Read",
            params_preview: { path: "x".repeat(DEFAULT_BUFFER_LIMITS.bytes) },
          },
        }),
      ).toThrow("Offline log full");
      expect(a.pending()).toEqual([]);
    } finally {
      a.close();
    }
  });
});
