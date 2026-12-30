import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { encrypt } from "../src/push.js";
import worker, { dueDate, feedNow, localNow, parseCheck, parseIdentity, remind, repotNow } from "../src/worker.js";

const ece = createRequire(import.meta.url)("http_ece");
const phone = () => {
  const dh = crypto.createECDH("prime256v1"); dh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { dh, auth, sub: { p256dh: dh.getPublicKey("base64url"), auth: auth.toString("base64url") } };
};
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const prepare = (sql, args = []) => ({
    bind: (...a) => prepare(sql, a),
    run: async () => db.prepare(sql).run(...args),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async (c) => { const r = db.prepare(sql).get(...args); return r ? (c ? r[c] : r) : null; },
  });
  return { prepare, batch: async (l) => { for (const s of l) await s.run(); }, raw: db };
}

crypto.webcrypto.subtle.timingSafeEqual ??= (a, b) => crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const DB = fakeD1(); // shared: the worker creates its tables once

test("a phone can decrypt our notifications", async () => {
  const p = phone();
  const out = await encrypt(p.sub, new TextEncoder().encode("Wörld 🌱"));
  assert.equal(ece.decrypt(Buffer.from(out), { version: "aes128gcm", privateKey: p.dh, authSecret: p.auth.toString("base64url") }).toString(), "Wörld 🌱");
});

test("due dates cross month and DST changes; snooze only postpones", () => {
  assert.equal(dueDate({ last_watered: "2027-03-26", every_days: 7 }), "2027-04-02");
  assert.equal(dueDate({ last_watered: "2027-01-01", every_days: 7, snoozed_until: "2027-01-10" }), "2027-01-10");
  assert.equal(dueDate({ last_watered: "2027-01-01", every_days: 7, snoozed_until: "2027-01-03" }), "2027-01-08");
});

test("schedule follows the season", () => {
  const at = (last_watered) => dueDate({ last_watered, every_days: 7, seasons: "7,5,10,14" });
  assert.deepEqual(["2026-12-30", "2027-02-28", "2027-03-01", "2027-06-01", "2027-11-30"].map(at), ["2027-01-13", "2027-03-07", "2027-03-08", "2027-06-06", "2027-12-14"]);
});

const call = async (method, path, body, code = "abc") => {
  const r = await worker.fetch(new Request("https://x.test/api/" + path, { method, headers: { "x-code": code }, body: body && JSON.stringify(body) }), { DB, ACCESS_CODE: "abc" });
  return { status: r.status, ...(await r.json()) };
};

