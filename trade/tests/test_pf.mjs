// Prüft Abschnitt 14 (Profi-Filter) aus trade/tradingview-levels.txt: Sweep-Erkennung, Bewertung A/B/C,
// CVD-Divergenz, relatives Volumen (gleiche Uhrzeit), Session-Delta und Markt-Kopplung.
// Aufruf: node trade/tests/test_pf.mjs
import assert from 'node:assert/strict';

// Markt-Kopplung wie pfWD / pfWY
export function weights(ticker, type, currency, base) {
  const t = ticker.toUpperCase(), has = (x) => t.includes(x);
  const gold = has('XAU') || has('GOLD') || has('XAG') || has('SILVER');
  const fx = type === 'forex';
  const idx = ['NAS', 'NDX', 'US100', 'USTEC', 'TECH', 'SPX', 'US500', 'SP500', 'US30', 'DJI', 'DOW', 'US2000', 'RUT'].some(has);
  const cry = type === 'crypto' || has('BTC') || has('ETH');
  const wd = gold ? -1 : fx && currency === 'USD' ? -1 : fx && base === 'USD' ? 1 : cry ? -1 : 0;
  const wy = gold || idx ? -1 : 0;
  return { wd, wy };
}
export const trendOf = (c, e, e3) => (c == null || e3 == null ? 0 : c > e && e > e3 ? 1 : c < e && e < e3 ? -1 : 0);

// relatives Volumen: Ring je Uhrzeit-Fach, Durchschnitt der letzten n Einträge, mindestens 5
export class Rvol {
  constructor(buckets, n) { this.n = n; this.vb = new Array(buckets * 40).fill(0); this.vc = new Array(buckets).fill(0); this.vp = new Array(buckets).fill(0); }
  avg(b) { const c = Math.min(this.vc[b], this.n); let s = 0; for (let q = 1; q <= c; q++) s += this.vb[b * 40 + ((this.vp[b] - q + 40) % 40)]; return c >= 5 ? s / c : null; }
  store(b, v) { const wp = this.vp[b]; this.vb[b * 40 + wp] = v; this.vp[b] = (wp + 1) % 40; this.vc[b] = Math.min(this.vc[b] + 1, 40); }
}

// Bewertung wie pfRate
export function rate({ sd, frg, rv, rvMin = 1.3, ex, refLo, cvd, refC, imActive = false, score = 0, adrPct = null, inLN = true }) {
  const tOk = frg === sd, vOk = rv != null && rv >= rvMin;
  const cOk = sd === 1 ? ex < refLo && cvd > refC : ex > refLo && cvd < refC;
  const mOk = !imActive || score * sd >= 0, rOk = adrPct == null || adrPct < 85;
  const zOk = inLN;
  return { g: tOk && vOk && rOk && zOk ? (mOk ? 'A' : 'B') : 'C', tOk, vOk, cOk, mOk, rOk, zOk };
}

