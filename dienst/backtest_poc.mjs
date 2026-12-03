// POC-Zonen-Strategie (Strategie des Nutzers), festgelegt VOR dem Test:
//  Freigabe: mind. 2 von 1T / 4H / 1H im gleichen Trend (EMA 20/50 wie die Trend-Tabelle im Indikator).
//  Zone: POC von Vortag, Vorwoche, Vormonat +- k * ATR14 (15 Min, ATR eingefroren zu Tagesbeginn).
//  Long: Kurs kommt von oben in die Zone (darf eintauchen, auch unter dem POC schliessen),
//        Einstieg wenn eine bullische Kerze wieder ueber der Zone schliesst -> Eroeffnung der naechsten Kerze.
//        Ungueltig, wenn eine Kerze unter der Zone schliesst. Short spiegelbildlich.
//  Stop: tiefster Punkt seit Beruehrung bzw. Zonenrand, jeweils das tiefere, minus 0,1 ATR. Ziel: CRV.
//  Ausstieg spaetestens 22:00 Berlin. Ein Trade gleichzeitig je Markt. Stop vor Ziel in derselben Kerze.
//  Kosten: Spread je Markt (Hin + Rueck) wird vom Ergebnis abgezogen; Stresstest mit doppelten Kosten.
// Aufruf: node dienst/backtest_poc.mjs   (SYNTH=1 fuer einen Probelauf mit Zufallsdaten ohne Download)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const DIR = '/tmp/duka-poc', FROM = 2020, NOWY = new Date().getUTCFullYear();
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
          d = await getHistoricalRates({ instrument: ins.d, dates: { from: new Date(Date.UTC(y, 0, 1)), to: new Date(Math.min(Date.UTC(y + 1, 0, 1), Date.now())) }, timeframe: 'm15', format: 'array', volumes: true, batchSize: 15, pauseBetweenBatchesMs: 200 });
        } catch (e) { console.log('Ladefehler', ins.d, y, e.message); }
      }
      if (d) writeFileSync(f, JSON.stringify(d.map((x) => [x[0], x[1], x[2], x[3], x[4], x[5] || 0])));
    }
    if (existsSync(f)) out.push(...JSON.parse(readFileSync(f, 'utf8')));
  }
  return out.filter((x) => x[2] >= x[3] && x[1] > 0).sort((a, b) => a[0] - b[0]);
}
function synth(ins) {
  let s = 7 + ins.d.length, p = 100;
  const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
  const out = [];
  for (let t = Date.UTC(2023, 0, 2); t < Date.UTC(2024, 6, 1); t += 900e3) {
    const o = p, c = o * (1 + (rnd() - 0.5) * 0.004 + (process.env.SYNTH === '2' ? 0 : Math.sin(t / 8.64e8) * 0.0003));
    out.push([t, o, Math.max(o, c) * (1 + rnd() * 0.001), Math.min(o, c) * (1 - rnd() * 0.001), c, 100 + rnd() * 900]);
    p = c;
  }
  return out;
}

// Berliner Ortszeit (Sommerzeit korrekt)
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
const locCache = new Map();
function loc(ms) {
  const hk = Math.floor(ms / 3600e3);
  let v = locCache.get(hk);
  if (!v) {
    const p = {};
    fmt.formatToParts(new Date(hk * 3600e3)).forEach((x) => { p[x.type] = x.value; });
    v = { day: p.year + '-' + p.month + '-' + p.day, month: p.year + '-' + p.month, h: +p.hour, wd: p.weekday };
    locCache.set(hk, v);
  }
  return { ...v, min: v.h * 60 + new Date(ms).getUTCMinutes() };
}
function isoWeek(dayStr) {
  const d = new Date(dayStr + 'T12:00:00Z'), wd = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - wd + 3);
  const y = d.getUTCFullYear(), w1 = new Date(Date.UTC(y, 0, 4));
  return y + '-W' + String(1 + Math.round(((d - w1) / 864e5 - 3 + ((w1.getUTCDay() + 6) % 7)) / 7)).padStart(2, '0');
}