test("saving sends only changes, so phones don't undo each other", async () => {
  const base = { name: "Fern", room: "Kitchen", every_days: 3, last_watered: "2026-12-20" };
  const { id } = await call("POST", "plants", base);
  await call("PUT", "plants/" + id, { last_watered: "2026-12-30" });
  const r = await call("PUT", "plants/" + id, { room: "Hall" });
  assert.deepEqual([r.last_watered, r.room, r.name], ["2026-12-30", "Hall", "Fern"]);
  const image = "data:image/jpeg;base64,/9j/4AAQ";
  const a = await call("PUT", "plants/" + id, { image }), b = await call("PUT", "plants/" + id, { image });
  assert.equal(DB.raw.prepare("SELECT count(*) n FROM photos").get().n, 1);
  const img = await worker.fetch(new Request("https://x.test/photo/" + b.photo), { DB });
  assert.deepEqual([...new Uint8Array(await img.arrayBuffer())], [0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
  assert.notEqual(a.photo, b.photo);
  for (const bad of [{ last_watered: "2026-02-30" }, { every_days: 0 }, { name: " " }]) assert.equal((await call("PUT", "plants/" + id, bad)).status, 400);
  await call("DELETE", "plants/" + id);
  assert.equal((await call("PUT", "plants/" + id, { room: "x" })).status, 404);
  assert.equal(DB.raw.prepare("SELECT (SELECT count(*) FROM plants) + (SELECT count(*) FROM photos) n").get().n, 0);
  assert.equal((await call("PUT", "settings", { hour: 9 })).status, 400);
  assert.equal((await call("GET", "state", undefined, "")).status, 401);
});

test("history follows watering, undo, postponing and watering several at once", async () => {
  const log = async (id) => (await call("GET", "state")).events.filter((e) => e[0] === id).map((e) => e[1] + " " + e[2].slice(5)).sort().join(", ");
  const base = { name: "A", every_days: 3, last_watered: "2026-12-20" };
  const { id } = await call("POST", "plants", base), { id: b } = await call("POST", "plants", { ...base, name: "B" });
  await call("PUT", "plants/" + id, { snoozed_until: "2026-12-24" });
  await call("PUT", "plants/" + id, { snoozed_until: "2026-12-25" });
  await call("PUT", "plants/" + id, { snoozed_until: "2026-12-24" }); // undo
  assert.equal(await log(id), "snooze 12-23, water 12-20");
  await call("PUT", "plants/" + id, { last_watered: "2026-12-30", snoozed_until: null });
  assert.equal(await log(id), "snooze 12-23, water 12-20, water 12-30");
  await call("PUT", "plants/" + id, { last_watered: "2026-12-20", snoozed_until: "2026-12-24" }); // undo
  assert.equal(await log(id), "snooze 12-23, water 12-20");
  await call("PUT", "plants/" + id, { fed_on: "2026-12-29" }); await call("PUT", "plants/" + id, { fed_on: null });
  await call("PUT", "plants", { plants: [{ id, last_watered: "2026-12-30" }, { id: b, last_watered: "2026-12-30" }, { id: "gone", last_watered: "2026-12-30" }] });
  assert.equal(await log(id), "snooze 12-23, water 12-20, water 12-30"); assert.equal(await log(b), "water 12-20, water 12-30"); assert.equal(await log("gone"), "");
  await call("PUT", "plants", { plants: [{ id, last_watered: "2026-12-20", snoozed_until: "2026-12-24" }, { id: b, last_watered: "2026-12-20" }] });
  assert.equal(await log(b), "water 12-20");
  const a = (await call("GET", "state")).plants.find((p) => p.id === id);
  assert.deepEqual([a.last_watered, a.snoozed_until, a.fed_on], ["2026-12-20", "2026-12-24", null]);
  for (const bad of [{}, { plants: [{ id, last_watered: "x" }] }]) assert.equal((await call("PUT", "plants", bad)).status, 400);
  await call("DELETE", "plants/" + id); await call("DELETE", "plants/" + b);
  assert.equal(DB.raw.prepare("SELECT count(*) n FROM events").get().n, 0);
});

test("feeding pauses in seasons with 0 and repotting waits for spring", () => {
  const f = (fed_on, date) => feedNow({ feed: "30,30,60,0", fed_on }, date);
  assert.deepEqual([f(null, "2027-01-05"), f(null, "2027-03-01"), f("2027-03-01", "2027-03-30"), f("2027-03-01", "2027-03-31"), feedNow({ feed: "" }, "2027-05-01")], [false, true, false, true, false]);
  const r = (date, more) => repotNow({ repot_days: 730, repotted_on: "2025-01-10", ...more }, date);
  assert.deepEqual([r("2027-02-28"), r("2027-03-01"), r("2027-09-01"), r("2027-03-01", { repot_after: "2028-03-01" }), r("2027-03-01", { repotted_on: null })], [false, true, false, false, false]);
});

test("photo check answers are cleaned up", () => {
  const c = parseCheck('```json\n{"is_plant":true,"healthy":false,"seen":"Spots","causes":[{"name":"Mites","likelihood":"Likely","why":"w","action":"a"},{"name":"x"}],"check":"c"}\n```');
  assert.deepEqual(c, { healthy: false, seen: "Spots", causes: [{ name: "Mites", likelihood: "likely", why: "w", action: "a" }], check: "c" });
  assert.equal(parseCheck('{"is_plant":true,"healthy":true,"causes":[]}').healthy, true);
  assert.throws(() => parseCheck('{"is_plant":false}')); assert.throws(() => parseCheck("sorry"));
});

test("friends have their own plants and can't reach anyone else's", async () => {
  const me = (m, p, b) => call(m, p, b), base = { name: "Mine", every_days: 1, last_watered: "2026-12-20" };
  const mine = await me("POST", "plants", base);
  const f = await me("POST", "homes", { name: "Ann" }), g = await me("POST", "homes", { name: "Bob" });
  assert.match(f.code, /^([a-z]+-){4}\d{4}$/);
  const ann = (m, p, b) => call(m, p, b, f.code.toUpperCase().replaceAll("-", " "));
  const hers = await ann("POST", "plants", { ...base, name: "Hers", home: "main", image: "data:image/jpeg;base64,/9j/4AAQ" });
  const s = await ann("GET", "state");
  assert.deepEqual([s.owner, s.plants.map((p) => p.name), s.events.length], [false, ["Hers"], 1]);
  const m = await me("GET", "state");
  assert.deepEqual([m.owner, m.plants.map((p) => p.name), m.events.length], [true, ["Mine"], 1]);
  // Nothing Ann sends touches the owner's plants
  for (const [k, p, b] of [["PUT", "plants/" + mine.id, { name: "x" }], ["POST", "check", { id: mine.id, image: "data:image/jpeg;base64,/9j/" }], ["GET", "homes"], ["POST", "homes", { name: "x" }], ["PUT", "homes/" + g.id], ["DELETE", "homes/" + g.id]]) assert.equal((await ann(k, p, b)).status, 404, k + p);
  await ann("DELETE", "plants/" + mine.id);
  await ann("PUT", "plants", { plants: [{ id: mine.id, last_watered: "2026-12-01" }] });
  await ann("PUT", "settings", { hour: 20, tz: "America/New_York" });
  const { status, ...after } = await me("GET", "state"), { status: _, ...before } = m;
  assert.deepEqual(after, before);
  assert.equal((await ann("GET", "state")).hour, 20);
  // Reminders only mention the household's own plants, at its own time
  const got = [], real = globalThis.fetch, a = phone(), o = phone();
  globalThis.fetch = async (u, r) => { const p = u.endsWith("a") ? a : o; got.push([u.slice(-1), JSON.parse(ece.decrypt(Buffer.from(r.body), { version: "aes128gcm", privateKey: p.dh, authSecret: p.auth.toString("base64url") })).title]); return new Response(null, { status: 201 }); };
  try {
    DB.raw.exec("DELETE FROM subs");
    await ann("POST", "subscribe", { endpoint: "https://push.test/a", keys: a.sub }); await me("POST", "subscribe", { endpoint: "https://push.test/o", keys: o.sub });
    await ann("POST", "test", {}); assert.deepEqual(got.splice(0).map((x) => x[0]), ["a"]);
    await remind({ DB }, new Date("2026-12-30T23:30:00Z")); assert.deepEqual(got.splice(0), []); // 00:30 in Brussels, 18:30 in New York
    await remind({ DB }, new Date("2026-12-31T01:30:00Z")); assert.deepEqual(got.splice(0), [["a", "Hers needs water"]]);
    await remind({ DB }, new Date("2026-12-31T12:00:00Z")); assert.deepEqual(got.splice(0), [["o", "Mine needs water"]]);
  } finally { globalThis.fetch = real; }
  // Photo questions are limited per friend
  DB.raw.exec("UPDATE homes SET photos = 30, photos_on = date('now')");
  assert.equal((await ann("POST", "identify", { image: "data:image/jpeg;base64,/9j/" })).status, 429);
  const { code } = await me("PUT", "homes/" + f.id);
  assert.equal((await ann("GET", "state")).status, 401);
  assert.equal((await call("GET", "state", undefined, code)).plants.length, 1);
  await me("DELETE", "homes/" + f.id); await me("DELETE", "homes/" + g.id);
  assert.equal((await call("GET", "state", undefined, code)).status, 401);
  assert.equal((await me("DELETE", "homes/main")).status, 404);
  assert.deepEqual((await me("GET", "state")).plants.map((p) => p.name), ["Mine"]);
  assert.deepEqual({ ...DB.raw.prepare("SELECT (SELECT count(*) FROM photos) p, (SELECT count(*) FROM events) e, (SELECT count(*) FROM subs) s, (SELECT count(*) FROM settings WHERE key LIKE '%@%') k").get() }, { p: 0, e: 1, s: 1, k: 0 });
  await me("DELETE", "plants/" + mine.id); DB.raw.exec("DELETE FROM subs; DELETE FROM settings");
});

test("test notification works with and without a request body", async (t) => {
  const env = { DB, ACCESS_CODE: "abc" }, p = phone();
    t.mock.method(globalThis, "fetch", async () => ({ status: 201 }));
  await remind(env, new Date("2026-12-30T00:00:00Z"));
  DB.raw.prepare("INSERT INTO subs (endpoint, p256dh, auth) VALUES (?,?,?)").run("https://push.test/a", p.sub.p256dh, p.sub.auth);
  for (const body of [undefined, "{}"]) {
    const r = await worker.fetch(new Request("https://x.test/api/test", { method: "POST", headers: { "x-code": "abc" }, body }), env);
    assert.deepEqual([r.status, await r.json()], [200, { sent: 1 }]);
  }
});

test("local time", () => {
  assert.deepEqual(localNow("Europe/Brussels", new Date("2026-12-30T23:30:00Z")), { date: "2026-12-31", hour: 0 });
});

test("AI answers are parsed and bounded", () => {
  const r = parseIdentity('```json\n{"is_plant":true,"common_name":"Aloe","water_every_days":900}\n```');
  assert.deepEqual([r.name, r.every_days, r.confidence], ["Aloe", 60, "low"]);
  assert.throws(() => parseIdentity('{"is_plant":false}'));
  assert.throws(() => parseIdentity("no idea"));
});

test("reminds once a day at the chosen hour, retries failures, drops expired phones", async (t) => {
  const env = { DB };
  let status = 500; const got = [];
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (u, o) => { got.push({ u, o }); return { status }; });
  const at = (s) => remind(env, new Date(s));
  await at("2026-12-30T00:00:00Z"); // creates the tables
  DB.raw.exec("DELETE FROM subs");
  const p = phone();
  DB.raw.prepare("INSERT INTO subs (endpoint, p256dh, auth) VALUES (?,?,?)").run("https://push.test/a", p.sub.p256dh, p.sub.auth);
  DB.raw.prepare("INSERT INTO plants (id,name,every_days,last_watered) VALUES ('1','Fern',3,'2026-12-27'),('2','Cactus',30,'2026-12-27')").run();
  await at("2026-12-30T07:00:00Z"); assert.equal(got.length, 0);           // 08:00 local: too early
  await at("2026-12-30T08:00:00Z"); assert.equal(got.length, 1);           // 09:00: push service fails
  status = 201;
  assert.equal(await at("2026-12-30T09:00:00Z"), 1);                       // retried
  const msg = JSON.parse(ece.decrypt(Buffer.from(got[1].o.body), { version: "aes128gcm", privateKey: p.dh, authSecret: p.sub.auth }));
  assert.equal(msg.title, "Fern needs water");
  const [, jwt, k] = /^vapid t=(.+), k=(.+)$/.exec(got[1].o.headers.authorization);
  const [h, b, s] = jwt.split("."), pub = Buffer.from(k, "base64url");
  const key = crypto.createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") } });
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${b}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")));
  assert.equal(JSON.parse(Buffer.from(b, "base64url")).aud, "https://push.test");
  await at("2026-12-30T10:00:00Z"); assert.equal(got.length, 2);           // already told today
  const p2 = phone();
  DB.raw.prepare("INSERT INTO subs (endpoint, p256dh, auth) VALUES (?,?,?)").run("https://push.test/b", p2.sub.p256dh, p2.sub.auth);
  await at("2026-12-30T11:00:00Z"); assert.deepEqual([got.length, got[2].u], [3, "https://push.test/b"]); // only the phone not reached yet
  status = 410;
  await at("2026-12-31T08:00:00Z");
  assert.equal(DB.raw.prepare("SELECT count(*) n FROM subs").get().n, 0);
});