// Ablauf je abgeschlossener Kerze wie im Pine-Code.
// bars[i]: { t, o, h, l, c, v, atr, frg, adrPct, levels: [{p, n, sd, w}] (Stand nach Kerzenschluss), d? (Delta) }
export function run(bars, opt = {}) {
  const rvMin = opt.rvMin ?? 1.3, rvN = opt.rvN ?? 20, divL = opt.divL ?? 40, tfS = opt.tfS ?? 900;
  const B = 86400 / tfS, rv = new Rvol(B, rvN), out = [];
  let cvd = 0; const C = [];
  let pend = null, last = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const d = b.d ?? (b.v || 1) * (2 * (b.h > b.l ? (b.c - b.l) / (b.h - b.l) : 0.5) - 1);
    cvd += d; C.push(cvd);
    const bk = Math.floor((b.t % 86400000) / (tfS * 1000));
    const av = rv.avg(bk), rvB = av > 0 ? (b.v || 0) / av : null;
    rv.store(bk, b.v || 0);
    b.rv = rvB;
    if (i < 13) continue;
    const atr = b.atr, L = bars[i - 1].levels || [];
    let lo12 = Infinity, hi12 = -Infinity;
    for (let k = i - 12; k < i; k++) { lo12 = Math.min(lo12, bars[k].l); hi12 = Math.max(hi12, bars[k].h); }
    const find = (sd, needBack) => {
      let best = -1;
      L.forEach((lv, k) => {
        let ok = lv.sd === sd && (sd === 1 ? b.l < lv.p - 0.03 * atr && lo12 > lv.p : b.h > lv.p + 0.03 * atr && hi12 < lv.p);
        if (ok && needBack) ok = sd === 1 ? b.c > lv.p : b.c < lv.p;
        if (ok && (best < 0 || lv.w > L[best].w)) best = k;
      });
      if (best < 0) return null;
      let nm = L[best].n, cnt = 0;
      L.forEach((lv, k) => { if (k !== best && lv.sd === sd && Math.abs(lv.p - L[best].p) <= 0.35 * atr && cnt < 2 && !nm.includes(lv.n)) { nm += ' · ' + lv.n; cnt++; } });
      return { k: best, nm, p: L[best].p };
    };
    const ref = (sd) => { let idx = -1; for (let k = Math.max(0, i - divL); k < i; k++) if (idx < 0 || (sd === 1 ? bars[k].l <= bars[idx].l : bars[k].h >= bars[idx].h)) idx = k; return { lo: sd === 1 ? bars[idx].l : bars[idx].h, c: C[idx] }; };
    let sw = null;
    if (pend) {
      pend.x = pend.sd === 1 ? Math.min(pend.x, b.l) : Math.max(pend.x, b.h);
      pend.rv = Math.max(pend.rv ?? 0, rvB ?? 0);
      const back = pend.sd === 1 ? b.c > pend.p : b.c < pend.p;
      if (back) { sw = { sd: pend.sd, nm: pend.nm, ex: pend.x, rv: pend.rv, refLo: pend.refLo, refC: pend.refC, i0: pend.i }; pend = null; }
      else if (i - pend.i >= 2 || Math.abs(pend.x - pend.p) > 1.5 * atr) pend = null;
    }
    if (!sw && !pend) for (const sd of [1, -1]) {
      if (sw || pend) break;
      const f = find(sd, true), r = ref(sd);
      if (f) sw = { sd, nm: f.nm, ex: sd === 1 ? b.l : b.h, rv: rvB, refLo: r.lo, refC: r.c, i0: i };
      else { const g = find(sd, false); if (g) pend = { sd, p: g.p, nm: g.nm, i, x: sd === 1 ? b.l : b.h, rv: rvB, refLo: r.lo, refC: r.c }; }
    }
    if (sw) {
      // Abstand: nach einem A/B-Marker in derselben Richtung erst nach opt.cool Kerzen wieder (C blockiert nichts)
      const r = rate({ sd: sw.sd, frg: b.frg, rv: sw.rv, rvMin, ex: sw.ex, refLo: sw.refLo, cvd, refC: sw.refC, imActive: !!opt.im, score: opt.im ? opt.im(i) : 0, adrPct: b.adrPct, inLN: b.inLN ?? true });
      const blocked = r.g !== 'C' && last && last.sd === sw.sd && i - last.i < (opt.cool ?? 8);
      if (!blocked) { const o = { i, sd: sw.sd, nm: sw.nm, ex: sw.ex, i0: sw.i0, ...r }; out.push(o); if (r.g !== 'C') last = o; }
    }
  }
  return out;
}

// Session-Delta wie pfAV/pfAD usw.: Asia-Start setzt den Tag zurück
export function sessionDelta(bars) {
  const s = { A: [0, 0, false], L: [0, 0, false], N: [0, 0, false] };
  bars.forEach((b, i) => {
    const p = bars[i - 1] || {};
    if (b.inA && !p.inA) { s.A = [0, 0, true]; s.L = [0, 0, false]; s.N = [0, 0, false]; }
    if (b.inL && !p.inL) s.L = [0, 0, true];
    if (b.inN && !p.inN) s.N = [0, 0, true];
    for (const [k, f] of [['A', 'inA'], ['L', 'inL'], ['N', 'inN']]) if (b[f]) { s[k][0] += b.v; s[k][1] += b.d; }
  });
  return s;
}

