import { createECDH, generateKeyPairSync, verify, createPublicKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encryptPushPayload, isSupportedPushEndpoint, sendPush, vapidAuthorization, vapidConfig, validPushKeys } from "../src/lib/web-push";

// RFC 8291, section 5: the worked example of an encrypted push message.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  serverPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  userAgentPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

function senderKeys() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url");
  return { WEB_PUSH_VAPID_PUBLIC_KEY: publicKey, WEB_PUSH_VAPID_PRIVATE_KEY: jwk.d! };
}

describe("web push", () => {
  it("encrypts exactly as the RFC 8291 example", () => {
    const server = createECDH("prime256v1");
    server.setPrivateKey(Buffer.from(RFC.serverPrivate, "base64url"));
    const body = encryptPushPayload(Buffer.from(RFC.plaintext), { p256dh: RFC.userAgentPublic, auth: RFC.authSecret }, {
      salt: Buffer.from(RFC.salt, "base64url"),
      serverKeys: server,
    });
    expect(body.toString("base64url")).toBe(RFC.body);
  });

  it("signs a VAPID token the push service can verify with the advertised key", () => {
    const config = vapidConfig({ ...senderKeys(), WEB_PUSH_CONTACT: "mailto:operator@example.com" });
    expect(config).not.toBeNull();
    const header = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", config!, new Date("2030-01-01T00:00:00Z"));
    const match = header.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
    expect(match).not.toBeNull();
    const [, head, claims, signature, key] = match!;
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({ aud: "https://fcm.googleapis.com", exp: 1893499200, sub: "mailto:operator@example.com" });
    const point = Buffer.from(key, "base64url");
    const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
    expect(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
  });

  it("treats missing, malformed or mismatched keys as not set up", () => {
    expect(vapidConfig({})).toBeNull();
    expect(vapidConfig({ WEB_PUSH_VAPID_PUBLIC_KEY: senderKeys().WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY: senderKeys().WEB_PUSH_VAPID_PRIVATE_KEY })).toBeNull();
    expect(vapidConfig({ WEB_PUSH_VAPID_PUBLIC_KEY: "abc", WEB_PUSH_VAPID_PRIVATE_KEY: "def" })).toBeNull();
    expect(vapidConfig({ ...senderKeys(), JOB_SEEKER_APP_URL: "https://jobs.example.net/path" })?.subject).toBe("https://jobs.example.net");
    expect(vapidConfig({ ...senderKeys(), JOB_SEEKER_APP_URL: "http://localhost:3000" })?.subject).toBeNull();
  });

  it("accepts only browser push services and well-formed subscription keys", () => {
    expect(isSupportedPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(isSupportedPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
    expect(isSupportedPushEndpoint("https://web.push.apple.com/QGx")).toBe(true);
    expect(isSupportedPushEndpoint("https://wns2-par02p.notify.windows.com/w/?token=x")).toBe(true);
    expect(isSupportedPushEndpoint("http://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(isSupportedPushEndpoint("https://169.254.169.254/latest")).toBe(false);
    expect(isSupportedPushEndpoint("https://fcm.googleapis.com.attacker.example/x")).toBe(false);
    expect(isSupportedPushEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
    expect(validPushKeys(RFC.userAgentPublic, RFC.authSecret)).toBe(true);
    expect(validPushKeys(RFC.userAgentPublic, "short")).toBe(false);
    expect(validPushKeys("BAAA", RFC.authSecret)).toBe(false);
  });

  it("reports a dropped subscription as gone and sends the encrypted body", async () => {
    const config = vapidConfig(senderKeys())!;
    const userAgent = createECDH("prime256v1");
    userAgent.generateKeys();
    const target = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: userAgent.getPublicKey(null, "uncompressed").toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") };
    const seen: RequestInit[] = [];
    const respond = (status: number) => (async (_url: unknown, init?: RequestInit) => { seen.push(init!); return new Response(null, { status }); }) as typeof fetch;
    await expect(sendPush(target, { title: "Hi" }, config, { ttlSeconds: 60, fetcher: respond(201) })).resolves.toEqual({ ok: true, status: 201 });
    expect(seen[0].headers).toMatchObject({ "Content-Encoding": "aes128gcm", TTL: "60", Urgency: "normal" });
    expect((seen[0].body as Buffer).subarray(21, 86).equals(Buffer.alloc(65))).toBe(false);
    await expect(sendPush(target, { title: "Hi" }, config, { ttlSeconds: 60, fetcher: respond(410) })).resolves.toEqual({ ok: false, gone: true, status: 410 });
    await expect(sendPush(target, { title: "Hi" }, config, { ttlSeconds: 60, fetcher: respond(500) })).resolves.toEqual({ ok: false, gone: false, status: 500 });
    await expect(sendPush({ ...target, endpoint: "https://example.com/push" }, { title: "Hi" }, config, { ttlSeconds: 60, fetcher: respond(201) })).resolves.toEqual({ ok: false, gone: true, status: null });
  });
});
