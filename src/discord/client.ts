import type { QuotePartDescriptor } from './media.ts';
import { discordRoute, discordRetryDelay, DiscordRateLimits, type DiscordLimit, type DiscordRoute } from './rate-limits.ts';

/** Minimal Discord REST v10 adapter. No Gateway connection. Complete member
 * listing uses the GUILD_MEMBERS privileged intent when explicitly requested.
 * https://docs.discord.com/developers/resources/message
 * https://docs.discord.com/developers/resources/guild
 */
export interface DiscordUser {
  id: string;
  username?: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface DiscordEmoji {
  id: string | null;
  name: string | null;
}

export interface DiscordReaction {
  count: number;
  count_details?: { normal: number; burst: number };
  emoji: DiscordEmoji;
  me?: boolean;
  me_burst?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  author?: { name: string; url?: string };
  image?: { url: string };
  thumbnail?: { url: string };
  footer?: { text: string };
  timestamp?: string;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}

export interface MessageFile {
  filename: string;
  data: Uint8Array;
  contentType: string;
}

export interface DiscordAttachment {
  id: string;
  filename: string;
  url?: string;
  proxy_url?: string;
  content_type?: string;
  size?: number;
  width?: number | null;
  height?: number | null;
}

export interface MessagePayload {
  /** Internal only: one explicitly selected recipient, allowed only for new sends. */
  notifyUserId?: string;
  /** Internal only: sent as multipart files, never included in payload_json. */
  files?: MessageFile[];
  /** Internal only: durable image IDs used to rebuild individual queued parts. */
  sourceAttachmentIds?: string[];
  /** Internal only: all planned parts; binary data is prepared one part at a time. */
  quoteParts?: QuotePartDescriptor[];
  /** Internal only: identifies the saved post represented by this message. */
  postId?: string;
  /** Internal only: fetched anonymously and uploaded as a normal attachment. */
  imageUrl?: string;
  content?: string;
  embeds?: DiscordEmbed[];
  allowed_mentions?: { parse: string[]; replied_user?: boolean; users?: string[]; roles?: string[] };
  message_reference?: { message_id: string; channel_id?: string; fail_if_not_exists?: boolean };
  nonce?: string | number;
  enforce_nonce?: boolean;
  flags?: number;
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  author: DiscordUser;
  content: string;
  timestamp: string;
  edited_timestamp: string | null;
  webhook_id?: string;
  mentions?: DiscordUser[];
  mention_roles?: string[];
  mention_everyone?: boolean;
  reactions?: DiscordReaction[];
  embeds?: DiscordEmbed[];
  nonce?: string | number;
  type?: number;
  flags?: number;
  application_id?: string;
  attachments?: DiscordAttachment[];
  message_reference?: { message_id?: string };
  interaction_metadata?: { id?: string; type?: number; [key: string]: unknown };
  interaction?: { id?: string; name?: string; [key: string]: unknown };
}

export interface DiscordRole {
  id: string;
  name: string;
  position: number;
  permissions: string;
  managed: boolean;
}

export interface DiscordMember {
  user?: DiscordUser;
  roles: string[];
  nick?: string | null;
  permissions?: string;
}

export class DiscordError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterMs = 0,
    public readonly code?: number,
    private readonly limit?: DiscordLimit,
  ) {
    super(message);
    this.name = "DiscordError";
  }
  get isGlobalRateLimit(): boolean { return this.status === 429 && (this.limit?.isBotGlobal ?? true); }
  get rateLimitRecorded(): boolean { return this.limit?.recorded ?? false; }
}

export interface DiscordClientOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  /** Shared external-request allowance for this invocation, including CDN reads. */
  maxRequests?: number;
  rateLimits?: DiscordRateLimits;
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_MESSAGE_ATTACHMENT_BYTES = 24 * 1024 * 1024;
export const MAX_MESSAGE_ATTACHMENTS = 10;

/** A missing, unsupported or oversized image is not a transient Discord outage. */
export class AttachmentUnavailableError extends Error {
  constructor() { super("Discord attachment is unavailable"); this.name = "AttachmentUnavailableError"; }
}

