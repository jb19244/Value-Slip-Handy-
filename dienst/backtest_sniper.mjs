// Sniper-Backtest (Strategie des Nutzers), Regeln festgelegt VOR dem Test:
//  1 Freigabe: mind. 2 von 1T/4H/1H im gleichen Trend (EMA 20/50, nur abgeschlossene Kerzen).
//  2 Zone: (a) POC-Konfluenz: mind. 2 von {POC Vortag, POC Vorwoche, POC letzte Asia-, London-, NY-Session}
//          liegen innerhalb 0,05 Tages-ATR; Zone = deren Spanne +- 0,03 Tages-ATR.
//          (b) frische oder 1x getestete 1H-Demand/Supply-Zone (Regeln wie im Indikator, Abschnitt 12).
//  3 Long (Short gespiegelt): Kurs kommt von oben in die Zone (vorige Kerze schloss darueber), Freigabe Long.
//    Sweep-Tief = tiefster Punkt seit der Beruehrung. Abbruch: Schluss unter der Zone oder 3 Std ohne Bestaetigung.
//  4 Bestaetigung auf 5 Min: MSS = Schluss ueber dem letzten 5-Min-Hoch vor dem Sweep-Tief
//    und/oder IFVG = Schluss ueber eine Abwaerts-Luecke, die seit der Beruehrung entstand.
//  5 Einstieg: Limit am gebrochenen Level (Retest), gueltig 1 Std. Stop: Sweep-Tief - 0,1 ATR(5 Min). Ziel: 2R.
//  6 Filter: keine offene Liquiditaet (Vortageshoch, Session-Hochs, 1H-Swing-Hochs) zwischen Einstieg und Ziel;
//    Spread hoechstens 1/10 des Risikos; Risiko hoechstens 0,5 Tages-ATR.
//  7 Wie ein Trader am Chart: Einstiege nur 08:00-21:00 Berlin, Ausstieg spaetestens 22:00, eine Position je Markt,
//    nach 2 Verlusten am Tag ist der Markt fuer den Tag gesperrt. Stop vor Ziel in derselben Kerze.
//  Kosten (Spread hin und zurueck) werden vom Ergebnis abgezogen. Entwicklung 2020-2023, Pruefung 2024-2026.
// Aufruf: node dienst/backtest_sniper.mjs   (SYNTH=1: Zufallsdaten ohne Download, muss brutto ~0 R ergeben)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const DIR = '/tmp/duka-sniper', FROM = 2020, NOWY = new Date().getUTCFullYear();
const MARKETS = [
  { d: 'usatechidxusd', name: 'Nasdaq 100', cost: 2.0 },
  { d: 'usa500idxusd', name: 'S&P 500', cost: 0.6 },
  { d: 'deuidxeur', name: 'DAX', cost: 1.5 },
  { d: 'xauusd', name: 'Gold', cost: 0.35 },
  { d: 'eurusd', name: 'EUR/USD', cost: 0.0001 },
  { d: 'usdcad', name: 'USD/CAD', cost: 0.00015 },
];

// ---------------------------------------------------------------- Daten
async function load(ins) {
  if (process.env.SYNTH) return synth(ins);
  mkdirSync(DIR, { recursive: true });
  const { getHistoricalRates } = await import('dukascopy-node');
  const out = [];
  for (let y = FROM; y <= NOWY; y++) {
    const f = DIR + '/' + ins.d + '_' + y + '.json';
    if (!existsSync(f) || y === NOWY) {
      let d = null;
      for (let a = 0; a < 3 && !d; a++) {
        try {
          d = await getHistoricalRates({ instrument: ins.d, dates: { from: new Date(Date.UTC(y, 0, 1)), to: new Date(Math.min(Date.UTC(y + 1, 0, 1), Date.now())) }, timeframe: 'm5', format: 'array', volumes: true, batchSize: 15, pauseBetweenBatchesMs: 200 });
        } catch (e) { console.log('Ladefehler', ins.d, y, e.message); }
      }
      if (d) writeFileSync(f, JSON.stringify(d.map((x) => [x[0], x[1], x[2], x[3], x[4], x[5] || 0])));
    }
    if (existsSync(f)) out.push(...JSON.parse(readFileSync(f, 'utf8')));
  }
  return out.filter((x) => x[2] >= x[3] && x[1] > 0).sort((a, b) => a[0] - b[0]);
}
function synth(ins) { // reiner Zufallsweg ohne Trend: jede Strategie muss hier brutto ~0 R liefern
  let s = 11 + ins.d.length, p = 100;
  const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
  const out = [];
  for (let t = Date.UTC(2021, 0, 4); t < Date.UTC(2024, 0, 1); t += 300e3) {
    const o = p, c = o * (1 + (rnd() - 0.5) * 0.0024);
    out.push([t, o, Math.max(o, c) * (1 + rnd() * 0.0006), Math.min(o, c) * (1 - rnd() * 0.0006), c, 50 + rnd() * 500]);
    p = c;
  }
  return out;
}

