import { getStore } from "@netlify/blobs";
const db = getStore({ name: "squareone", consistency: "strong" });
const REGIONS = ["North America","South America","Europe","Africa","Middle East","Asia","Oceania"];
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
const get = (k) => db.get(k, { type: "json" });
const put = (k, v) => db.setJSON(k, v);
const pub = (p) => ({ id: p.id, username: p.username, region: p.region, elo: p.elo });
const rid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);

async function auth(b) {
  const p = b.id && (await get("p:" + b.id));
  return p && p.token === b.token ? p : null;
}
function view(g) {
  return { id: g.id, white: g.white, black: g.black, time: g.time, moves: g.moves, wMs: g.wMs, bMs: g.bMs,
    lastTs: g.lastTs, result: g.result, reason: g.reason, elo: g.elo, serverNow: Date.now() };
}
// Standard Elo, K=32
function eloChange(a, b, score) { return Math.round(32 * (score - 1 / (1 + 10 ** ((b - a) / 400)))); }

async function finish(id, result, reason) {
  const r = await db.getWithMetadata("g:" + id, { type: "json" });
  const g = r && r.data;
  if (!g || g.result) return g;
  g.result = result; g.reason = reason;
  const w = await get("p:" + g.white.id), bl = await get("p:" + g.black.id);
  const s = result === "1-0" ? 1 : result === "0-1" ? 0 : 0.5;
  const dw = eloChange(w.elo, bl.elo, s), db_ = eloChange(bl.elo, w.elo, 1 - s);
  g.elo = { w: dw, b: db_ };
  const res = await db.setJSON("g:" + id, g, { onlyIfMatch: r.etag }); // only one finisher wins
  if (res && res.modified === false) return get("g:" + id);
  for (const [p, d, sc] of [[w, dw, s], [bl, db_, 1 - s]]) {
    p.elo = Math.max(100, p.elo + d);
    sc === 1 ? p.w++ : sc === 0 ? p.l++ : p.d++;
    await put("p:" + p.id, p);
    await db.delete("active:" + p.id);
  }
  return g;
}
// Lazily apply a flag-fall whenever anyone reads the game
async function checkFlag(g) {
  if (g.result || g.moves.length < 2) return g; // clocks start after both sides have moved
  const w = g.moves.length % 2 === 0, left = (w ? g.wMs : g.bMs) - (Date.now() - g.lastTs);
  return left <= 0 ? finish(g.id, w ? "0-1" : "1-0", "timeout") : g;
}

export default async (req) => {
  const path = new URL(req.url).pathname.replace(/^\/api\//, "");
  const b = await req.json().catch(() => ({}));

  if (path === "register") {
    const name = String(b.username || "").trim();
    if (!/^[A-Za-z0-9_-]{3,16}$/.test(name)) return J({ error: "Username: 3-16 letters, numbers, _ or -" }, 400);
    if (!REGIONS.includes(b.region)) return J({ error: "Pick a region" }, 400);
    const id = rid(), token = rid() + rid();
    const claim = await db.setJSON("name:" + name.toLowerCase(), { id }, { onlyIfNew: true });
    if (claim && claim.modified === false) return J({ error: "That username is taken" }, 409);
    const p = { id, token, username: name, region: b.region, elo: 1200, w: 0, l: 0, d: 0 };
    await put("p:" + id, p);
    return J({ token, me: { ...pub(p), w: 0, l: 0, d: 0 } });
  }

  const me = await auth(b);
  if (!me) return J({ error: "auth" }, 401);

  if (path === "me") return J({ me: { ...pub(me), w: me.w, l: me.l, d: me.d } });

  if (path === "seek") {
    const time = Math.round(Number(b.time));
    if (!(time >= 15 && time <= 36000)) return J({ error: "Time must be 15 seconds to 10 hours" }, 400);
    if (await get("active:" + me.id)) return J({ error: "You already have a game in progress" }, 409);
    const { blobs } = await db.list({ prefix: `seek:${time}:` });
    const now = Date.now(), cands = [];
    for (const { key } of blobs) {
      const s = await get(key);
      if (!s || s.id === me.id) continue;
      if (now - s.hb > 8000) { await db.delete(key); continue; } // ghost seeker
      cands.push({ key, s });
    }
    cands.sort((a, c) => Math.abs(a.s.elo - me.elo) - Math.abs(c.s.elo - me.elo));
    for (const { key, s } of cands) {
      const claim = await db.setJSON(`claim:${s.id}:${s.t0}`, 1, { onlyIfNew: true });
      if (claim && claim.modified === false) continue; // someone else got them
      const opp = await get("p:" + s.id);
      const [white, black] = Math.random() < 0.5 ? [me, opp] : [opp, me];
      const g = { id: rid(), white: pub(white), black: pub(black), time, moves: [], wMs: time * 1000, bMs: time * 1000, lastTs: now, result: null };
      await put("g:" + g.id, g);
      await put("active:" + me.id, g.id); await put("active:" + opp.id, g.id);
      await db.delete(key); await db.delete("seeking:" + opp.id);
      return J({ gameId: g.id });
    }
    await put(`seek:${time}:${me.id}`, { id: me.id, elo: me.elo, t0: now, hb: now });
    await put("seeking:" + me.id, { key: `seek:${time}:${me.id}` });
    return J({ waiting: true });
  }

  if (path === "cancel") {
    const s = await get("seeking:" + me.id);
    if (s) { await db.delete(s.key); await db.delete("seeking:" + me.id); }
    return J({ ok: true });
  }

  if (path === "poll") {
    const gid = await get("active:" + me.id) || b.gameId;
    if (!gid) {
      const s = await get("seeking:" + me.id), k = s && (await get(s.key));
      if (k) { k.hb = Date.now(); await put(s.key, k); } // heartbeat
      return J({ seeking: !!k });
    }
    const g = await get("g:" + gid);
    return g && (g.white.id === me.id || g.black.id === me.id) ? J({ game: view(await checkFlag(g)) }) : J({ error: "no game" }, 404);
  }

  if (path === "move" || path === "resign") {
    let g = await get("g:" + b.gameId);
    if (!g || g.result) return J({ game: g && view(g) });
    const isW = g.white.id === me.id;
    if (!isW && g.black.id !== me.id) return J({ error: "not your game" }, 403);
    if (path === "resign") return J({ game: view(await finish(g.id, isW ? "0-1" : "1-0", "resignation")) });
    g = await checkFlag(g);
    if (g.result) return J({ game: view(g) });
    const whiteToMove = g.moves.length % 2 === 0;
    if (whiteToMove !== isW || b.ply !== g.moves.length || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(b.uci)) return J({ game: view(g) });
    const now = Date.now();
    if (g.moves.length >= 2) { // both sides' clocks run from move 2 on
      if (isW) g.wMs -= now - g.lastTs; else g.bMs -= now - g.lastTs;
    }
    g.moves.push(b.uci); g.lastTs = now;
    await put("g:" + g.id, g);
    if (["1-0", "0-1", "1/2-1/2"].includes(b.result)) g = await finish(g.id, b.result, b.reason || "game over");
    return J({ game: view(g) });
  }
  return J({ error: "not found" }, 404);
};
export const config = { path: "/api/*" };