// ---------------------------------------------------------------- Kennzahlen
function emaTrend(closes) { // wie trendOf() im Indikator
  const a20 = 2 / 21, a50 = 2 / 51; let f = null, s = null; const out = [];
  for (const c of closes) {
    f = f === null ? c : f + a20 * (c - f);
    s = s === null ? c : s + a50 * (c - s);
    out.push(c > s && f > s ? 1 : c < s && f < s ? -1 : 0);
  }
  return out;
}
function poc(bars) { // Volumenprofil aus 15-Min-Kerzen, Volumen gleichmaessig auf die Spanne der Kerze verteilt
  let lo = Infinity, hi = -Infinity;
  for (const b of bars) { if (b.l < lo) lo = b.l; if (b.h > hi) hi = b.h; }
  if (!(hi > lo)) return null;
  const N = 60, w = (hi - lo) / N, vol = new Array(N).fill(0);
  for (const b of bars) {
    const v = b.v > 0 ? b.v : 1, i0 = Math.min(N - 1, Math.floor((b.l - lo) / w)), i1 = Math.min(N - 1, Math.floor((b.h - lo) / w));
    for (let i = i0; i <= i1; i++) vol[i] += v / (i1 - i0 + 1);
  }
  let best = 0;
  for (let i = 1; i < N; i++) if (vol[i] > vol[best]) best = i;
  return lo + (best + 0.5) * w;
}

// ---------------------------------------------------------------- Vorbereitung je Markt
function prepare(rows) {
  const B = [];
  for (const r of rows) {
    const l = loc(r[0]);
    if (l.wd === 'Sat' || l.wd === 'Sun') continue;
    B.push({ gi: B.length, t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5], day: l.day, month: l.month, week: isoWeek(l.day), min: l.min });
  }
  // ATR14 (RMA) auf 15 Min
  let atr = null;
  for (let i = 0; i < B.length; i++) {
    const b = B[i], tr = i ? Math.max(b.h - b.l, Math.abs(b.h - B[i - 1].c), Math.abs(b.l - B[i - 1].c)) : b.h - b.l;
    atr = atr === null ? tr : (atr * 13 + tr) / 14;
    b.atr = i >= 14 ? atr : null;
  }
  // hoehere Zeiteinheiten: nur abgeschlossene Kerzen verwenden
  const htf = (keyOf) => {
    const keys = [], close = [], last = [];
    for (let i = 0; i < B.length; i++) {
      const k = keyOf(B[i]);
      if (!keys.length || keys[keys.length - 1] !== k) { keys.push(k); close.push(B[i].c); last.push(i); }
      else { close[close.length - 1] = B[i].c; last[last.length - 1] = i; }
    }
    const tr = emaTrend(close), val = new Array(B.length).fill(0);
    let j = 0; // Trend der letzten Kerze, die bis zum Ende von Kerze i abgeschlossen ist
    for (let i = 0; i < B.length; i++) { while (j < last.length && last[j] <= i) j++; val[i] = j >= 2 ? tr[j - 1] : 0; }
    // j-1 = letzte abgeschlossene HTF-Kerze (ihre letzte 15-Min-Kerze liegt bei oder vor i)
    return val;
  };
  const h1 = htf((b) => Math.floor(b.t / 3600e3)), h4 = htf((b) => Math.floor(b.t / 14400e3)), d1 = htf((b) => b.day);
  for (let i = 0; i < B.length; i++) {
    const up = (h1[i] === 1) + (h4[i] === 1) + (d1[i] === 1), dn = (h1[i] === -1) + (h4[i] === -1) + (d1[i] === -1);
    B[i].frg = up >= 2 ? 1 : dn >= 2 ? -1 : 0;
  }
  // POC je Tag, Woche, Monat
  const group = (key) => { const m = new Map(), order = []; for (const b of B) { const k = b[key]; if (!m.has(k)) { m.set(k, []); order.push(k); } m.get(k).push(b); } return { m, order }; };
  const dG = group('day'), wG = group('week'), mG = group('month');
  const prevPoc = (G) => { const r = new Map(); for (let i = 1; i < G.order.length; i++) r.set(G.order[i], poc(G.m.get(G.order[i - 1]))); return r; };
  return { B, days: dG, pD: prevPoc(dG), pW: prevPoc(wG), pM: prevPoc(mG) };
}

