import { describe, expect, it } from "vitest";
import { Api, retryAfterMs } from "../src/api.js";
import { ApiError } from "../src/errors.js";

// 429 from the edge rate limit (or the server): wait for Retry-After and send the request again.

function api(responses: Array<Response | (() => Response)>, maxRetries = 4) {
  const waits: number[] = [];
  let calls = 0;
  const a = new Api(
    "https://pf.test",
    "pf_test",
    async () => {
      const r = responses[Math.min(calls++, responses.length - 1)];
      return typeof r === "function" ? r() : r;
    },
    { maxRetries, sleep: async (ms) => void waits.push(ms), onRetry: () => {} },
  );
  return { api: a, waits, calls: () => calls };
}

describe("429 retry", () => {
  it("waits for Retry-After (plus < 2 s jitter) and retries until it succeeds", async () => {
    const t = api([new Response("<html>blocked</html>", { status: 429, headers: { "retry-after": "3" } }), Response.json({ ok: true })]);
    expect(await t.api.get("/posts/pst_1")).toEqual({ ok: true });
    expect(t.calls()).toBe(2);
    expect(t.waits[0]).toBeGreaterThanOrEqual(3000);
    expect(t.waits[0]).toBeLessThan(5000);
  });

  it("waits 10 s (the edge limit's window) when there is no Retry-After", async () => {
    const t = api([new Response("", { status: 429 }), Response.json([])]);
    await t.api.get("/accounts");
    expect(t.waits[0]).toBeGreaterThanOrEqual(10_000);
  });

  it("gives up after maxRetries with a hint to the bulk read", async () => {
    const t = api([() => new Response("", { status: 429 })], 2);
    const err = await t.api.get("/posts/pst_1").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(429);
    expect(err.message).toContain("analytics top");
    expect(t.calls()).toBe(3);
  });

  it("does not retry other errors", async () => {
    const t = api([Response.json({ error: "Not found" }, { status: 404 })]);
    await expect(t.api.get("/posts/x")).rejects.toThrow("Not found");
    expect(t.calls()).toBe(1);
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    expect(retryAfterMs("10")).toBe(10_000);
    expect(retryAfterMs(new Date(5_000).toUTCString(), 0)).toBe(5_000);
    expect(retryAfterMs("soon")).toBeNull();
    expect(retryAfterMs(null)).toBeNull();
  });
});
