// Whiteout Stats API から SvS のデータを取り、public/data/svs.json に保存する。
// 1回の実行で使う API は最大20回ほど。必要な環境変数: WOS_API_KEY（GitHub の Secrets）
// 王国の番号と日程は public/content/site.json で決める。
import fs from "node:fs/promises";
import path from "node:path";

const BASE = process.env.WOS_API_BASE || "https://api.whiteoutstats.com/v1";
const KEY = process.env.WOS_API_KEY;
const GAP = Number(process.env.WOS_MIN_INTERVAL_MS ?? 1050); // 毎分60回以内
const ROOT = path.resolve(import.meta.dirname, "..");
const FILE = path.join(ROOT, "public", "data", "svs.json");
if (!KEY) { console.error("WOS_API_KEY が設定されていません。Settings > Secrets and variables > Actions に登録してください。"); process.exit(1); }

const site = JSON.parse(await fs.readFile(path.join(ROOT, "public", "content", "site.json"), "utf8"));
const KID = Number(site.kid);
const now = new Date().toISOString();

let last = 0;
async function api(p) {
  for (let i = 0; i < 4; i++) {
    const wait = last + GAP - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    const res = await fetch(BASE + p, { headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json" }, signal: AbortSignal.timeout(60000) });
    if (res.status === 404) return null;
    if (res.ok) return res.json();
    const text = (await res.text().catch(() => "")).slice(0, 160);
    if (res.status === 429 && Number(res.headers.get("X-RateLimit-Remaining-Day") ?? 1) === 0) throw new Error("API の1日の上限に達しました");
    if (i < 3 && (res.status === 429 || res.status >= 500)) { await new Promise((r) => setTimeout(r, res.status === 429 ? 61000 : 5000)); continue; }
    throw new Error(`HTTP ${res.status} ${p} ${text}`);
  }
}
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));
const list = (o, keys) => { if (Array.isArray(o)) return o; for (const k of keys) if (Array.isArray(o?.[k])) return o[k]; return []; };
const kidOf = (v) => Number(v?.kid ?? v) || null; // {kid} のことも数字のこともある
const days = (v) => (Array.isArray(v) ? v : []).map((d) => pick(d, ["day", "name", "state_score", "opponent_score", "begin_ts", "end_ts"]));
const histRows = (h) => list(h, ["svs", "history", "seasons", "items", "rows", "results"]).filter((r) => r && (r.ts || r.date))
  .map((r) => ({ ...pick(r, ["season", "date", "ts", "prep", "castle", "pending", "prep_score", "opponent_prep_score"]), opponent: kidOf(r.opponent), days: days(r.prep_days) }));
const TOTALS = ["prep_won", "prep_lost", "castle_won", "castle_lost", "castle_held"];
const STATE = ["power", "player_count", "active_7d", "troop_power", "hero_total", "chief_gear_power", "chief_charm_power", "pet_power", "research_power", "labyrinth"];

// 強い人の比較に使うランキング（王国ごとの上位100人）
const BOARDS = ["labyrinth", "land_of_heroes", "cave_of_monsters", "charm_mine", "research_center", "gear_forge", "gaia_heart", "chief_gear", "chief_charm", "pet_power", "master_power", "personal_power"];
const DUNGEON = new Set(BOARDS.slice(1, 7)); // 点の万の位はダンジョンの番号なので外す（10488 → 488、表示は score_label の「49-8」）

async function kingdom(kid) {
  const b = await api(`/states/${kid}?include=boards&limit=100`);
  if (!b) throw new Error(`王国 ${kid} が見つかりません`);
  const raw = b.boards ?? b.state?.boards ?? [];
  const boards = Array.isArray(raw) ? raw : Object.entries(raw).map(([key, v]) => ({ key, ...(Array.isArray(v) ? { rows: v } : v) }));
  const rows = (key) => list(boards.find((x) => x.key === key), ["rows", "entries", "items", "ranks"]);
  const people = new Map();
  for (const key of BOARDS) rows(key).forEach((r, i) => {
    if (r.score == null) return;
    const id = String(r.uid ?? r.nick_name), x = people.get(id) ?? { id, n: r.nick_name ?? "", a: r.alliance_abbr ?? "", s: {} };
    x.s[key] = [r.rank ?? i + 1, DUNGEON.has(key) ? r.score % 10000 : r.score, ...(DUNGEON.has(key) && r.score_label ? [r.score_label] : [])];
    people.set(id, x);
  });
  return {
    kid, at: now, state: pick(b.state ?? b, STATE),
    people: [...people.values()],
    alliances: rows("alliance_power").slice(0, 5).map((r) => pick(r, ["abbr", "name", "score", "member_count"])),
  };
}

let out = {};
try { out = JSON.parse(await fs.readFile(FILE, "utf8")) || {}; } catch {}
if (out.kid !== KID) out = {};
out.raw ??= {};
let ok = 0, ng = 0;
// 1つ失敗しても、ほかのデータと前回の値は残す
const part = async (name, fn) => {
  try { const m = await fn(); ok++; console.log(`${name}: ${m ?? "OK"}`); }
  catch (e) { ng++; console.error(`${name}: 失敗 ${e.message}`); }
};

const usage = await api("/usage").catch((e) => { console.error(`使用量: ${e.message}`); return null; });
console.log(`Frosty: ${usage?.frosty ? "はい" : "いいえ"}・残り ${usage?.daily?.remaining ?? "?"} 回`);