export function safeAttachmentFilename(value: string, fallback = "image"): string {
  return value.replace(/[/\\\u0000-\u001f\u007f]/g, "_").slice(0, 180) || fallback;
}

export const NO_MENTIONS = { parse: [], replied_user: false } as const;

export function noMentions(payload: MessagePayload): MessagePayload {
  return { ...payload, allowed_mentions: { parse: [], replied_user: false } };
}

/** Explicit user allowlists never enable everyone, role or other user mentions.
 * https://docs.discord.com/developers/resources/message#allowed-mentions-object
 */
function createMessageMentions(payload: MessagePayload): MessagePayload {
  const result = noMentions(payload);
  const recipient = payload.notifyUserId;
  if (typeof recipient === 'string' && /^[1-9]\d{0,19}$/u.test(recipient)
      && BigInt(recipient) <= 18_446_744_073_709_551_615n
      && typeof payload.content === 'string' && payload.content.includes(`<@${recipient}>`)) {
    result.allowed_mentions = { parse: [], users: [recipient], replied_user: false };
  }
  return result;
}

export class DiscordClient {
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRequests: number;
  private readonly limits: DiscordRateLimits;
  private usedRequests = 0;

  get requestsUsed(): number { return this.usedRequests; }

  private reserveRequest(): void {
    if (this.usedRequests >= this.maxRequests) throw new DiscordError("Discord request budget reached", 503, 5000);
    this.usedRequests++;
  }

  constructor(private readonly token: string, options: DiscordClientOptions = {}) {
    // Workers' native fetch requires the global receiver, even when stored on a client.
    this.fetcher = options.fetcher ?? fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRequests = options.maxRequests ?? Number.POSITIVE_INFINITY;
    this.limits = options.rateLimits ?? new DiscordRateLimits();
  }

  private async admit(route: DiscordRoute): Promise<void> {
    const limit = await this.limits.blocked(route);
    if (limit) throw new DiscordError("Discord request deferred (429)", 429, limit.retryAfterMs, undefined, limit);
    this.reserveRequest();
  }

