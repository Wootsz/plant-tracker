import html from "./index.html";
import { sendPush, newVapidKeys } from "./push.js";
import { iconPng } from "./icon.js";

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const PROMPT = `Identify the plant in this photo for a houseplant watering app.
Reply with only JSON: {"is_plant":bool,"common_name":string,"scientific_name":string,"confidence":"high"|"medium"|"low","water_every_days":int,"tip":string}
water_every_days: typical days between waterings for this species indoors in a pot. tip: one short sentence on light or how to tell it needs water.`;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS plants (id TEXT PRIMARY KEY, name TEXT NOT NULL, species TEXT NOT NULL DEFAULT '', room TEXT NOT NULL DEFAULT '', tip TEXT NOT NULL DEFAULT '', every_days INTEGER NOT NULL, last_watered TEXT NOT NULL, snoozed_until TEXT, photo TEXT, seasons TEXT, feed TEXT, fed_on TEXT, repot_days INTEGER, repotted_on TEXT, repot_after TEXT, home TEXT NOT NULL DEFAULT 'main')`,
  `CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, data BLOB NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, notified TEXT, home TEXT NOT NULL DEFAULT 'main')`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // Friends with their own plants. The owner's household is "main" and uses the ACCESS_CODE secret.
  `CREATE TABLE IF NOT EXISTS homes (id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, photos_on TEXT, photos INTEGER NOT NULL DEFAULT 0)`,
  // What happened when. kind is water, snooze, feed or repot.
  `CREATE TABLE IF NOT EXISTS events (plant TEXT NOT NULL, kind TEXT NOT NULL, date TEXT NOT NULL, PRIMARY KEY (plant, kind, date)) WITHOUT ROWID`,
  `INSERT OR IGNORE INTO events SELECT id, 'water', last_watered FROM plants`, // plants from before the history existed
];
// Columns added after the first release.
const ADDED = { plants: { seasons: "TEXT", feed: "TEXT", fed_on: "TEXT", repot_days: "INTEGER", repotted_on: "TEXT", repot_after: "TEXT", home: "TEXT NOT NULL DEFAULT 'main'" }, subs: { notified: "TEXT", home: "TEXT NOT NULL DEFAULT 'main'" } };
async function prepare(db) {
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  for (const [table, columns] of Object.entries(ADDED)) {
    const { results } = await db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all();
    for (const [name, type] of Object.entries(columns)) if (!results.some((c) => c.name === name))
      await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run().catch((e) => { if (!/duplicate column/i.test(e.message)) throw e; });
  }
}
let ready;
const init = (db) => (ready ??= prepare(db).catch((e) => { ready = null; throw e; }));

const SW = `
const C = "plants-2";
self.addEventListener("install", (e) => e.waitUntil(caches.open(C).then((c) => c.add("/")).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((n) => n !== C).map((n) => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  if (u.pathname.startsWith("/photo/")) {
    e.respondWith(caches.open(C).then(async (c) => (await c.match(e.request)) || fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; })));
  } else if (e.request.mode === "navigate" && u.pathname === "/") {
    e.respondWith(fetch(e.request).then(async (r) => {
      if (!r.ok) return (await caches.match("/")) || r;
      const k = r.clone(); e.waitUntil(caches.open(C).then((c) => c.put("/", k))); return r;
    }).catch(() => caches.match("/")));
  }
});
self.addEventListener("push", (e) => {
  const d = e.data ? e.data.json() : { title: "Plants", body: "Time to check your plants" };
  e.waitUntil(self.registration.showNotification(d.title, { body: d.body, icon: "/icon-192.png", tag: "watering", renotify: true }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((w) => (w[0] ? w[0].focus().catch(() => self.clients.openWindow("/")) : self.clients.openWindow("/"))));
});`;

const MANIFEST = {
  name: "Plants", short_name: "Plants", id: "/", start_url: "/", display: "standalone",
  background_color: "#eaf0ea", theme_color: "#eaf0ea",
  icons: [192, 512].map((s) => ({ src: `/icon-${s}.png`, sizes: `${s}x${s}`, type: "image/png", purpose: "any maskable" })),
};

class Bad extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

const DAY = 864e5;
const isDate = (s) => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
const addDays = (d, n) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
// seasons is "spring,summer,autumn,winter" in days. A plant is due on the first day that enough
// days have passed for the season of that day, so a long winter gap doesn't run on into spring.
const seasonDays = (seasons, date) => +seasons.split(",")[Math.floor(((+date.slice(5, 7) + 9) % 12) / 3)];
export const dueDate = (p) => {
  let n = p.every_days;
  if (p.seasons) for (n = 1; n < seasonDays(p.seasons, addDays(p.last_watered, n)); ) n++;
  const due = addDays(p.last_watered, n);
  return p.snoozed_until && p.snoozed_until > due ? p.snoozed_until : due;
};
// feed is like seasons, with 0 for seasons without feeding. Repotting is best in spring or summer.
const daysSince = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
export const feedNow = (p, date) => {
  const n = p.feed ? seasonDays(p.feed, date) : 0;
  return n > 0 && (!p.fed_on || daysSince(p.fed_on, date) >= n);
};
export const repotNow = (p, date) => !!p.repot_days && !!p.repotted_on && +date.slice(5, 7) >= 3 && +date.slice(5, 7) <= 8
  && daysSince(p.repotted_on, date) >= p.repot_days && !(p.repot_after > date);
export function localNow(tz, now = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour };
}

// Each household has its own reminder time and time zone; the other settings are shared.
const own = (key, home) => (home === "main" ? key : `${key}@${home}`);
const allSettings = async (db) => Object.fromEntries((await db.prepare("SELECT key, value FROM settings").all()).results.map((r) => [r.key, r.value]));
const settingsOf = (all, home) => ({ tz: all[own("tz", home)] || "Europe/Brussels", hour: +(all[own("hour", home)] ?? 9) });
const setSetting = (db, k, v) =>
  db.prepare("INSERT INTO settings VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2").bind(k, String(v)).run();

async function vapid(db) {
  // INSERT OR IGNORE then read back, so concurrent first calls agree on one key pair.
  const read = () => db.prepare("SELECT value FROM settings WHERE key = 'vapid'").first("value");
  let v = await read();
  if (!v) {
    await db.prepare("INSERT OR IGNORE INTO settings VALUES ('vapid', ?)").bind(JSON.stringify(await newVapidKeys())).run();
    v = await read();
  }
  return JSON.parse(v);
}

// Returns the phones that were reached; forgets phones whose subscription has expired.
async function push(env, subs, origin, payload) {
  const keys = await vapid(env.DB);
  const ok = await Promise.all(subs.map(async (s) => {
    try {
      const status = await sendPush(s, payload, keys, origin);
      if (status === 404 || status === 410) await env.DB.prepare("DELETE FROM subs WHERE endpoint = ?").bind(s.endpoint).run();
      else if (status >= 300) console.error("push rejected", status);
      return status < 300 && s.endpoint;
    } catch (e) { console.error("push failed", e); return false; }
  }));
  return ok.filter(Boolean);
}

const MAX_PHONES = 3; // per run, because of the free plan's CPU limit; the next run does the rest
export async function remind(env, now = new Date()) {
  await init(env.DB);
  const [all, subs, plants] = await Promise.all([allSettings(env.DB),
    env.DB.prepare("SELECT * FROM subs ORDER BY random()").all(), env.DB.prepare("SELECT * FROM plants ORDER BY name").all()]);
  let room = MAX_PHONES;
  const jobs = [];
  for (const home of new Set(subs.results.map((s) => s.home))) {
    const s = settingsOf(all, home), { date, hour } = localNow(s.tz, now);
    if (hour < s.hour) continue;
    // Tracked per phone, so one that couldn't be reached is tried again next time.
    const due = plants.results.filter((p) => p.home === home && dueDate(p) <= date);
    const phones = due.length ? subs.results.filter((x) => x.home === home && x.notified !== date).slice(0, room) : [];
    room -= phones.length;
    if (phones.length) jobs.push(remindHome(env, phones, due, date, all.origin || "https://example.com"));
  }
  return (await Promise.all(jobs)).reduce((a, b) => a + b, 0);
}
async function remindHome(env, subs, due, date, origin) {
  const one = due.length === 1;
  const list = (l) => (l.length > 4 ? `${l.slice(0, 3).map((p) => p.name).join(", ")} and ${l.length - 3} more` : l.map((p) => p.name).join(", "));
  const feed = due.filter((p) => feedNow(p, date)), repot = due.filter((p) => repotNow(p, date));
  const reached = await push(env, subs, origin, {
    title: one ? `${due[0].name} needs water` : `${due.length} plants need water`,
    body: one ? `Check the soil and give it a drink.${feed.length ? " It's time to feed it too." : ""}${repot.length ? " It may also need a bigger pot." : ""}`
      : `${list(due)}.${feed.length ? ` Feed too: ${list(feed)}.` : ""}${repot.length ? ` Repot: ${list(repot)}.` : ""}`,
  });
  if (reached.length) await env.DB.batch(reached.map((e) => env.DB.prepare("UPDATE subs SET notified = ? WHERE endpoint = ?").bind(date, e)));
  return reached.length;
}

// Photos are stored as base64 text and decoded natively: the free plan allows little CPU time per request.
function checkImage(dataUrl) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || "");
  if (!m || m[1].length > 1_200_000) throw new Bad("That photo could not be read. Try another one.");
  return m[1];
}

const text = (v, max) => String(v ?? "").trim().slice(0, max);
function readPlant(b) {
  const p = { name: text(b.name, 60), species: text(b.species, 100), room: text(b.room, 40), tip: text(b.tip, 300),
    every_days: Math.round(+b.every_days), last_watered: b.last_watered, snoozed_until: b.snoozed_until || null,
    seasons: /^([1-9]\d?,){3}[1-9]\d?$/.test(b.seasons || "") ? b.seasons : null,
    feed: b.feed === "" || /^(\d{1,3},){3}\d{1,3}$/.test(b.feed ?? "") ? b.feed : null, fed_on: b.fed_on || null,
    repot_days: b.repot_days == null ? null : Math.min(9999, Math.max(0, Math.round(+b.repot_days) || 0)), repotted_on: b.repotted_on || null, repot_after: b.repot_after || null };
  if (!p.name) throw new Bad("Give your plant a name.");
  if (!(p.every_days >= 1 && p.every_days <= 365)) throw new Bad("Days between waterings must be 1 to 365.");
  if (!isDate(p.last_watered) || ["snoozed_until", "fed_on", "repotted_on", "repot_after"].some((k) => p[k] && !isDate(p[k]))) throw new Bad("Pick a valid date.");
  return p;
}

// Keeps the history in step with a change. The newest entry always equals the plant's own date, so
// putting back an earlier date (Undo, or a correction) removes the entries after it.
const LOGGED = { last_watered: "water", fed_on: "feed", repotted_on: "repot" };
function logChange(db, id, set, sent, old) {
  const out = [];
  for (const [field, kind] of Object.entries(LOGGED)) if (field in set) {
    out.push(db.prepare("DELETE FROM events WHERE plant = ? AND kind = ? AND date > ?").bind(id, kind, set[field] || ""));
    if (set[field]) out.push(db.prepare("INSERT OR IGNORE INTO events VALUES (?, ?, ?)").bind(id, kind, set[field]));
  }
  if (Object.keys(sent).join() === "snoozed_until") { // postponed, or a postponement undone
    if (old.snoozed_until > (set.snoozed_until || "")) out.push(db.prepare("DELETE FROM events WHERE plant = ? AND kind = 'snooze' AND date = ?").bind(id, addDays(old.snoozed_until, -1)));
    if (set.snoozed_until) out.push(db.prepare("INSERT OR IGNORE INTO events VALUES (?, 'snooze', ?)").bind(id, addDays(set.snoozed_until, -1)));
  }
  return out;
}

async function askAboutPhoto(env, prompt, image, max_tokens, failed) {
  checkImage(image);
  let r;
  try {
    r = await env.AI.run(MODEL, {
      messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: image } }] }],
      max_tokens, chat_template_kwargs: { enable_thinking: false },
    });
  } catch (e) {
    console.error("photo question failed", e);
    throw new Bad(failed, 502);
  }
  return r?.choices?.[0]?.message?.content ?? r?.response ?? "";
}
const parseJson = (raw) => { try { return JSON.parse(/\{[\s\S]*\}/.exec(raw)[0]) || {}; } catch { return {}; } };
export function parseIdentity(raw) {
  const j = parseJson(raw);
  if (!j.is_plant || j.is_plant === "false" || !j.common_name) throw new Bad("No plant recognised in this photo. You can fill in the details yourself.", 422);
  return { name: text(j.common_name, 60), species: text(j.scientific_name, 100), tip: text(j.tip, 300),
    confidence: /^(high|medium)$/i.test(j.confidence) ? j.confidence.toLowerCase() : "low",
    every_days: Math.min(60, Math.max(1, parseInt(j.water_every_days) || 7)) };
}

const CHECK = (facts) => `You are a careful plant doctor. Look at this photo of a plant that may have a problem.
What the owner's app knows: ${facts}
First describe what is really visible. Then give the most likely causes, most likely first, and only causes that fit what you see.
Use this guide:
- Only the tips or edges brown and crispy: dry air, uneven watering, or salts from tap water or plant food.
- Whole lower leaves yellow: too much water, too little light, or, if it is only a few of the oldest leaves, normal ageing. Not dry air.
- Limp or drooping: soil too dry, or roots damaged by soil that stays wet.
- Yellow between green veins on new leaves: iron shortage, often from hard water.
- Mottled yellow patches or curled, crinkled new leaves: a virus or sap-sucking pests.
- Orange or rust-coloured spots: rust fungus. Dark spots, often with a yellow edge: leaf spot from a fungus or bacteria.
- Fine pale specks or webs: spider mites. White fluff: mealybugs. White powder in patches: mildew.
- Bleached or tan patches on the side facing the sun: sunburn. Long, thin or sparse growth: too little light.
Bright shine from a camera flash, light shining through a leaf, dust, natural leaf patterns and a few old or slightly damaged leaves are normal. If that is all you see, set healthy to true and give no causes.
Use "likely" for at most one cause, and only when the sign is clear. Never repeat a cause in other words.
Advice: check the soil with a finger before changing the watering. Don't suggest plant food from October to February. Don't suggest misting or pebble trays, because they hardly help; suggest a humidifier or a spot away from the radiator.
Reply with only JSON: {"is_plant":bool,"healthy":bool,"seen":string,"causes":[{"name":string,"likelihood":"likely"|"possible"|"unlikely","why":string,"action":string}],"check":string}
At most 3 causes. seen: one sentence. name: a few plain words. why: one short sentence naming the visible sign. action: one or two short, concrete steps for someone at home, without brand names. check: one thing to look at to be more certain. Use plain English and metric units.`;
export function parseCheck(raw) {
  const j = parseJson(raw), no = (v) => !v || v === "false";
  if (no(j.is_plant)) throw new Bad("No plant recognised in this photo. Try a sharp close-up of the leaf in daylight.", 422);
  const causes = (Array.isArray(j.causes) ? j.causes : []).filter((c) => c?.name && c.action).slice(0, 3)
    .map((c) => ({ name: text(c.name, 80), likelihood: /^(likely|unlikely)$/i.test(c.likelihood) ? c.likelihood.toLowerCase() : "possible", why: text(c.why, 300), action: text(c.action, 400) }));
  if (!causes.length && no(j.healthy)) throw new Bad("That didn't work. Try again with another photo.", 502);
  return { healthy: !causes.length, seen: text(j.seen, 300), causes, check: text(j.check, 300) };
}
async function checkPlant(db, env, home, { id, image, note }) {
  const p = await db.prepare("SELECT * FROM plants WHERE id = ? AND home = ?").bind(id ?? "", home).first();
  if (!p) throw new Bad("This plant no longer exists.", 404);
  const { date } = localNow(settingsOf(await allSettings(db), home).tz);
  const month = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(date));
  const facts = [`the plant is called ${p.name}${p.species ? ` (${p.species})` : ""}`, "it is a potted plant indoors", `it is ${month}`, `last watered ${daysSince(p.last_watered, date)} days ago`,
    `usually watered every ${p.seasons ? seasonDays(p.seasons, date) : p.every_days} days`, p.repotted_on && `last repotted ${p.repotted_on}`, text(note, 300) && `the owner says: "${text(note, 300)}"`].filter(Boolean).join("; ");
  return parseCheck(await askAboutPhoto(env, CHECK(facts), image, 900, "The photo check is unavailable right now. Try again later."));
}

const plainCode = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
// Returns the id of the household the code belongs to.
async function homeOf(req, env) {
  const code = plainCode(req.headers.get("x-code") || ""), owner = plainCode(env.ACCESS_CODE || "");
  if (!code || !owner) return null;
  const h = (s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([h(code), h(owner)]);
  if (crypto.subtle.timingSafeEqual(a, b)) return "main";
  await init(env.DB);
  return env.DB.prepare("SELECT id FROM homes WHERE replace(code, '-', '') = ?").bind(code).first("id");
}
const WORDS = "acorn alder amber apple aspen aster basil beech berry birch bloom bramble brook cedar cherry clover coral cosmos cress daisy dahlia dune elder ember fennel fern field fig forest garden ginger grape hazel heather holly iris ivy jasmine juniper kelp laurel lavender lemon lilac lily linden lotus maple meadow mint moss myrtle nettle oak olive orchid peach pear pepper pine plum poppy quince river rose sage spruce thyme tulip violet walnut willow".split(" ");
function newCode() {
  const pick = (n) => { const max = 2 ** 32 - (2 ** 32 % n); let x; do [x] = crypto.getRandomValues(new Uint32Array(1)); while (x >= max); return x % n; };
  return [...Array.from({ length: 4 }, () => WORDS[pick(WORDS.length)]), String(1000 + pick(9000))].join("-");
}
// All photo questions share one free daily allowance, so friends get a limit each.
const MAX_PHOTOS = 30, MAX_PLANTS = 100;
async function countPhoto(db, home) {
  if (home === "main") return;
  const day = new Date().toISOString().slice(0, 10);
  const n = await db.prepare("UPDATE homes SET photos = CASE WHEN photos_on = ?1 THEN photos + 1 ELSE 1 END, photos_on = ?1 WHERE id = ?2 RETURNING photos").bind(day, home).first("photos");
  if (n > MAX_PHOTOS) throw new Bad("That's enough photos for today. Try again tomorrow, or fill in the details yourself.", 429);
}

async function readBody(req) {
  let b;
  try { b = JSON.parse((await req.text()) || "{}"); } catch {}
  if (!b || typeof b !== "object") throw new Bad("Bad request");
  return b;
}

async function api(req, env, url) {
  const home = await homeOf(req, env); // every query below must stay within this household
  if (!home) throw new Bad("That code is not right.", 401);
  await init(env.DB);
  const db = env.DB;
  const [, , kind, id] = url.pathname.split("/");
  const route = `${req.method} ${kind}${id ? "/:id" : ""}`;
  const body = req.method === "POST" || req.method === "PUT" ? await readBody(req) : {};

  if (kind === "homes" && home !== "main") throw new Bad("Not found", 404);

  switch (route) {
    case "GET homes":
      return { homes: (await db.prepare("SELECT id, name, code, (SELECT count(*) FROM plants WHERE home = homes.id) AS plants FROM homes ORDER BY name").all()).results };
    case "POST homes": {
      const h = { id: crypto.randomUUID(), name: text(body.name, 40), code: newCode() };
      if (!h.name) throw new Bad("Fill in a name.");
      if ((await db.prepare("SELECT count(*) AS n FROM homes").first("n")) >= 20) throw new Bad("You can share with at most 20 friends.");
      await db.prepare("INSERT INTO homes (id, name, code) VALUES (?, ?, ?)").bind(h.id, h.name, h.code).run();
      return { ...h, plants: 0 };
    }
    case "PUT homes/:id": { // a new code; the old one stops working
      const code = newCode();
      if (!(await db.prepare("UPDATE homes SET code = ? WHERE id = ? RETURNING id").bind(code, id).first())) throw new Bad("This friend was already removed.", 404);
      return { code };
    }
    case "DELETE homes/:id":
      if (id === "main") throw new Bad("Not found", 404);
      await db.batch([
        db.prepare("DELETE FROM homes WHERE id = ?").bind(id),
        db.prepare("DELETE FROM photos WHERE id IN (SELECT photo FROM plants WHERE home = ?)").bind(id),
        db.prepare("DELETE FROM events WHERE plant IN (SELECT id FROM plants WHERE home = ?)").bind(id),
        db.prepare("DELETE FROM plants WHERE home = ?").bind(id),
        db.prepare("DELETE FROM subs WHERE home = ?").bind(id),
        db.prepare("DELETE FROM settings WHERE key IN (?, ?)").bind(own("hour", id), own("tz", id)),
      ]);
      return {};
    case "GET state": {
      const [plants, events, s, keys] = await Promise.all([db.prepare("SELECT * FROM plants WHERE home = ?").bind(home).all(),
        db.prepare("SELECT plant, kind, date FROM events WHERE plant IN (SELECT id FROM plants WHERE home = ?) AND (date > ? OR kind = 'repot') ORDER BY date").bind(home, addDays(new Date().toISOString().slice(0, 10), -400)).all(), allSettings(db), vapid(db)]);
      return { plants: plants.results, events: events.results.map((e) => [e.plant, e.kind, e.date]), hour: settingsOf(s, home).hour, vapid: keys.publicKey, owner: home === "main" };
    }
    case "POST identify":
      checkImage(body.image);
      await countPhoto(db, home);
      return parseIdentity(await askAboutPhoto(env, PROMPT, body.image, 500, "Plant recognition is unavailable right now. You can fill in the details yourself."));
    case "POST check":
      checkImage(body.image);
      await countPhoto(db, home);
      return checkPlant(db, env, home, body);
    case "PUT plants": {
      // Waters many plants at once (or undoes it), in few queries: the free plan allows 50 per request.
      const list = (Array.isArray(body.plants) ? body.plants : []).map((p) => ({ id: String(p?.id), last_watered: p?.last_watered, snoozed_until: p?.snoozed_until || null }));
      if (!list.length || list.length > 500 || list.some((p) => !isDate(p.last_watered) || (p.snoozed_until && !isDate(p.snoozed_until)))) throw new Bad("Bad request");
      const json = JSON.stringify(list), rows = "(SELECT value->>'id' AS i, value->>'last_watered' AS w, value->>'snoozed_until' AS s FROM json_each(?))";
      await db.batch([
        db.prepare(`UPDATE plants SET last_watered = w, snoozed_until = s FROM ${rows} WHERE id = i AND home = ?`).bind(json, home),
        db.prepare(`DELETE FROM events WHERE kind = 'water' AND EXISTS (SELECT 1 FROM ${rows} WHERE i = plant AND date > w) AND plant IN (SELECT id FROM plants WHERE home = ?)`).bind(json, home),
        db.prepare(`INSERT OR IGNORE INTO events SELECT id, 'water', w FROM ${rows} JOIN plants ON id = i WHERE home = ?`).bind(json, home),
      ]);
      return {};
    }
    case "POST plants":
    case "PUT plants/:id": {
      // A PUT changes only the fields it sends, so two phones don't undo each other's changes.
      const old = id && (await db.prepare("SELECT * FROM plants WHERE id = ? AND home = ?").bind(id, home).first());
      if (id && !old) throw new Bad("This plant no longer exists.", 404);
      if (!id && home !== "main" && (await db.prepare("SELECT count(*) AS n FROM plants WHERE home = ?").bind(home).first("n")) >= MAX_PLANTS) throw new Bad(`You can add up to ${MAX_PLANTS} plants.`);
      const p = readPlant({ ...old, ...body });
      const pid = id || crypto.randomUUID();
      const set = Object.fromEntries(Object.entries(p).filter(([k]) => !id || k in body));
      const batch = [];
      if (body.image) {
        const data = checkImage(body.image);
        set.photo = crypto.randomUUID();
        if (id) batch.push(db.prepare("DELETE FROM photos WHERE id = (SELECT photo FROM plants WHERE id = ?)").bind(id));
        batch.push(db.prepare("INSERT INTO photos VALUES (?, ?)").bind(set.photo, data));
      }
      const keys = Object.keys(set), values = Object.values(set); // names come from readPlant, never from the request
      if (!id) batch.push(db.prepare(`INSERT INTO plants (id, home, ${keys}) VALUES (?,?${",?".repeat(keys.length)})`).bind(pid, home, ...values));
      else if (keys.length) batch.push(db.prepare(`UPDATE plants SET ${keys.map((k) => k + " = ?")} WHERE id = ?`).bind(...values, id));
      batch.push(...logChange(db, pid, set, body, old));
      if (batch.length) await db.batch(batch);
      return { ...old, ...set, id: pid, photo: set.photo ?? old?.photo ?? null };
    }
    case "DELETE plants/:id":
      if (!(await db.prepare("SELECT 1 AS x FROM plants WHERE id = ? AND home = ?").bind(id, home).first())) return {};
      await db.batch([
        db.prepare("DELETE FROM photos WHERE id = (SELECT photo FROM plants WHERE id = ?)").bind(id),
        db.prepare("DELETE FROM plants WHERE id = ?").bind(id),
        db.prepare("DELETE FROM events WHERE plant = ?").bind(id),
      ]);
      return {};
    case "PUT settings": {
      const { hour, tz } = body;
      if (hour !== undefined && !(Number.isInteger(hour) && hour >= 0 && hour <= 23)) throw new Bad("Pick a valid time.");
      try { if (typeof tz !== "string") throw 0; localNow(tz); } catch { throw new Bad("Unknown time zone."); }
      await Promise.all([hour !== undefined && setSetting(db, own("hour", home), hour), setSetting(db, own("tz", home), tz), setSetting(db, "origin", url.origin)]);
      return {};
    }
    case "POST subscribe": {
      const { endpoint, keys } = body;
      if (!/^https:\/\//.test(endpoint || "") || typeof keys?.p256dh !== "string" || typeof keys.auth !== "string") throw new Bad("This phone could not be registered.");
      await db.prepare("INSERT INTO subs (endpoint, p256dh, auth, home) VALUES (?1,?2,?3,?4) ON CONFLICT(endpoint) DO UPDATE SET p256dh = ?2, auth = ?3, home = ?4").bind(endpoint, keys.p256dh, keys.auth, home).run();
      return {};
    }
    case "POST test": {
      // Only to the phone that asked, so the result says something about that phone.
      const { results } = await db.prepare("SELECT * FROM subs WHERE home = ?2 AND (endpoint = ?1 OR ?1 IS NULL)").bind(body.endpoint ?? null, home).all();
      const { length: sent } = await push(env, results, url.origin, { title: "Reminders are on", body: "You'll hear from your plants here." });
      if (!sent) throw new Bad("The test could not be delivered. Turn reminders on again.", 502);
      return { sent };
    }
  }
  throw new Bad("Not found", 404);
}

const fromBase64 = (s) => Uint8Array.fromBase64?.(s) ?? Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const file = (body, type, cache = "no-cache") => new Response(body, { headers: { "content-type": type, "cache-control": cache, "x-content-type-options": "nosniff" } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path.startsWith("/api/")) return Response.json(await api(req, env, url), { headers: { "cache-control": "no-store" } });
      if (path === "/") {
        const r = file(html, "text/html; charset=utf-8");
        r.headers.set("content-security-policy", "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' blob: data:; worker-src 'self'; connect-src 'self' https://raw.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'");
        r.headers.set("referrer-policy", "no-referrer");
        return r;
      }
      if (path === "/sw.js") return file(SW, "text/javascript");
      if (path === "/manifest.json") return file(JSON.stringify(MANIFEST), "application/manifest+json");
      const icon = /^\/icon-(180|192|512)\.png$/.exec(path);
      if (icon) return file(await iconPng(+icon[1]), "image/png", "public, max-age=604800");
      // Photo ids are random, so only someone who can see the plant list knows them.
      const ph = /^\/photo\/([0-9a-f-]{36})$/.exec(path);
      if (ph) {
        await init(env.DB);
        const data = await env.DB.prepare("SELECT data FROM photos WHERE id = ?").bind(ph[1]).first("data");
        if (data) return file(typeof data === "string" ? fromBase64(data) : new Uint8Array(data), "image/jpeg", "private, max-age=31536000, immutable");
      }
      return new Response("Not found", { status: 404 });
    } catch (e) {
      if (!(e instanceof Bad)) console.error(e);
      return Response.json({ error: e instanceof Bad ? e.message : "Something went wrong. Try again." }, { status: e.status || 500 });
    }
  },
  async scheduled(_event, env) { await remind(env); },
};