// ---------------------------------------------------------------- Simulation
function run(P, ins, o) {
  const { B, days, pD, pW, pM } = P, trades = [];
  let busyUntil = -1;
  for (const day of days.order) {
    const bars = days.m.get(day);
    const i0 = bars[0].gi;
    const atr0 = i0 > 0 ? B[i0 - 1].atr : null;
    if (!atr0) continue;
    const lv = [];
    const add = (p, src) => { if (p) lv.push({ p, src, zt: p + o.k * atr0, zb: p - o.k * atr0, aboveSeen: false, belowSeen: false, tL: false, tS: false, extL: 0, extS: 0, doneL: false, doneS: false }); };
    if (o.lv.includes('D')) add(pD.get(day), 'Tag');
    if (o.lv.includes('W')) add(pW.get(bars[0].week), 'Woche');
    if (o.lv.includes('M')) add(pM.get(bars[0].month), 'Monat');
    for (let j = 0; j < bars.length; j++) {
      const b = bars[j], gi = i0 + j;
      for (const L of lv) {
        // ----- Long: von oben in die Zone, Abweisung nach oben
        if (b.c > L.zt) L.aboveSeen = true;
        if (L.tL) {
          L.extL = Math.min(L.extL, b.l);
          if (b.c < L.zb) { L.tL = false; L.aboveSeen = false; }
        } else if (L.aboveSeen && b.l <= L.zt && !L.doneL) { L.tL = true; L.extL = b.l; }
        if (L.tL && b.c > L.zt && b.c > b.o) {
          L.tL = false; L.doneL = true;
          if ((!o.frg || b.frg === 1) && gi > busyUntil && j + 1 < bars.length) { const t = sim(bars, j + 1, 1, Math.min(L.extL, L.zb) - 0.1 * atr0, o, ins, L.src); if (t) { trades.push(t); busyUntil = i0 + t.exitJ; } }
        }
        // ----- Short: von unten in die Zone, Abweisung nach unten
        if (b.c < L.zb) L.belowSeen = true;
        if (L.tS) {
          L.extS = Math.max(L.extS, b.h);
          if (b.c > L.zt) { L.tS = false; L.belowSeen = false; }
        } else if (L.belowSeen && b.h >= L.zb && !L.doneS) { L.tS = true; L.extS = b.h; }
        if (L.tS && b.c < L.zb && b.c < b.o) {
          L.tS = false; L.doneS = true;
          if ((!o.frg || b.frg === -1) && gi > busyUntil && j + 1 < bars.length) { const t = sim(bars, j + 1, -1, Math.max(L.extS, L.zt) + 0.1 * atr0, o, ins, L.src); if (t) { trades.push(t); busyUntil = i0 + t.exitJ; } }
        }
      }
    }
  }
  return trades;
}
function sim(bars, j, dir, stop, o, ins, src) {
  const e = bars[j], entry = e.o, risk = (entry - stop) * dir;
  if (!(risk > 0)) return null;
  const tgt = entry + dir * o.rr * risk, cost = ins.cost * (o.costX ?? 1);
  let R = null, k = j;
  for (; k < bars.length; k++) {
    const b = bars[k];
    if (b.min >= 22 * 60) { R = ((bars[k].o - entry) * dir) / risk; break; } // Zeitausstieg 22:00 Berlin
    if (dir === 1 ? b.l <= stop : b.h >= stop) { R = -1; break; }
    if (dir === 1 ? b.h >= tgt : b.l <= tgt) { R = o.rr; break; }
  }
  if (R === null) { k = bars.length - 1; R = ((bars[k].c - entry) * dir) / risk; }
  return { day: e.day, min: e.min, dir, src, R: R - cost / risk, Rg: R, riskPct: risk / entry, exitJ: k };
}

