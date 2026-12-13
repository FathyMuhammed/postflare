import { ProviderError } from "./errors";
import { request } from "./http";
import type { AccountRecord, ConnectedAccount, Provider, ProviderContext, PublishResult } from "./types";

/*
 * Zernio (https://zernio.com): a posting API that owns the OAuth apps of Meta, TikTok, LinkedIn... so this instance
 * needs no developer app review of its own. The user connects their social accounts inside Zernio, pastes the Zernio
 * API key here, and every connected Zernio account is imported as a Postflare account. Postflare keeps the schedule and
 * calls `POST /v1/posts` with `publishNow: true` when a post is due.
 */

const API = "https://zernio.com/api/v1";

interface ZernioAccount {
  _id: string;
  platform: string;
  username?: string | null;
  displayName?: string | null;
  profilePicture?: string | null;
  profileUrl?: string | null;
  isActive?: boolean;
  enabled?: boolean;
  needsReconnection?: boolean;
}

interface ZernioPlatformResult {
  platform?: string;
  accountId?: string | { _id?: string };
  status?: string;
  platformPostId?: string | null;
  platformPostUrl?: string | null;
  errorMessage?: string | null;
  errorCategory?: string | null;
}

interface ZernioPostResponse {
  post?: { _id?: string; status?: string; platforms?: ZernioPlatformResult[] };
}

const PLATFORM_NAMES: Record<string, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  twitter: "X",
  linkedin: "LinkedIn",
  tiktok: "TikTok",
  youtube: "YouTube",
  pinterest: "Pinterest",
  threads: "Threads",
  bluesky: "Bluesky",
  googlebusiness: "Google Business",
  telegram: "Telegram",
  reddit: "Reddit",
  snapchat: "Snapchat",
};

function classify(status: number, body: any) {
  const code = String(body?.code ?? "");
  if (status === 401 || /INVALID_API_KEY|UNAUTHORI[SZ]ED|NEEDS_RECONNECT|TOKEN/i.test(code)) return "auth" as const;
  return undefined;
}

/** What went wrong on one platform: reconnecting the account in Zernio fixes "auth", everything else is the post's fault. */
function failure(r: ZernioPlatformResult): ProviderError {
  const msg = r.errorMessage || "Zernio could not publish this post";
  const cat = `${r.errorCategory ?? ""} ${msg}`;
  if (/auth|token|reconnect|expired|permission/i.test(cat)) return new ProviderError(`${msg} (reconnect the account in Zernio)`, "auth");
  if (/rate/i.test(cat)) return new ProviderError(msg, "rate_limit");
  return new ProviderError(msg, "invalid");
}

function resultOf(postId: string, r: ZernioPlatformResult | undefined, overall: string | undefined): PublishResult {
  const status = (r?.status ?? overall ?? "").toLowerCase();
  if (status === "published") {
    return { status: "published", externalId: r?.platformPostId || postId, url: r?.platformPostUrl ?? null, data: { zernioPostId: postId } };
  }
  if (status === "failed" || status === "error") throw failure(r ?? {});
  return { status: "pending", state: { postId }, retryAfterSeconds: 30 };
}

function pickPlatform(post: ZernioPostResponse["post"], account: AccountRecord): ZernioPlatformResult | undefined {
  const list = post?.platforms ?? [];
  return (
    list.find((p) => (typeof p.accountId === "string" ? p.accountId : p.accountId?._id) === account.externalId) ?? (list.length === 1 ? list[0] : undefined)
  );
}

async function listAccounts(ctx: ProviderContext, apiKey: string): Promise<ZernioAccount[]> {
  const res = await request(ctx, `${API}/accounts`, { token: apiKey, classify });
  const body = await res.json<{ accounts?: ZernioAccount[] }>();
  return body.accounts ?? [];
}

export const zernio: Provider = {
  hotlinksMedia: false,
  id: "zernio",
  name: "Zernio",
  color: "6D28D9",
  category: "social",
  auth: "credentials",
  status: "beta",
  statusNote: "Publishes through Zernio's API. No Meta/TikTok app review needed on your side.",
  docsUrl: "https://docs.zernio.com",
  appFields: [],
  credentialFields: [
    { key: "apiKey", label: "Zernio API key", type: "password", required: true, help: "Zernio dashboard → Settings → API keys. Every account you connected in Zernio is imported." },
  ],
  settingsFields: [],
  setupNotes:
    "1. Create a Zernio account and connect your Facebook, Instagram, LinkedIn... accounts there.\n2. Create an API key in Zernio and paste it when you connect.\n3. Every Zernio account is added here. Run the connect again after you connect new accounts in Zernio.",
  capabilities: {
    maxLength: 2200,
    text: "optional",
    media: { images: 10, videos: 1, mixed: false, required: false },
    thread: false,
    mediaNote: "Instagram, TikTok and YouTube need media. The text limit shown is the strictest common one; each network enforces its own.",
  },
  async connect(ctx, values) {
    const apiKey = values.apiKey?.trim();
    if (!apiKey) throw new ProviderError("Enter your Zernio API key", "invalid");
    const accounts = await listAccounts(ctx, apiKey);
    const usable = accounts.filter((a) => a.isActive !== false && a.enabled !== false);
    if (!usable.length) throw new ProviderError("This Zernio key has no connected accounts yet. Connect one in Zernio first, then try again.", "invalid");
    return usable.map<ConnectedAccount>((a) => {
      const network = PLATFORM_NAMES[a.platform] ?? a.platform;
      const label = a.displayName || a.username || a._id;
      return {
        externalId: a._id,
        name: `${label} (${network})`,
        username: a.username ?? null,
        avatarUrl: a.profilePicture ?? null,
        profileUrl: a.profileUrl ?? null,
        credentials: { apiKey },
        meta: { platform: a.platform },
      };
    });
  },
  async publish(ctx, account, post) {
    const apiKey = account.credentials.apiKey as string | undefined;
    const platform = account.meta.platform as string | undefined;
    if (!apiKey || !platform) throw new ProviderError("This account is missing its Zernio key. Reconnect it.", "auth");
    const res = await request(ctx, `${API}/posts`, {
      method: "POST",
      token: apiKey,
      commit: true,
      classify,
      json: {
        content: post.content,
        mediaItems: post.media.map((m) => ({ type: m.kind, url: m.url })),
        publishNow: true,
        platforms: [{ platform, accountId: account.externalId }],
      },
    });
    const body = await res.json<ZernioPostResponse>();
    const id = body.post?._id;
    if (!id) throw new ProviderError("Zernio accepted the request but returned no post id", "ambiguous");
    return resultOf(id, pickPlatform(body.post, account), body.post?.status);
  },
  async checkStatus(ctx, account, state) {
    const apiKey = account.credentials.apiKey as string;
    const postId = String(state.postId);
    const res = await request(ctx, `${API}/posts/${postId}`, { token: apiKey, classify });
    const body = await res.json<ZernioPostResponse>();
    return resultOf(postId, pickPlatform(body.post, account), body.post?.status);
  },
};