let n = 0, ok = 0;
function check(name, fn) { n++; try { fn(); ok++; console.log('  ok   ' + name); } catch (e) { console.log('  FEHL ' + name + '\n       ' + e.message); } }

// synthetische 15-Min-Kerzen um 100, ATR 1
const T0 = Date.UTC(2026, 10, 2, 0, 0);
function series(n, f) { return Array.from({ length: n }, (_, i) => ({ t: T0 + i * 900000, o: 101, h: 101.6, l: 100.6, c: 101.2, v: 100, atr: 1, frg: 1, adrPct: 50, levels: [], ...f(i) })); }
const LV = [{ p: 100, n: 'Asia L', sd: 1, w: 2 }];

if (process.argv[1] && process.argv[1].endsWith('test_pf.mjs')) {
  console.log('Abschnitt 14 · Profi-Filter');

  check('A: Sweep auf einer Kerze (unter das Level, Schluss darüber) wird erkannt', () => {
    const b = series(30, () => ({ levels: LV }));
    Object.assign(b[20], { l: 99.5, c: 100.4, o: 100.8 });
    const r = run(b);
    assert.equal(r.length, 1); assert.equal(r[0].i, 20); assert.equal(r[0].sd, 1); assert.equal(r[0].nm, 'Asia L');
  });

  check('B: Level vor kurzem schon unterschritten (nicht frisch) → zweiter Stich zählt nicht', () => {
    const b = series(30, () => ({ levels: LV }));
    Object.assign(b[15], { l: 99.9 });
    Object.assign(b[20], { l: 99.5, c: 100.4 });
    const r = run(b);
    assert.equal(r.length, 1, 'nur der erste Stich'); assert.equal(r[0].i, 15);
    const b2 = series(30, () => ({ levels: LV }));
    Object.assign(b2[15], { l: 99.99 });
    Object.assign(b2[20], { l: 99.5, c: 100.4 });
    assert.equal(run(b2).length, 0, 'knapp angetestet (unter 0,03 ATR) macht das Level unfrisch, zählt aber nicht als Sweep');
  });

  check('C: Durchbruch ohne Rückkehr in 3 Kerzen → kein Sweep; Rückkehr auf Kerze 2 → Sweep mit tiefstem Extrem', () => {
    const b = series(30, () => ({ levels: LV }));
    Object.assign(b[20], { l: 99.4, c: 99.6, o: 100.7, h: 100.8 }); Object.assign(b[21], { l: 99.0, c: 99.3, h: 99.7 }); Object.assign(b[22], { l: 98.9, c: 99.2, h: 99.6 });
    for (let k = 23; k < 30; k++) Object.assign(b[k], { o: 99.2, h: 99.6, l: 98.8, c: 99.1 });
    assert.equal(run(b).length, 0, 'Durchbruch ist kein Sweep');
    const b2 = series(30, () => ({ levels: LV }));
    Object.assign(b2[20], { l: 99.4, c: 99.6, o: 100.7, h: 100.8 }); Object.assign(b2[21], { l: 99.2, c: 100.3, h: 100.5 });
    const r = run(b2);
    assert.equal(r.length, 1); assert.equal(r[0].i, 21); assert.equal(r[0].ex, 99.2);
  });

  check('D: Gegentrend ist immer C, egal wie gut Volumen und Delta sind', () => {
    assert.equal(rate({ sd: 1, frg: -1, rv: 3, ex: 99, refLo: 100, cvd: 50, refC: 0 }).g, 'C');
    assert.equal(rate({ sd: 1, frg: 0, rv: 3, ex: 99, refLo: 100, cvd: 50, refC: 0 }).g, 'C');
  });

  check('E: Stufen: Trend+Volumen+Platz = A, Markt dagegen = B, sonst C; CVD entscheidet nicht', () => {
    const base = { sd: 1, frg: 1, ex: 99, refLo: 100 };
    assert.equal(rate({ ...base, rv: 1.6, cvd: 10, refC: 0 }).g, 'A');
    assert.equal(rate({ ...base, rv: 1.6, cvd: -10, refC: 0 }).g, 'A', 'ohne CVD trotzdem A');
    assert.equal(rate({ ...base, rv: 1.0, cvd: 10, refC: 0 }).g, 'C', 'ohne Volumen C, auch mit CVD');
    assert.equal(rate({ ...base, rv: 1.6, cvd: 10, refC: 0, imActive: true, score: -1 }).g, 'B');
    assert.equal(rate({ ...base, rv: 1.6, cvd: 10, refC: 0, imActive: true, score: 1 }).g, 'A');
    assert.equal(rate({ ...base, rv: 1.6, cvd: 10, refC: 0, adrPct: 95 }).g, 'C', 'Tagesspanne aufgebraucht');
    assert.equal(rate({ ...base, rv: 1.6, cvd: 10, refC: 0, adrPct: 84 }).g, 'A');
    assert.equal(rate({ sd: -1, frg: -1, ex: 101, refLo: 100, rv: 2, cvd: -5, refC: 0 }).g, 'A', 'Short spiegelbildlich');
    assert.equal(rate({ ...base, rv: 1.6, cvd: 10, refC: 0, inLN: false }).g, 'C', 'nachts/Asia immer C');
  });

  check('F: CVD-Divergenz im Ablauf: tieferes Tief, aber Käufer stärker als beim alten Tief → CVD ✓', () => {
    const b = series(40, (i) => ({ levels: LV, d: 0 }));
    Object.assign(b[15], { l: 100.2, d: -500 });          // altes Tief mit starkem Verkauf
    for (let k = 16; k < 30; k++) b[k].d = 40;             // danach kaufen die Käufer
    Object.assign(b[30], { l: 99.5, c: 100.4, d: -50 });   // Sweep mit wenig Verkauf
    const r = run(b);
    assert.equal(r.length, 1); assert.equal(r[0].cOk, true);
    const b2 = series(40, (i) => ({ levels: LV, d: 0 }));
    Object.assign(b2[15], { l: 100.2, d: 0 });
    for (let k = 16; k < 30; k++) b2[k].d = -40;
    Object.assign(b2[30], { l: 99.5, c: 100.4, d: -300 });
    assert.equal(run(b2)[0].cOk, false, 'Verkäufer drücken weiter: keine Divergenz');
  });

  check('G: Relatives Volumen je Uhrzeit: erst ab 5 Tagen, Durchschnitt der letzten n Tage', () => {
    const r = new Rvol(96, 20);
    for (let d = 0; d < 4; d++) r.store(40, 100);
    assert.equal(r.avg(40), null);
    r.store(40, 200);
    assert.equal(r.avg(40), 120);
    for (let d = 0; d < 30; d++) r.store(40, 50);
    assert.equal(r.avg(40), 50, 'nur die letzten 20 zählen');
    assert.equal(r.avg(41), null, 'andere Uhrzeit unabhängig');
  });

  check('H: Sweep mit dem doppelten Volumen der Uhrzeit bekommt Vol ✓', () => {
    const tfS = 900, days = 8, perDay = 96, b = [];
    for (let i = 0; i < days * perDay; i++) b.push({ t: T0 + i * 900000, o: 101, h: 101.6, l: 100.6, c: 101.2, v: 100, atr: 1, frg: 1, adrPct: 50, levels: LV });
    const i = 7 * perDay + 40; Object.assign(b[i], { l: 99.5, c: 100.4, v: 210 });
    const r = run(b, { tfS });
    assert.equal(r.length, 1); assert.ok(Math.abs(b[i].rv - 2.1) < 1e-9); assert.equal(r[0].vOk, true);
  });

  check('I: Markt-Kopplung je Symbol', () => {
    assert.deepEqual(weights('EURUSD', 'forex', 'USD', 'EUR'), { wd: -1, wy: 0 });
    assert.deepEqual(weights('USDJPY', 'forex', 'JPY', 'USD'), { wd: 1, wy: 0 });
    assert.deepEqual(weights('EURGBP', 'forex', 'GBP', 'EUR'), { wd: 0, wy: 0 });
    assert.deepEqual(weights('XAUUSD', 'cfd', 'USD', 'XAU'), { wd: -1, wy: -1 });
    assert.deepEqual(weights('USATECHIDXUSD', 'cfd', 'USD', ''), { wd: 0, wy: -1 });
    assert.deepEqual(weights('NAS100', 'cfd', 'USD', ''), { wd: 0, wy: -1 });
    assert.deepEqual(weights('BTCUSD', 'crypto', 'USD', 'BTC'), { wd: -1, wy: 0 });
    assert.equal(trendOf(105, 104, 103), 1); assert.equal(trendOf(103, 104, 105), -1); assert.equal(trendOf(105, 104, 105), 0);
    // Gold-Long mit fallendem Dollar und fallenden Zinsen: Score +2 = stützt Long
    const w = weights('XAUUSD', 'cfd', 'USD', 'XAU'); assert.equal(w.wd * -1 + w.wy * -1, 2);
  });

  check('J: Session-Delta: Asia-Start beginnt den Tag neu, London und NY zählen nur in ihrer Zeit', () => {
    const b = [
      { inA: false, inL: false, inN: true, v: 10, d: 5 },
      { inA: true, v: 10, d: 4 }, { inA: true, v: 10, d: -2 },
      { inA: false, inL: true, v: 20, d: -10 }, { inL: true, inN: true, v: 20, d: 6 }, { inN: true, v: 10, d: 5 },
    ];
    const s = sessionDelta(b);
    assert.deepEqual(s.A, [20, 2, true]); assert.deepEqual(s.L, [40, -4, true]); assert.deepEqual(s.N, [30, 11, true]);
  });

  check('K: Nahe Level werden zu einem Sweep zusammengefasst, stärkstes zuerst', () => {
    const b = series(30, () => ({ levels: [...LV, { p: 99.8, n: 'PDL', sd: 1, w: 3 }] }));
    Object.assign(b[20], { l: 99.5, c: 100.4 });
    const r = run(b);
    assert.equal(r.length, 1); assert.equal(r[0].nm, 'PDL · Asia L', 'stärkstes Level zuerst, nahe Level zusammengefasst');
  });

  check('L: Nach einem A-Marker kein zweiter A in derselben Richtung innerhalb von 8 Kerzen; C blockiert nichts', () => {
    const lv2 = [{ p: 100, n: 'Asia L', sd: 1, w: 2 }, { p: 99.0, n: 'PDL', sd: 1, w: 3 }];
    const mk = (frg) => {
      const b = []; for (let i = 0; i < 8 * 96; i++) b.push({ t: T0 + i * 900000, o: 101, h: 101.6, l: 100.6, c: 101.2, v: 100, atr: 1, frg, adrPct: 50, levels: lv2 });
      const i0 = 7 * 96 + 40;
      Object.assign(b[i0], { l: 99.6, c: 100.4, v: 200 });
      for (let k = i0 + 1; k < i0 + 4; k++) Object.assign(b[k], { o: 100.4, h: 100.8, l: 99.9, c: 100.5 });
      Object.assign(b[i0 + 4], { o: 100.4, l: 98.6, c: 99.4, h: 100.5, v: 200 });
      return b;
    };
    const r = run(mk(1));
    assert.equal(r.length, 1, 'zweiter Sweep 4 Kerzen später wird nicht erneut markiert'); assert.equal(r[0].g, 'A');
    const r2 = run(mk(-1));
    assert.equal(r2.length, 2, 'C-Sweeps blockieren keine weiteren'); assert.ok(r2.every((x) => x.g === 'C'));
  });

  console.log(ok === n ? `Alle ${n} Prüfungen bestanden` : `${n - ok} von ${n} Prüfungen FEHLGESCHLAGEN`);
  process.exit(ok === n ? 0 : 1);
}