// ---------------------------------------------------------------- Auswertung
function stats(T) {
  const n = T.length;
  if (!n) return { n: 0 };
  const r = T.map((t) => t.R), mean = r.reduce((a, x) => a + x, 0) / n;
  const sd = Math.sqrt(r.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, n - 1));
  const win = T.filter((t) => t.R > 0).length / n, gp = r.filter((x) => x > 0).reduce((a, x) => a + x, 0), gl = -r.filter((x) => x < 0).reduce((a, x) => a + x, 0);
  let eq = 0, peak = 0, dd = 0;
  for (const x of r) { eq += x; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return { n, win: +win.toFixed(3), mean: +mean.toFixed(3), sum: +(mean * n).toFixed(1), pf: gl ? +(gp / gl).toFixed(2) : null, t: +((mean / (sd || 1)) * Math.sqrt(n)).toFixed(2), maxDD: +dd.toFixed(1), meanGross: +(T.reduce((a, t) => a + t.Rg, 0) / n).toFixed(3) };
}
const by = (T, f) => { const m = {}; for (const t of T) (m[f(t)] = m[f(t)] || []).push(t); return Object.fromEntries(Object.entries(m).sort().map(([k, v]) => [k, stats(v)])); };

const VARIANTS = [
  { id: 'HAUPT: Zone 1/4 ATR, CRV 2, Freigabe an', k: 0.25, rr: 2, frg: true, lv: 'DWM' },
  { id: 'ohne Freigabe (Vergleich)', k: 0.25, rr: 2, frg: false, lv: 'DWM' },
  { id: 'Zone 1/2 ATR', k: 0.5, rr: 2, frg: true, lv: 'DWM' },
  { id: 'CRV 1,5', k: 0.25, rr: 1.5, frg: true, lv: 'DWM' },
  { id: 'CRV 3', k: 0.25, rr: 3, frg: true, lv: 'DWM' },
  { id: 'nur Vortages-POC', k: 0.25, rr: 2, frg: true, lv: 'D' },
  { id: 'nur Wochen-POC', k: 0.25, rr: 2, frg: true, lv: 'W' },
  { id: 'nur Monats-POC', k: 0.25, rr: 2, frg: true, lv: 'M' },
  { id: 'Stress: doppelte Kosten', k: 0.25, rr: 2, frg: true, lv: 'DWM', costX: 2 },
];

const res = { at: new Date().toISOString(), regeln: 'siehe Kopf von dienst/backtest_poc.mjs', zeitraum: FROM + '-' + NOWY, varianten: {} };
const all = Object.fromEntries(VARIANTS.map((v) => [v.id, []]));
for (const ins of MARKETS) {
  const rows = await load(ins);
  if (rows.length < 5000) { console.log(ins.name, 'zu wenig Daten', rows.length); continue; }
  const P = prepare(rows);
  console.log(ins.name, 'Kerzen', P.B.length, 'Tage', P.days.order.length);
  for (const v of VARIANTS) {
    const T = run(P, ins, v).map((t) => ({ ...t, m: ins.name }));
    all[v.id].push(...T);
  }
}
for (const v of VARIANTS) {
  const T = all[v.id].sort((a, b) => (a.day + String(a.min).padStart(4, '0') < b.day + String(b.min).padStart(4, '0') ? -1 : 1));
  const third = Math.ceil(T.length / 3);
  res.varianten[v.id] = {
    gesamt: stats(T),
    drittel: [stats(T.slice(0, third)), stats(T.slice(third, 2 * third)), stats(T.slice(2 * third))],
    jahr: by(T, (t) => t.day.slice(0, 4)),
    markt: by(T, (t) => t.m),
    richtung: by(T, (t) => (t.dir === 1 ? 'Long' : 'Short')),
    poc: by(T, (t) => t.src),
    uhrzeit: by(T, (t) => (t.min < 9 * 60 ? 'vor 9' : t.min < 15 * 60 + 30 ? '9-15:30' : t.min < 18 * 60 ? '15:30-18' : 'ab 18')),
  };
  const g = res.varianten[v.id].gesamt;
  console.log(`${v.id.padEnd(42)} n ${String(g.n).padStart(5)}  Treffer ${(g.win * 100).toFixed(1)}%  Schnitt ${g.mean} R (brutto ${g.meanGross})  Summe ${g.sum} R  PF ${g.pf}  t ${g.t}  maxDD ${g.maxDD} R`);
}
writeFileSync(process.env.SYNTH ? '/tmp/backtest-poc-synth.json' : 'dienst/backtest-poc.json', JSON.stringify(res, null, 1));