  /** One bounded request; the scheduler persists retries rather than sleeping a Worker.
   * https://docs.discord.com/developers/topics/rate-limits#exceeding-a-rate-limit
   */
  private async request<T>(path: string, method = "GET", body?: unknown, authenticated = true): Promise<T> {
    const route = await discordRoute(path, method);
    await this.admit(route);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const multipart = body instanceof FormData;
      const headers: Record<string, string> = multipart ? {} : { "Content-Type": "application/json" };
      // https://docs.discord.com/developers/reference#user-agent
      headers['User-Agent'] = 'DiscordBot (https://github.com/minrui-z/sigma-quote-bot, 1.0.0)';
      if (authenticated) headers.Authorization = `Bot ${this.token}`;
      const response = await this.fetcher(`https://discord.com/api/v10${path}`, {
        method,
        headers,
        signal: controller.signal,
        ...(body === undefined ? {} : { body: multipart ? body : JSON.stringify(body) }),
      });
      this.limits.learn(route, response.headers, response.ok);
      if (response.status === 204) return undefined as T;
      const text = await response.text();
      let result: unknown;
      try { result = text ? JSON.parse(text) : undefined; } catch { result = undefined; }
      if (!response.ok) {
        const error = (result && typeof result === "object" ? result : {}) as {
          code?: number; retry_after?: number; global?: boolean;
        };
        const limit = response.status === 429 ? await this.limits.limited(route, response.headers, error) : undefined;
        const retryAfterMs = limit?.retryAfterMs ?? discordRetryDelay(response.headers, error.retry_after, this.limits.clock(), false);
        // Do not include the URL or response body: interaction URLs contain secrets.
        throw new DiscordError(`Discord ${method} failed (${response.status}${error.code ? ` / ${error.code}` : ""})`,
          response.status, retryAfterMs, error.code, limit);
      }
      if (result === undefined) throw new DiscordError("Discord returned invalid JSON", 502);
      return result as T;
    } catch (error) {
      if (error instanceof DiscordError) throw error;
      if (controller.signal.aborted) throw new DiscordError("Discord request timed out", 504, 5000);
      throw new DiscordError("Discord network request failed", 503, 5000);
    } finally {
      clearTimeout(timeout);
    }
  }

  getMe(): Promise<DiscordUser> {
    return this.request("/users/@me");
  }

  getMessages(channelId: string, options: { before?: string; after?: string; limit?: number } = {}): Promise<DiscordMessage[]> {
    if (options.before && options.after) throw new Error("Use either before or after, not both");
    const query = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, Math.floor(options.limit ?? 100)))) });
    if (options.before) query.set("before", options.before);
    if (options.after) query.set("after", options.after);
    return this.request(`/channels/${encodeURIComponent(channelId)}/messages?${query}`);
  }

  getMessage(channelId: string, messageId: string): Promise<DiscordMessage> {
    return this.request(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`);
  }

  /** NORMAL=0 and BURST=1 must be paged separately. The caller unions each emoji's users.
   * https://docs.discord.com/developers/resources/message#get-reactions
   */
  getReactionUsers(channelId: string, messageId: string, emoji: string | DiscordEmoji, type: 0 | 1, after?: string): Promise<DiscordUser[]> {
    const value = typeof emoji === "string" ? emoji : emoji.id ? `${emoji.name ?? "_"}:${emoji.id}` : emoji.name;
    if (!value) throw new Error("Reaction emoji has no usable name");
    const query = new URLSearchParams({ type: String(type), limit: "100" });
    if (after) query.set("after", after);
    return this.request(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(value)}?${query}`);
  }

  /** Discord's nonce deduplicates only for a few minutes; use durable reconciliation too.
   * https://docs.discord.com/developers/resources/message#create-message
   */
  async sendMessage(channelId: string, payload: MessagePayload): Promise<DiscordMessage> {
    return this.request(`/channels/${encodeURIComponent(channelId)}/messages`, "POST", await this.messageBody({
      ...createMessageMentions(payload),
      ...(payload.nonce === undefined ? {} : { enforce_nonce: true }),
    }));
  }

  async editOriginalInteraction(applicationId: string, token: string, payload: MessagePayload): Promise<DiscordMessage> {
    // Ephemeral visibility is fixed by the initial response. Webhook edits accept
    // only SUPPRESS_EMBEDS (4) and IS_COMPONENTS_V2 (32768), not EPHEMERAL (64).
    const { flags, ...message } = payload;
    const editableFlags = (flags ?? 0) & (4 | 32768);
    return this.request(`/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}/messages/@original`, "PATCH", await this.messageBody(noMentions({
      ...message,
      ...(flags === 0 || editableFlags ? { flags: editableFlags } : {}),
    })), false);
  }

  deleteOriginalInteraction(applicationId: string, token: string): Promise<void> {
    return this.request(`/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}/messages/@original`, 'DELETE', undefined, false);
  }

  getOriginalInteraction(applicationId: string, token: string): Promise<DiscordMessage> {
    return this.request(`/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}/messages/@original`, 'GET', undefined, false);
  }

  async editMessage(channelId: string, messageId: string, payload: MessagePayload): Promise<DiscordMessage> {
    return this.request(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`, 'PATCH', await this.messageBody(noMentions(payload)));
  }

  /** Legacy imageUrl is deliberately ignored; only refreshed Discord attachments are uploaded.
   * https://docs.discord.com/developers/reference#uploading-files
   */
  private async messageBody(payload: MessagePayload): Promise<MessagePayload | FormData> {
    const { notifyUserId: _notifyUserId, imageUrl: _imageUrl, postId: _postId, sourceAttachmentIds: _sourceAttachmentIds, quoteParts: _quoteParts, files, ...json } = payload;
    if (!files?.length) return json;
    if (files.length > MAX_MESSAGE_ATTACHMENTS || files.some(file => file.data.byteLength > MAX_ATTACHMENT_BYTES) ||
        files.reduce((sum, file) => sum + file.data.byteLength, 0) > MAX_MESSAGE_ATTACHMENT_BYTES) {
      throw new DiscordError("Discord attachment payload exceeds upload limits", 413);
    }
    const form = new FormData();
    const attachments = files.map((file, index) => ({ id: index, filename: safeAttachmentFilename(file.filename, `image-${index}`) }));
    form.append("payload_json", JSON.stringify({ ...json, attachments }));
    files.forEach((file, index) => {
      // A copied ArrayBuffer works in both workerd and Node, including sliced Uint8Arrays.
      const bytes = new Uint8Array(file.data.byteLength);
      bytes.set(file.data);
      form.append(`files[${index}]`, new Blob([bytes.buffer], { type: file.contentType }), attachments[index]!.filename);
    });
    return form;
  }

  /** Anonymous CDN read. Signed URLs are refreshed with getMessage immediately beforehand.
   * Redirects are rejected so the token-free image fetch cannot become an arbitrary URL fetch.
   */
  async downloadAttachment(url: string): Promise<{ data: Uint8Array; contentType: string }> {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new AttachmentUnavailableError(); }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port ||
        !["cdn.discordapp.com", "media.discordapp.net"].includes(parsed.hostname) ||
        !/^\/(?:attachments|ephemeral-attachments)\/\d+\/\d+\//.test(parsed.pathname)) {
      throw new AttachmentUnavailableError();
    }
    const route: DiscordRoute = { family: 'cdn', template: 'GET/attachments', major: parsed.hostname };
    await this.admit(route);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(parsed.href, { method: "GET", redirect: "manual", signal: controller.signal });
      if (response.status === 429 || response.status >= 500) {
        const limit = response.status === 429 ? await this.limits.limited(route, response.headers, {}) : undefined;
        throw new DiscordError(`Discord attachment request failed (${response.status})`, response.status,
          limit?.retryAfterMs ?? Math.max(1000, discordRetryDelay(response.headers, undefined, this.limits.clock(), false)), undefined, limit);
      }
      if (!response.ok) throw new AttachmentUnavailableError();
      const contentType = (response.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
      const declaredLength = response.headers.get("Content-Length");
      const length = declaredLength === null ? null : Number(declaredLength);
      if (!contentType.startsWith("image/") || (length !== null && (!Number.isSafeInteger(length) || length <= 0 || length > MAX_ATTACHMENT_BYTES))) {
        await response.body?.cancel();
        throw new AttachmentUnavailableError();
      }
      if (!response.body) throw new AttachmentUnavailableError();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          total += chunk.value.byteLength;
          if (total > MAX_ATTACHMENT_BYTES) {
            await reader.cancel();
            throw new AttachmentUnavailableError();
          }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      if (total === 0 || (length !== null && total !== length)) throw new AttachmentUnavailableError();
      const data = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
      return { data, contentType };
    } catch (error) {
      if (error instanceof AttachmentUnavailableError || error instanceof DiscordError) throw error;
      if (controller.signal.aborted) throw new DiscordError("Discord attachment request timed out", 504, 5000);
      throw new DiscordError("Discord attachment network request failed", 503, 5000);
    } finally { clearTimeout(timeout); }
  }

  getMember(guildId: string, userId: string): Promise<DiscordMember> {
    return this.request(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`);
  }

  /** GUILD_MEMBERS is required; page after the previous page's highest user ID.
   * https://docs.discord.com/developers/resources/guild#list-guild-members
   */
  listGuildMembers(guildId: string, options: { limit?: number; after?: string } = {}): Promise<DiscordMember[]> {
    const requested = typeof options.limit === 'number' && !Number.isNaN(options.limit) ? options.limit : 1000;
    const limit = Math.min(1000, Math.max(1, Math.floor(requested)));
    const query = new URLSearchParams({ limit: String(limit) });
    if (options.after) query.set('after', options.after);
    return this.request(`/guilds/${encodeURIComponent(guildId)}/members?${query}`);
  }

  getRoles(guildId: string): Promise<DiscordRole[]> {
    return this.request(`/guilds/${encodeURIComponent(guildId)}/roles`);
  }

  createRole(guildId: string, name: string): Promise<DiscordRole> {
    return this.request(`/guilds/${encodeURIComponent(guildId)}/roles`, "POST", {
      name, permissions: "0", mentionable: false, hoist: false,
    });
  }

  addRole(guildId: string, userId: string, roleId: string): Promise<void> {
    return this.request(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`, "PUT");
  }

  removeRole(guildId: string, userId: string, roleId: string): Promise<void> {
    return this.request(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`, "DELETE");
  }
}