// ---------------------------------------------------------------- Zeit (Berlin, Handelstag ab 23:00)
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' });
const hc = new Map();
function loc(ms) {
  const hk = Math.floor(ms / 3600e3);
  let v = hc.get(hk);
  if (!v) {
    const p = {}; fmt.formatToParts(new Date(hk * 3600e3)).forEach((x) => { p[x.type] = x.value; });
    const p2 = {}; fmt.formatToParts(new Date(hk * 3600e3 + 3600e3)).forEach((x) => { p2[x.type] = x.value; });
    v = { h: +p.hour, wd: p.weekday, td: p2.year + '-' + p2.month + '-' + p2.day }; // Handelstag = Datum eine Stunde spaeter
    hc.set(hk, v);
  }
  return { min: v.h * 60 + new Date(ms).getUTCMinutes(), wd: v.wd, td: v.td };
}
function isoWeek(td) {
  const d = new Date(td + 'T12:00:00Z'), wd = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - wd + 3);
  const y = d.getUTCFullYear(), w1 = new Date(Date.UTC(y, 0, 4));
  return y + '-' + (1 + Math.round(((d - w1) / 864e5 - 3 + ((w1.getUTCDay() + 6) % 7)) / 7));
}

// ---------------------------------------------------------------- Bausteine
function emaTrend(closes) {
  let f = null, s = null; const out = [];
  for (const c of closes) {
    f = f === null ? c : f + (2 / 21) * (c - f);
    s = s === null ? c : s + (2 / 51) * (c - s);
    out.push(c > s && f > s ? 1 : c < s && f < s ? -1 : 0);
  }
  return out;
}
function rmaAtr(bars) {
  let a = null; const out = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], tr = i ? Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)) : b.h - b.l;
    a = a === null ? tr : (a * 13 + tr) / 14;
    out.push(i >= 14 ? a : NaN);
  }
  return out;
}
export function vpPoc(B, i0, i1, rows = 50) { // POC wie im Indikator (Volumen gleichmaessig auf die Kerzenspanne)
  let lo = Infinity, hi = -Infinity;
  for (let i = i0; i <= i1; i++) { if (B[i].l < lo) lo = B[i].l; if (B[i].h > hi) hi = B[i].h; }
  if (!(hi > lo)) return NaN;
  const st = (hi - lo) / rows, vol = new Float64Array(rows);
  for (let i = i0; i <= i1; i++) {
    const a = Math.min(rows - 1, Math.floor((B[i].l - lo) / st)), b = Math.min(rows - 1, Math.floor((B[i].h - lo) / st)), v = (B[i].v > 0 ? B[i].v : 1) / (b - a + 1);
    for (let j = a; j <= b; j++) vol[j] += v;
  }
  let pb = 0; for (let j = 1; j < rows; j++) if (vol[j] > vol[pb]) pb = j;
  return lo + (pb + 0.5) * st;
}
// hoehere Zeiteinheit: Kerzen nach Schluessel, Wert der letzten ABGESCHLOSSENEN Kerze je 5-Min-Index
function htf(B, keyOf) {
  const K = [];
  for (let i = 0; i < B.length; i++) {
    const k = keyOf(B[i]);
    if (!K.length || K[K.length - 1].k !== k) K.push({ k, o: B[i].o, h: B[i].h, l: B[i].l, c: B[i].c, i0: i, i1: i });
    else { const x = K[K.length - 1]; x.h = Math.max(x.h, B[i].h); x.l = Math.min(x.l, B[i].l); x.c = B[i].c; x.i1 = i; }
  }
  return K;
}
function lastDone(K, n) { // je 5-Min-Index: Index der letzten abgeschlossenen HTF-Kerze (oder -1)
  const out = new Int32Array(n).fill(-1); let j = -1;
  for (let i = 0; i < n; i++) { while (j + 1 < K.length && K[j + 1].i1 < i) j++; out[i] = j; }
  return out;
}