await part("過去の結果", async () => {
  const h = await api(`/states/${KID}/svs/history`);
  const rows = histRows(h);
  if (rows.length) { out.history = rows.slice(0, 20); out.totals = pick(h, TOTALS); }
  return `${rows.length} 件`;
});
await part("対戦カード", async () => {
  const m = await api(`/states/${KID}/svs`);
  out.raw.matchup = m ? { season: m.season ?? null, bye: !!m.bye, opponent: kidOf(m.opponent) } : null;
  return m ? `シーズン${m.season}・相手 ${kidOf(m.opponent) ?? "なし"}` : "まだなし";
});
await part("点数", async () => {
  const s = await api(`/states/${KID}/svs/scores`);
  out.raw.live = s ? { ...pick(s, ["season", "score", "opponent_score"]), opponent: kidOf(s.opponent), days: days(s.days), at: now } : null;
  return s ? `シーズン${s.season}` : "まだなし";
});

// API は次の組み合わせが出るまで前回のデータを返し続けるので、終わった回と今回を分ける
const done = new Set((out.history || []).filter((r) => !r.pending && r.season != null).map((r) => Number(r.season)));
const isDone = (s) => s != null && done.has(Number(s));
const { matchup, live } = out.raw;
const card = matchup && !isDone(matchup.season) ? matchup : null;
const liveNow = live && !isDone(live.season) && !(card && Number(live.season) < Number(card.season)) ? live : null;
const pend = (out.history || []).find((r) => r.pending) || null;
// 今の回の準備が始まる月曜（日本時間）。手入力の相手はその回だけ有効
const step = site.cycle_days * 864e5;
let monday = Date.parse(site.first_prep_monday + "T00:00:00Z");
while (monday + 6 * 864e5 - 2 * 3600e3 < Date.now()) monday += step;
const manual = site.manual_opponent?.prep_monday === new Date(monday).toISOString().slice(0, 10) ? Number(site.manual_opponent.kid) || null : null;
const opponent = liveNow?.opponent || card?.opponent || pend?.opponent || manual;
out.current = opponent || card?.bye ? {
  season: liveNow?.season ?? card?.season ?? pend?.season ?? null, opponent: opponent || null, bye: !!card?.bye && !opponent,
  us: liveNow?.score ?? pend?.prep_score ?? null, them: liveNow?.opponent_score ?? pend?.opponent_prep_score ?? null,
  days: liveNow?.days?.length ? liveNow.days : pend?.days ?? [], prep: pend?.prep ?? null, at: liveNow?.at ?? now,
} : null;

if (live) await part("ランキング", async () => {
  const r = { v: 2, season: live.season ?? null, old: !liveNow, at: now, players: {}, alliances: {} };
  // 終わった回は一度取れば変わらない
  if (r.old && out.ranks?.old && out.ranks.v === r.v && out.ranks.season === r.season) return "前回のまま";
  const phases = ["overall", ...live.days.filter((d) => d.begin_ts && d.begin_ts * 1000 <= Date.now()).map((d) => `day_${d.day}`)];
  for (const type of ["players", "alliances"]) for (const phase of phases) {
    const j = await api(`/states/${KID}/svs/ranks?type=${type}&phase=${phase}&scope=state&limit=100`);
    const rows = list(j, ["rows", "ranks", type, "entries", "items"]).filter((x) => x?.score != null && x.rank != null);
    if (rows.length) r[type][phase] = rows.map((x) => pick(x, type === "players" ? ["uid", "rank", "pair_rank", "nick_name", "alliance_abbr", "score"] : ["rank", "pair_rank", "abbr", "name", "score"]));
  }
  if (Object.keys(r.players).length || Object.keys(r.alliances).length) out.ranks = r;
  else if (!r.old) out.ranks = null; // 今回の順位がまだない間、前回のものを今回と見せない
  return `${Object.keys(r.players).length + Object.keys(r.alliances).length} 種類${r.old ? "（前回）" : ""}`;
});
await part(`王国 ${KID}`, async () => { out.us = await kingdom(KID); });
if (opponent && opponent !== KID) await part(`相手 ${opponent}`, async () => {
  const k = await kingdom(opponent);
  const h = await api(`/states/${opponent}/svs/history`);
  out.opp = { ...k, history: histRows(h).filter((r) => !r.pending).slice(0, 8), totals: pick(h, TOTALS) };
});
if (out.opp && out.opp.kid !== opponent) delete out.opp;

if (!ok) { console.error("何も取れなかったので、前回のデータを残します。"); process.exit(1); }
out.kid = KID; out.updated_at = now;
await fs.mkdir(path.dirname(FILE), { recursive: true });
await fs.writeFile(FILE, JSON.stringify(out));

// 終わった回の順位を1回だけ history/ に残す（約4週間に1回コミットされる）
if (out.ranks?.old && out.ranks.season != null) {
  const f = path.join(ROOT, "history", `season-${Number(out.ranks.season)}.json`);
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, JSON.stringify({ result: out.history?.find((r) => Number(r.season) === Number(out.ranks.season)) ?? null, ranks: out.ranks }), { flag: "wx" }).catch((e) => { if (e.code !== "EEXIST") throw e; });
}
if (ng) console.error(`${ng} 件が失敗しました（上の行を見てください）。`);
