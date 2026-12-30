// Web Push: VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291).
const enc = new TextEncoder();
const b64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const cat = (...a) => Uint8Array.from(a.flatMap((x) => [...new Uint8Array(x)]));
const EC = { name: "ECDSA", namedCurve: "P-256" };
const DH = { name: "ECDH", namedCurve: "P-256" };

export async function newVapidKeys() {
  const k = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  return { publicKey: b64u(await crypto.subtle.exportKey("raw", k.publicKey)), privateKey: await crypto.subtle.exportKey("jwk", k.privateKey) };
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8);
}

export async function encrypt(sub, bytes) {
  const theirRaw = unb64u(sub.p256dh);
  const theirs = await crypto.subtle.importKey("raw", theirRaw, DH, false, []);
  const ours = await crypto.subtle.generateKey(DH, true, ["deriveBits"]);
  const ourRaw = await crypto.subtle.exportKey("raw", ours.publicKey);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, ours.privateKey, 256);
  const ikm = await hkdf(unb64u(sub.auth), shared, cat(enc.encode("WebPush: info\0"), theirRaw, ourRaw), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const iv = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, cat(bytes, [2]));
  return cat(salt, [0, 0, 16, 0, 65], ourRaw, data); // record size 4096, key length 65
}

export async function sendPush(sub, payload, vapid, subject) {
  const part = (o) => b64u(enc.encode(JSON.stringify(o)));
  const token = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: subject })}`;
  const key = await crypto.subtle.importKey("jwk", vapid.privateKey, EC, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(token));
  const r = await fetch(sub.endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: { authorization: `vapid t=${token}.${b64u(sig)}, k=${vapid.publicKey}`, "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "43200", urgency: "normal" },
    body: await encrypt(sub, enc.encode(JSON.stringify(payload))),
  });
  return r.status;
}