// ---------------------------------------------------------------- Vorbereitung
const SESS = [['Asia', 60, 540], ['London', 540, 1050], ['NY', 930, 1320]];
function prepare(rows, mirror) {
  const B = [];
  for (const r of rows) {
    const l = loc(r[0]);
    if (l.wd === 'Sat' || l.wd === 'Sun') continue;
    const m = mirror ? -1 : 1;
    B.push({ t: r[0], o: m * r[1], h: mirror ? -r[3] : r[2], l: mirror ? -r[2] : r[3], c: m * r[4], v: r[5], min: l.min, td: l.td, wk: isoWeek(l.td) });
  }
  const n = B.length, a5 = rmaAtr(B);
  const H1 = htf(B, (b) => Math.floor(b.t / 3600e3)), H4 = htf(B, (b) => Math.floor(b.t / 14400e3)), D = htf(B, (b) => b.td), W = htf(B, (b) => b.wk);
  const t1 = emaTrend(H1.map((x) => x.c)), t4 = emaTrend(H4.map((x) => x.c)), tD = emaTrend(D.map((x) => x.c));
  const a1 = rmaAtr(H1), aD = rmaAtr(D);
  const L1 = lastDone(H1, n), L4 = lastDone(H4, n), LD = lastDone(D, n), LW = lastDone(W, n);
  const frg = new Int8Array(n), dAtr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = [L1[i] >= 0 ? t1[L1[i]] : 0, L4[i] >= 0 ? t4[L4[i]] : 0, LD[i] >= 0 ? tD[LD[i]] : 0];
    const up = x.filter((v) => v === 1).length, dn = x.filter((v) => v === -1).length;
    frg[i] = up >= 2 ? 1 : dn >= 2 ? -1 : 0;
    dAtr[i] = LD[i] >= 0 ? aD[LD[i]] : NaN;
  }
  // Ereignisse: ab Index e gilt etwas Neues (alles erst nach Abschluss der Periode)
  const ev = Array.from({ length: n }, () => []);
  for (let k = 0; k < D.length - 1; k++) {
    const e = D[k].i1 + 1;
    ev[e].push({ type: 'pocD', p: vpPoc(B, D[k].i0, D[k].i1) }, { type: 'pdh', p: D[k].h });
  }
  for (let k = 0; k < W.length - 1; k++) ev[W[k].i1 + 1].push({ type: 'pocW', p: vpPoc(B, W[k].i0, W[k].i1) });
  for (const [nm, a, z] of SESS) { // Session-Bloecke je Handelstag
    let s0 = -1;
    for (let i = 0; i <= n; i++) {
      const inS = i < n && B[i].min >= a && B[i].min < z && (s0 < 0 || B[i].td === B[s0].td);
      if (inS && s0 < 0) s0 = i;
      if (!inS && s0 >= 0) {
        if (i < n && i - s0 >= 6) {
          let hi = -Infinity; for (let j = s0; j < i; j++) hi = Math.max(hi, B[j].h);
          ev[i].push({ type: 'poc' + nm, p: vpPoc(B, s0, i - 1) }, { type: 'sh', p: hi });
        }
        s0 = i < n && B[i].min >= a && B[i].min < z ? i : -1;
      }
    }
  }
  // 1H: Swing-Hochs (3/3) und Demand-Zonen
  for (let j = 3; j < H1.length - 3; j++) {
    let ok = true;
    for (let m = j - 3; m <= j + 3 && ok; m++) if (m !== j && H1[m].h >= H1[j].h) ok = false;
    if (ok && H1[j + 3].i1 + 1 < n) ev[H1[j + 3].i1 + 1].push({ type: 'sh', p: H1[j].h });
  }
  for (let j = 3; j < H1.length; j++) {
    const b = H1[j], a = a1[j], rg = b.h - b.l;
    if (!(a > 0) || !(rg >= 1.5 * a && Math.abs(b.c - b.o) >= 0.6 * rg)) continue;
    let nb = 0, bt = NaN, bb = NaN;
    for (let m = 1; m <= 3; m++) { const x = H1[j - m]; if (x.h - x.l <= 0.8 * a) { nb++; bt = isNaN(bt) ? x.h : Math.max(bt, x.h); bb = isNaN(bb) ? x.l : Math.min(bb, x.l); } else break; }
    if (nb && b.c > b.o && b.c > bt && b.i1 + 1 < n) ev[b.i1 + 1].push({ type: 'dem', t: bt, b: bb });
  }
  return { B, a5, frg, dAtr, ev, n };
}

