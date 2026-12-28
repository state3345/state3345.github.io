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
    const res = await fetch(BASE + p, { headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json" }, signal: AbortSignal.timeout(150000) });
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
const STATE = ["power", "player_count", "active_7d", "troop_power", "hero_total", "chief_gear_power", "chief_charm_power", "pet_power", "research_power", "labyrinth", "hero_equip", "hero_no_equip", "master_power"];

// 強い人の比較に使うランキング（王国ごとの上位100人）
const BOARDS = ["labyrinth", "land_of_heroes", "cave_of_monsters", "charm_mine", "research_center", "gear_forge", "gaia_heart", "hero_equip", "hero_no_equip", "chief_gear", "chief_charm", "pet_power", "master_power", "research_power", "troop_power", "personal_power"];
const DUNGEON = new Set(BOARDS.slice(1, 7)); // 点の万の位はダンジョンの番号なので外す（10488 → 488、表示は score_label の「49-8」）

async function kingdom(kid) {
  const b = await api(`/states/${kid}?include=boards&limit=100`);
  if (!b) throw new Error(`王国 ${kid} が見つかりません`);
  const raw = b.boards ?? b.state?.boards ?? [];
  const boards = Array.isArray(raw) ? raw : Object.entries(raw).map(([key, v]) => ({ key, ...(Array.isArray(v) ? { rows: v } : v) }));
  // まとめて返ってこなかったランキングは、1つずつ取る
  const ROWS = ["rows", "entries", "items", "ranks"];
  for (const key of BOARDS) if (!list(boards.find((x) => x.key === key), ROWS).length) {
    const j = await api(`/states/${kid}/ranks?board=${key}&limit=100`).catch((e) => { console.error(`${kid} ${key}: ${e.message}`); return null; });
    const inner = [j, j?.board, j?.boards?.[0] ?? j?.boards?.[key], j?.ranks, Object.values(j?.boards ?? {})[0]].map((x) => list(x, ROWS)).find((x) => x.length && x[0]?.score != null) ?? [];
    console.log(`${kid} ${key}: まとめての取得は空、個別 ${inner.length} 件${inner.length ? "" : `（項目 ${Object.keys(j ?? {}).join(",")}）`}`);
    boards.unshift({ key, rows: inner });
  }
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

// 地底探検の上位50人の、くわしい情報（1日1回、1王国で約100回）
const STATS = ["troop_power", "research_power", "hero_power", "hero_gear_power", "chief_gear_power", "chief_charm_power", "pet_power", "expert_power"];
const slimStats = (x) => Object.fromEntries(STATS.map((key) => [key, x?.[key]?.value]).filter(([, v]) => v != null));
// 初めて調べる人の数字は順番待ちになるので、wait で待つ。それでも無ければ次の回に取り直す
async function stats(ids) {
  const j = await api(`/players/stats?ids=${ids.join(",")}&id_type=uid&max_age=86400&wait=50`);
  return new Map(list(j, ["players", "items"]).map((x) => [String(x.uid), slimStats(x.stats)]));
}
async function details(k) {
  const ids = k.people.filter((p) => p.s.labyrinth && /^\d+$/.test(p.id)).sort((a, b) => a.s.labyrinth[0] - b.s.labyrinth[0]).slice(0, 50).map((p) => p.id);
  if (!ids.length) throw new Error("地底探検の順位がありません");
  const q = `ids=${ids.join(",")}&id_type=uid`;
  const st = await stats(ids).catch((e) => { console.error(`点数の内訳: ${e.message}`); return new Map(); });
  const pl = list(await api(`/players?${q}&include=base,heroes,troops&max_age=86400`), ["players", "items"]);
  const p = {};
  for (const id of ids) {
    const o = pl.find((x) => String(x.uid ?? x.player?.uid) === id) ?? {}, sec = (key) => o[key] ?? o.player?.[key];
    p[id] = {
      st: st.get(id) ?? {},
      power: o.player?.power ?? null,
      troops: list(sec("troops") ?? sec("troop_levels"), ["troops", "items"]).map((t) => [t.type, t.tier ?? null, t.fire_crystal_level ?? null]),
      heroes: list(sec("heroes"), ["heroes", "team", "items"]).map((h) => ({
        n: h.name ?? "", lv: h.level ?? null, star: h.stars ?? null, ex: h.exclusive_gear?.level ?? h.exclusive_gear_level ?? null,
        g: Object.fromEntries((h.gear ?? []).map((g) => [g.slot, [g.enhancement_level ?? 0, g.refine_level ?? 0]])),
      })),
    };
  }
  return p;
}

const rankRows = (j, type) => list(j, ["rows", "ranks", type, "entries", "items"]).filter((x) => x?.score != null && x.rank != null)
  .map((x) => pick(x, type === "players" ? ["uid", "rank", "pair_rank", "nick_name", "alliance_abbr", "score"] : ["rank", "pair_rank", "abbr", "name", "score"]));
const rankPath = (kid, type, phase) => `/states/${kid}/svs/ranks?type=${type}&phase=${phase}&scope=state&limit=100`;
async function fillRanks(r, kid, phases) {
  for (const type of ["players", "alliances"]) for (const phase of phases) {
    const rows = rankRows(await api(rankPath(kid, type, phase)), type);
    if (rows.length) r[type][phase] = rows;
  }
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
  await fillRanks(r, KID, phases);
  if (Object.keys(r.players).length || Object.keys(r.alliances).length) out.ranks = r;
  else if (!r.old) out.ranks = null; // 今回の順位がまだない間、前回のものを今回と見せない
  return `${Object.keys(r.players).length + Object.keys(r.alliances).length} 種類${r.old ? "（前回）" : ""}`;
});
else if (card && Date.now() >= monday) await part("ランキング", async () => {
  // 点数がまだ出ていない間も、順位だけ先に出ていないか見る。前回の順位が返ることがあるので見分ける
  const j = await api(rankPath(KID, "players", "overall")), rows = rankRows(j, "players"), before = out.ranks?.players?.overall?.[0];
  const fresh = rows.length && (j.season != null ? Number(j.season) === Number(card.season) : !out.ranks?.old || rows[0].score !== before?.score);
  if (!fresh) return `今回の分はまだなし（${rows.length} 件、シーズン ${j?.season ?? "不明"}）`;
  const r = { v: 2, season: card.season, old: false, at: now, players: {}, alliances: {} };
  await fillRanks(r, KID, ["overall", ...[1, 2, 3, 4, 5].filter((d) => monday + (d - 1) * 864e5 <= Date.now()).map((d) => `day_${d}`)]);
  out.ranks = r;
  return `点数より先に取得（${rows.length} 人）`;
});
await part(`王国 ${KID}`, async () => { out.us = await kingdom(KID); });
if (opponent && opponent !== KID) await part(`相手 ${opponent}`, async () => {
  const k = await kingdom(opponent);
  const h = await api(`/states/${opponent}/svs/history`);
  out.opp = { ...k, history: histRows(h).filter((r) => !r.pending).slice(0, 8), totals: pick(h, TOTALS) };
});
if (out.opp && out.opp.kid !== opponent) delete out.opp;
// 相手の前回の準備の順位。準備が始まると今回のものに替わるので、始まる前に取って history/ にも残す
const prev = out.opp?.history?.[0]?.season;
if (out.oppPrev && (out.oppPrev.kid !== opponent || out.oppPrev.season !== prev)) delete out.oppPrev;
if (opponent && prev != null && !out.oppPrev) await part(`相手 ${opponent} の前回の順位`, async () => {
  const f = path.join(ROOT, "history", `season-${Number(prev)}-${opponent}.json`);
  try { out.oppPrev = JSON.parse(await fs.readFile(f, "utf8")); return "保存したものを使用"; } catch {}
  if (Date.now() >= monday) return "準備が始まったので取れません";
  const j = await api(rankPath(opponent, "players", "overall"));
  const n = rankRows(j, "players").length;
  if (!n || (j.season != null && Number(j.season) !== Number(prev))) return `なし（${n} 件、シーズン ${j?.season ?? "不明"}、項目 ${Object.keys(j ?? {}).join(",")}）`;
  const r = { kid: opponent, season: prev, old: true, at: now, players: {}, alliances: {} };
  await fillRanks(r, opponent, ["overall", "day_1", "day_2", "day_3", "day_4", "day_5"]);
  out.oppPrev = r;
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, JSON.stringify(r));
  return `個人 ${n} 人`;
});

const jstDay = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
out.detail ??= {};
for (const id of Object.keys(out.detail)) if (![KID, opponent].includes(Number(id))) delete out.detail[id];
for (const k of [out.us, out.opp]) if (usage?.frosty && k?.people?.length && out.detail[k.kid]?.date !== jstDay) await part(`くわしい情報 ${k.kid}`, async () => {
  const p = await details(k);
  if (!Object.values(p).some((x) => x.heroes.length || Object.keys(x.st).length)) throw new Error("中身がありません");
  out.detail[k.kid] = { date: jstDay, at: now, p };
  return `${Object.keys(p).length} 人`;
});
for (const k of [out.us, out.opp]) {
  const d = out.detail[k?.kid];
  if (!d || !usage?.frosty) continue;
  const miss = Object.keys(d.p).filter((id) => !Object.keys(d.p[id].st).length);
  if (miss.length && (d.tries ?? 0) < 8) await part(`点数の内訳 ${k.kid}`, async () => {
    d.tries = (d.tries ?? 0) + 1;
    const m = await stats(miss);
    for (const id of miss) if (m.has(id)) d.p[id].st = m.get(id);
    return `${miss.length} 人を取り直し、残り ${miss.filter((id) => !Object.keys(d.p[id].st).length).length} 人`;
  });
  // ランキングが空の項目は、地底探検の上位50人の数字から順位を作る
  k.partial = [];
  for (const [key, stat] of [["hero_equip", "hero_gear_power"], ["hero_no_equip", "hero_power"]]) {
    if (k.people.some((p) => p.s[key])) continue;
    const l = k.people.filter((p) => d.p[p.id]?.st[stat] != null).sort((a, b) => d.p[b.id].st[stat] - d.p[a.id].st[stat]);
    l.forEach((p, i) => { p.s[key] = [i + 1, d.p[p.id].st[stat]]; });
    if (l.length) k.partial.push(key);
  }
}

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
