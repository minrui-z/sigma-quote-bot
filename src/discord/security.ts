function decodeHex(hex: string, bytes: number): Uint8Array<ArrayBuffer> | null {
  if (hex.length !== bytes * 2 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const result = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) result[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return result;
}

/** Validate timestamp + unmodified UTF-8 request body, before parsing JSON.
 * https://docs.discord.com/developers/interactions/overview#validating-security-request-headers
 * The five-minute freshness limit is our replay-hardening policy, not a Discord requirement.
 */
export async function verifyDiscordSignature(
  publicKeyHex: string,
  signatureHex: string | null,
  timestamp: string | null,
  rawBody: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!signatureHex || !timestamp || !/^\d{1,16}$/.test(timestamp)) return false;
  const timestampMs = Number(timestamp) * 1000;
  if (!Number.isFinite(timestampMs) || Math.abs(nowMs - timestampMs) > 300_000) return false;
  const key = decodeHex(publicKeyHex, 32);
  const signature = decodeHex(signatureHex, 64);
  if (!key || !signature) return false;
  try {
    const imported = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", imported, signature, new TextEncoder().encode(timestamp + rawBody));
  } catch {
    return false;
  }
}

export function hasManageGuild(permissions: string | undefined): boolean {
  if (!permissions || !/^\d+$/.test(permissions)) return false;
  const bits = BigInt(permissions);
  return (bits & (1n << 3n)) !== 0n || (bits & (1n << 5n)) !== 0n;
}