// ---------------------------------------------------------------- Simulation (nur Long; Short = gespiegelte Daten)
function sim(P, ins, o) {
  const { B, a5, frg, dAtr, ev, n } = P, cost = ins.cost * (o.costX ?? 1);
  const pocs = {}, liq = [], dem = [], piv = [], trades = [];
  let zones = [];
  let pos = null, order = null;
  const rebuildPoc = (dA) => { // Konfluenz-Zonen neu bilden, Zustand bestehender Zonen behalten
    const src = Object.entries(pocs).filter(([, p]) => isFinite(p)).sort((a, b) => a[1] - b[1]);
    const tol = 0.05 * dA, pad = 0.03 * dA, out = [];
    let g = [];
    const flush = () => { if (new Set(g.map((x) => x[0])).size >= 2) out.push({ kind: 'poc', top: g[g.length - 1][1] + pad, bot: g[0][1] - pad, src: g.map((x) => x[0]).join('+') }); };
    for (const s of src) { if (g.length && s[1] - g[g.length - 1][1] > tol) { flush(); g = []; } g.push(s); }
    if (g.length) flush();
    const old = zones.filter((z) => z.kind === 'poc');
    zones = zones.filter((z) => z.kind !== 'poc');
    for (const z of out) {
      const keep = old.find((x) => Math.abs(x.top - z.top) < 1e-12 && Math.abs(x.bot - z.bot) < 1e-12);
      zones.push(keep || { ...z, st: 'idle', armed: false });
    }
  };
  for (let i = 1; i < n; i++) {
    const b = B[i], dA = dAtr[i];
    // ---- Ereignisse
    let pocChanged = false;
    for (const e of ev[i]) {
      if (e.type.startsWith('poc')) { pocs[e.type] = e.p; pocChanged = true; }
      else if (e.type === 'pdh' || e.type === 'sh') { liq.push(e.p); if (liq.length > 80) liq.shift(); }
      else if (e.type === 'dem' && o.zoneSD) dem.push({ kind: 'sd', top: e.t, bot: e.b, n: 0, left: B[i].l > e.t, st: 'idle', armed: B[i - 1].c > e.t });
    }
    if (pocChanged && o.zonePOC && isFinite(dA)) rebuildPoc(dA);
    // ---- 5-Min-Swing-Hochs (2/2), bestaetigt bei i fuer i-2
    if (i >= 4) { const j = i - 2; if (B[j].h > B[j - 1].h && B[j].h > B[j - 2].h && B[j].h >= B[j + 1].h && B[j].h >= B[i].h) { piv.push([j, B[j].h]); if (piv.length > 60) piv.shift(); } }
    // ---- offene Position
    if (pos) {
      let R = null;
      if (b.min >= 22 * 60 || b.td !== pos.td) R = (b.o - pos.e) / pos.r;
      else if (b.l <= pos.s) R = -1;
      else if (b.h >= pos.tg) R = 2;
      if (R !== null) { trades.push({ ...pos.info, R: R - cost / pos.r, Rg: R, exit: i }); pos = null; }
    }
    // ---- wartende Limit-Order (Retest)
    if (order && !pos) {
      if (i > order.until || b.min >= 21 * 60 || b.td !== order.td || b.h >= order.tg) order = null;
      else if (b.l <= order.s) order = null;
      else if (b.l <= order.e) {
        const fill = Math.min(b.o, order.e);
        const r = fill - order.s;
        if (r > 0) {
          pos = { e: fill, s: order.s, tg: fill + 2 * r, r, td: b.td, info: { ...order.info, t: b.t, min: b.min, td: b.td, riskPct: r / fill, costR: cost / r } };
          if (b.l <= order.s) { trades.push({ ...pos.info, R: -1 - cost / r, Rg: -1, exit: i }); pos = null; }
        }
        order = null;
      }
    }
    // ---- Zonen: Lebenszyklus der 1H-Zonen
    for (let k = dem.length - 1; k >= 0; k--) {
      const z = dem[k];
      let gone = b.c < z.bot;
      if (!gone) {
        if (b.l > z.top) z.left = true;
        else if (z.left) { z.left = false; z.n++; if (z.n >= 2) gone = true; }
      }
      if (gone) dem.splice(k, 1);
    }
    for (let k = liq.length - 1; k >= 0; k--) if (b.h > liq[k]) liq.splice(k, 1);
    // ---- Setups
    const all = zones.concat(dem);
    for (const z of all) {
      if (z.st === 'idle') {
        if (B[i - 1].c > z.top) z.armed = true;
        if (z.armed && b.l <= z.top && B[i - 1].c > z.top && (frg[i] === 1 || !o.frg)) { z.st = 'touch'; z.t0 = i; z.lo = b.l; z.loI = i; z.armed = false; }
        continue;
      }
      // z.st === 'touch'
      if (b.l < z.lo) { z.lo = b.l; z.loI = i; }
      if (b.c < z.bot || i - z.t0 > 36) { z.st = 'idle'; continue; }
      if (i === z.loI) continue;
      let lvl = NaN, how = '';
      if (o.mss) {
        let ref = NaN;
        for (let k = piv.length - 1; k >= 0; k--) { const [pj, ph] = piv[k]; if (pj < z.loI && pj >= z.t0 - 12) { ref = ph; break; } }
        if (!isFinite(ref)) { ref = -Infinity; for (let j = Math.max(0, z.t0 - 6); j < z.loI; j++) ref = Math.max(ref, B[j].h); }
        if (isFinite(ref) && b.c > ref) { lvl = ref; how = 'MSS'; }
      }
      if (o.ifvg && !isFinite(lvl)) {
        for (let g = Math.max(2, z.t0 - 6); g < i; g++) {
          if (B[g].h < B[g - 2].l && b.c > B[g - 2].l) { let broken = false; for (let j = g + 1; j < i; j++) if (B[j].c > B[g - 2].l) { broken = true; break; } if (!broken) { lvl = B[g - 2].l; how = 'IFVG'; break; } }
        }
      }
      if (!isFinite(lvl)) continue;
      z.st = 'idle';
      if (pos || order || !(frg[i] === 1 || !o.frg)) continue;
      const s = z.lo - 0.1 * a5[i], r = lvl - s, tg = lvl + 2 * r;
      if (!(r > 0) || !isFinite(dA) || r > 0.5 * dA) continue;
      if (o.spread && cost > 0.1 * r) continue;
      if (o.obst && liq.some((p) => p > lvl && p < tg)) continue;
      if (b.min < 8 * 60 || b.min >= 21 * 60) continue;
      order = { e: lvl, s, tg, until: i + 12, td: b.td, info: { zone: z.kind, how, src: z.src || 'Demand 1H', t: b.t } };
    }
  }
  return trades;
}

