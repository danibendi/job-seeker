import "server-only";

import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";

/**
 * Web Push delivery (RFC 8030) with VAPID sender identification (RFC 8292) and
 * aes128gcm payload encryption (RFC 8188, RFC 8291), built on node:crypto.
 * The push service only ever sees the encrypted payload.
 */

export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export type VapidConfig = { publicKey: string; privateKey: KeyObject; subject: string | null };
export type PushSendResult = { ok: true; status: number } | { ok: false; gone: boolean; status: number | null };

const RECORD_SIZE = 4096;
const JWT_LIFETIME_SECONDS = 12 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;

// Browsers deliver only through their vendor's push service. Accepting no other
// host keeps a stored endpoint from turning the server into a request relay.
const PUSH_SERVICE_HOSTS = [
  /^fcm\.googleapis\.com$/i,
  /^android\.googleapis\.com$/i,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/i,
  /^web\.push\.apple\.com$/i,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/i,
];

function decodeBase64Url(value: string) {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(value)) throw new Error("Expected base64url text");
  return Buffer.from(value.replace(/=+$/, ""), "base64url");
}

export function isSupportedPushEndpoint(endpoint: string) {
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  return url.protocol === "https:" && !url.username && !url.password && !url.port
    && endpoint.length <= 2_000 && PUSH_SERVICE_HOSTS.some((host) => host.test(url.hostname));
}

/** Validates a browser subscription's keys: a P-256 public point and a 16-byte secret. */
export function validPushKeys(p256dh: string, auth: string) {
  try {
    const point = decodeBase64Url(p256dh);
    const secret = decodeBase64Url(auth);
    if (point.length !== 65 || point[0] !== 0x04 || secret.length !== 16) return false;
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    ecdh.computeSecret(point);
    return true;
  } catch {
    return false;
  }
}

type Environment = Readonly<Record<string, string | undefined>>;

function contactFrom(env: Environment) {
  const candidates = [env.WEB_PUSH_CONTACT, env.JOB_SEEKER_APP_URL, env.COMPASS_APP_URL];
  for (const candidate of candidates) {
    const value = candidate?.trim();
    if (!value) continue;
    if (/^mailto:[^\s@]+@[^\s@]+$/i.test(value)) return value;
    try {
      const url = new URL(value);
      if (url.protocol === "https:") return url.origin;
    } catch { /* try the next candidate */ }
  }
  return null;
}

/** Reads the sender keys from deployment configuration; null means notifications are not set up. */
export function vapidConfig(env: Environment = process.env): VapidConfig | null {
  const publicKey = env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) return null;
  try {
    const point = decodeBase64Url(publicKey);
    const scalar = decodeBase64Url(privateKey);
    if (point.length !== 65 || point[0] !== 0x04 || scalar.length < 30 || scalar.length > 32) return null;
    // Importing does not check that the two keys belong together. A mismatched pair
    // would sign with one key and advertise the other, so every send would fail.
    const pair = createECDH("prime256v1");
    pair.setPrivateKey(Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]));
    if (!pair.getPublicKey().equals(point)) return null;
    const key = createPrivateKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33, 65).toString("base64url"),
        d: Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]).toString("base64url"),
      },
    });
    return { publicKey: point.toString("base64url"), privateKey: key, subject: contactFrom(env) };
  } catch {
    return null;
  }
}

/** The `Authorization` header value identifying this deployment to the push service. */
export function vapidAuthorization(endpoint: string, config: VapidConfig, now = new Date()) {
  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(now.getTime() / 1000) + JWT_LIFETIME_SECONDS,
    ...(config.subject ? { sub: config.subject } : {}),
  };
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), { key: config.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${body}.${signature.toString("base64url")}, k=${config.publicKey}`;
}

/** Encrypts one payload for one subscription as a single aes128gcm record. */
export function encryptPushPayload(payload: Buffer, target: Pick<PushTarget, "p256dh" | "auth">, options: { salt?: Buffer; serverKeys?: ReturnType<typeof createECDH> } = {}) {
  const userAgentPublic = decodeBase64Url(target.p256dh);
  const authSecret = decodeBase64Url(target.auth);
  const server = options.serverKeys ?? createECDH("prime256v1");
  if (!options.serverKeys) server.generateKeys();
  const serverPublic = server.getPublicKey(null, "uncompressed");
  const sharedSecret = server.computeSecret(userAgentPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), userAgentPublic, serverPublic]);
  const inputKey = Buffer.from(hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32));
  const salt = options.salt ?? randomBytes(16);
  const contentKey = Buffer.from(hkdfSync("sha256", inputKey, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", inputKey, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  // A single final record: the payload followed by the 0x02 delimiter.
  if (payload.length + 1 + 16 > RECORD_SIZE) throw new Error("Notification payload is too large");
  const cipher = createCipheriv("aes-128-gcm", contentKey, nonce);
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(serverPublic.length, 20);
  return Buffer.concat([header, serverPublic, encrypted]);
}

export async function sendPush(
  target: PushTarget,
  message: Record<string, unknown>,
  config: VapidConfig,
  options: { ttlSeconds: number; urgency?: "low" | "normal" | "high"; fetcher?: typeof fetch; now?: Date },
): Promise<PushSendResult> {
  if (!isSupportedPushEndpoint(target.endpoint)) return { ok: false, gone: true, status: null };
  const body = encryptPushPayload(Buffer.from(JSON.stringify(message)), target);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await (options.fetcher ?? fetch)(target.endpoint, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Authorization: vapidAuthorization(target.endpoint, config, options.now),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(Math.max(0, Math.round(options.ttlSeconds))),
        Urgency: options.urgency ?? "normal",
      },
      body,
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status };
    // 404 and 410 mean the browser dropped this subscription for good.
    return { ok: false, gone: response.status === 404 || response.status === 410, status: response.status };
  } catch {
    return { ok: false, gone: false, status: null };
  } finally {
    clearTimeout(timer);
  }
}
