import { describe, expect, it } from "vitest";
import { zernio } from "../../worker/providers/zernio";
import { image, json, mockFetch, testAccount, testContext } from "../helpers";

const account = () => testAccount({ provider: "zernio", externalId: "acc1", credentials: { apiKey: "K" }, meta: { platform: "facebook" } });
const post = () => ({ id: "p1", content: "Hello", media: [image()], settings: {} });

describe("zernio", () => {
  it("imports every active Zernio account on connect", async () => {
    const m = mockFetch([
      [
        "GET https://zernio.com/api/v1/accounts",
        () => ({
          accounts: [
            { _id: "a1", platform: "facebook", username: "page", displayName: "My Page", profilePicture: "https://x/p.jpg" },
            { _id: "a2", platform: "instagram", username: "ig", isActive: false },
          ],
        }),
      ],
    ]);
    const res = await zernio.connect!(testContext(m.fetch), { apiKey: " K " });
    expect(m.requests[0].headers.authorization).toBe("Bearer K");
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ externalId: "a1", name: "My Page (Facebook)", credentials: { apiKey: "K" }, meta: { platform: "facebook" } });
  });

  it("rejects a key without accounts and a bad key", async () => {
    const empty = mockFetch([["GET https://zernio.com/api/v1/accounts", () => ({ accounts: [] })]]);
    await expect(zernio.connect!(testContext(empty.fetch), { apiKey: "K" })).rejects.toMatchObject({ kind: "invalid" });
    const bad = mockFetch([["GET https://zernio.com/api/v1/accounts", () => json({ error: "bad key" }, 401)]]);
    await expect(zernio.connect!(testContext(bad.fetch), { apiKey: "K" })).rejects.toMatchObject({ kind: "auth" });
  });

  it("publishes now to the account's platform and returns the live url", async () => {
    const m = mockFetch([
      [
        "POST https://zernio.com/api/v1/posts",
        () =>
          json(
            { post: { _id: "z1", status: "published", platforms: [{ platform: "facebook", accountId: "acc1", status: "published", platformPostId: "fb9", platformPostUrl: "https://fb.com/9" }] } },
            201,
          ),
      ],
    ]);
    const res = await zernio.publish(testContext(m.fetch), account(), post());
    expect(m.requests[0].json).toEqual({
      content: "Hello",
      mediaItems: [{ type: "image", url: image().url }],
      publishNow: true,
      platforms: [{ platform: "facebook", accountId: "acc1" }],
    });
    expect(res).toMatchObject({ status: "published", externalId: "fb9", url: "https://fb.com/9" });
  });

  it("turns a failed platform into a ProviderError and a pending one into a poll", async () => {
    const failed = mockFetch([
      ["POST https://zernio.com/api/v1/posts", () => json({ post: { _id: "z1", platforms: [{ accountId: "acc1", status: "failed", errorMessage: "Image too small" }] } }, 201)],
    ]);
    await expect(zernio.publish(testContext(failed.fetch), account(), post())).rejects.toMatchObject({ kind: "invalid", message: "Image too small" });

    const pending = mockFetch([
      ["POST https://zernio.com/api/v1/posts", () => json({ post: { _id: "z2", platforms: [{ accountId: "acc1", status: "publishing" }] } }, 201)],
      ["GET https://zernio.com/api/v1/posts/z2", () => ({ post: { _id: "z2", platforms: [{ accountId: "acc1", status: "published", platformPostId: "x" }] } })],
    ]);
    const ctx = testContext(pending.fetch);
    const first = await zernio.publish(ctx, account(), post());
    expect(first).toMatchObject({ status: "pending", state: { postId: "z2" } });
    await expect(zernio.checkStatus!(ctx, account(), { postId: "z2" })).resolves.toMatchObject({ status: "published", externalId: "x" });
  });
});