// Trader-Regeln ueber Long und Short zusammen: keine Ueberschneidung, nach 2 Verlusten am Tag Schluss
function traderFilter(T) {
  T.sort((a, b) => a.t - b.t);
  const out = []; let busy = -1, day = '', losses = 0;
  for (const t of T) {
    if (t.td !== day) { day = t.td; losses = 0; }
    if (t.t < busy || losses >= 2) continue;
    out.push(t); busy = t.tEnd; if (t.R < 0) losses++;
  }
  return out;
}

function stats(T) {
  const n = T.length;
  if (!n) return { n: 0 };
  const r = T.map((t) => t.R), mean = r.reduce((a, x) => a + x, 0) / n, sd = Math.sqrt(r.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, n - 1));
  const gp = r.filter((x) => x > 0).reduce((a, x) => a + x, 0), gl = -r.filter((x) => x < 0).reduce((a, x) => a + x, 0);
  let eq = 0, pk = 0, dd = 0; for (const x of r) { eq += x; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  return { n, win: +(T.filter((t) => t.Rg > 0).length / n).toFixed(3), mean: +mean.toFixed(3), meanGross: +(T.reduce((a, t) => a + t.Rg, 0) / n).toFixed(3), sum: +(mean * n).toFixed(1), pf: gl ? +(gp / gl).toFixed(2) : null, t: +((mean / (sd || 1)) * Math.sqrt(n)).toFixed(2), maxDD: +dd.toFixed(1), medCostR: +med(T.map((t) => t.costR)).toFixed(3), perWeek: null };
}
const by = (T, f) => { const m = {}; for (const t of T) (m[f(t)] = m[f(t)] || []).push(t); return Object.fromEntries(Object.entries(m).sort().map(([k, v]) => [k, stats(v)])); };

const BASE = { zonePOC: true, zoneSD: true, mss: true, ifvg: true, frg: true, obst: true, spread: true };
const VARIANTS = [
  ['HAUPT: alle Regeln', {}],
  ['nur POC-Konfluenz', { zoneSD: false }],
  ['nur Supply/Demand 1H', { zonePOC: false }],
  ['nur MSS-Bestätigung', { ifvg: false }],
  ['nur IFVG-Bestätigung', { mss: false }],
  ['ohne Freigabe', { frg: false }],
  ['ohne Hindernis-Filter', { obst: false }],
  ['ohne Spread-Filter', { spread: false }],
  ['Stress: doppelte Kosten', { costX: 2 }],
];

const res = { at: new Date().toISOString(), regeln: 'siehe Kopf von dienst/backtest_sniper.mjs', varianten: {}, beispiele: [] };
const all = Object.fromEntries(VARIANTS.map(([id]) => [id, []]));
let weeks = 0;
for (const ins of MARKETS) {
  const rows = await load(ins);
  if (rows.length < 20000) { console.log(ins.name, 'zu wenig Daten', rows.length); continue; }
  const PL = prepare(rows, false), PS = prepare(rows, true);
  weeks = Math.max(weeks, (rows[rows.length - 1][0] - rows[0][0]) / 6048e5);
  console.log(ins.name, '5-Min-Kerzen', PL.n);
  for (const [id, ov] of VARIANTS) {
    const o = { ...BASE, ...ov };
    const L = sim(PL, ins, o).map((t) => ({ ...t, dir: 'Long', tEnd: PL.B[t.exit].t }));
    const S = sim(PS, ins, o).map((t) => ({ ...t, dir: 'Short', tEnd: PS.B[t.exit].t }));
    const T = traderFilter([...L, ...S]).map((t) => ({ ...t, m: ins.name }));
    all[id].push(...T);
    if (id.startsWith('HAUPT')) res.beispiele.push(...T.slice(-3).map((t) => ({ markt: ins.name, zeit: new Date(t.t).toISOString(), richtung: t.dir, zone: t.src, bestaetigung: t.how, R: +t.R.toFixed(2) })));
  }
}
for (const [id] of VARIANTS) {
  const T = all[id].sort((a, b) => a.t - b.t);
  const dev = T.filter((t) => t.td < '2024'), test = T.filter((t) => t.td >= '2024');
  const g = stats(T);
  g.perWeek = +(T.length / Math.max(1, weeks)).toFixed(1);
  res.varianten[id] = { gesamt: g, entwicklung_2020_2023: stats(dev), pruefung_2024_2026: stats(test), markt: by(T, (t) => t.m), richtung: by(T, (t) => t.dir), zone: by(T, (t) => t.zone), bestaetigung: by(T, (t) => t.how), uhrzeit: by(T, (t) => (t.min < 12 * 60 ? '08-12' : t.min < 16 * 60 ? '12-16' : t.min < 18 * 60 ? '16-18' : '18-21')), jahr: by(T, (t) => t.td.slice(0, 4)) };
  const e = res.varianten[id].entwicklung_2020_2023, p = res.varianten[id].pruefung_2024_2026;
  console.log(`${id.padEnd(28)} n ${String(g.n).padStart(5)} (${g.perWeek}/Woche)  Treffer ${(g.win * 100).toFixed(1)}%  netto ${g.mean} R  brutto ${g.meanGross} R  PF ${g.pf}  t ${g.t}  maxDD ${g.maxDD} R  Kosten/Risiko ${g.medCostR} | 20-23: ${e.mean ?? '–'} R (n ${e.n})  24-26: ${p.mean ?? '–'} R (n ${p.n})`);
}
writeFileSync(process.env.SYNTH ? '/tmp/backtest-sniper-synth.json' : 'dienst/backtest-sniper.json', JSON.stringify(res, null, 1));
