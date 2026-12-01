// Prueft die Marktstruktur aus trade/tradingview-levels.txt (Abschnitt 6).
// runStructure() ist eine Nachbildung des Pine-Codes: gleiche Schritte, gleiche Reihenfolge je Kerze.
// Aufruf: node trade/tests/test_struktur.mjs   (Exit-Code 1 bei einem Fehler)
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- Nachbildung
export function atr(bars, len = 14) {
  const n = bars.length, tr = [], out = new Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    tr.push(i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)));
  }
  let prev = NaN;
  for (let i = len - 1; i < n; i++) {
    if (i === len - 1) { let s = 0; for (let k = 0; k < len; k++) s += tr[k]; prev = s / len; }
    else prev = (prev * (len - 1) + tr[i]) / len;
    out[i] = prev;
  }
  return out;
}

export function runStructure(bars, opt = {}) {
  const L = opt.piv ?? 3, FVGN = opt.fvgN ?? 2, FVGL = opt.fvgL ?? 80, BUF = opt.buf ?? 0.1;
  const IL = opt.idmL ?? 1, RR = opt.rr ?? 2, EXP = opt.exp ?? 30, SWREQ = opt.sweepReq ?? true, SET = opt.set ?? true;
  const n = bars.length, A = atr(bars);
  // Pivot-Regel: links strikt niedriger, rechts nicht hoeher (Hoch); spiegelbildlich beim Tief
  const isPH = (j, k) => {
    if (j - k < 0 || j + k >= n) return false;
    for (let m = j - k; m < j; m++) if (bars[m].h >= bars[j].h) return false;
    for (let m = j + 1; m <= j + k; m++) if (bars[m].h > bars[j].h) return false;
    return true;
  };
  const isPL = (j, k) => {
    if (j - k < 0 || j + k >= n) return false;
    for (let m = j - k; m < j; m++) if (bars[m].l <= bars[j].l) return false;
    for (let m = j + 1; m <= j + k; m++) if (bars[m].l < bars[j].l) return false;
    return true;
  };
  const out = { events: [], sweeps: [], idm: [], fvg: [], trades: [], setups: [], fvgOpen: 0, maxFvgOpen: 0 };
  let shP = NaN, shI = NaN, shO = false, slP = NaN, slI = NaN, slO = false, tr = 0;
  let shSw = false, slSw = false;
  let ihP = NaN, ihI = NaN, ihO = false, ilP = NaN, ilI = NaN, ilO = false;
  let swLB = -1000, swLE = NaN, swHB = -1000, swHE = NaN;
  const phA = [], plA = [], fvs = [];
  let aD = 0, aE = NaN, aS = NaN, aB = 0;
  let tD = 0, tE = NaN, tS = NaN, tT = NaN, tRR = NaN, tB = 0;

  for (let i = 0; i < n; i++) {
    const c = bars[i], at = A[i];
    let evUp = false, evDn = false;

    // 1) Swings bestaetigen
    if (i - L >= 0 && isPH(i - L, L)) { shP = bars[i - L].h; shI = i - L; shO = true; shSw = false; phA.push(shP); if (phA.length > 40) phA.shift(); }
    if (i - L >= 0 && isPL(i - L, L)) { slP = bars[i - L].l; slI = i - L; slO = true; slSw = false; plA.push(slP); if (plA.length > 40) plA.shift(); }

    // 2) Idm-Kandidaten (Pivot-Laenge 1)
    const p1h = (i - IL >= IL && isPH(i - IL, IL)) ? bars[i - IL].h : NaN;
    const p1l = (i - IL >= IL && isPL(i - IL, IL)) ? bars[i - IL].l : NaN;
    if (!isNaN(p1l) && !isNaN(slP) && tr === 1 && p1l > slP) { ilP = p1l; ilI = i - IL; ilO = true; }
    if (!isNaN(p1h) && !isNaN(shP) && tr === -1 && p1h < shP) { ihP = p1h; ihI = i - IL; ihO = true; }

    // 3) Bruch und Sweep (vor den Aenderungen dieser Kerze)
    const bUp = shO && c.c > shP;
    const bDn = slO && c.c < slP;
    const sUp = shO && !shSw && !bUp && c.h > shP;
    const sDn = slO && !slSw && !bDn && c.l < slP;

    // 4) Strukturbruch
    if (bUp) { out.events.push({ dir: 1, kind: tr === 1 ? 'Bos' : 'MSs', bar: i, level: shP, swingBar: shI }); tr = 1; shO = false; ilO = false; ihO = false; evUp = true; }
    if (bDn) { out.events.push({ dir: -1, kind: tr === -1 ? 'Bos' : 'MSs', bar: i, level: slP, swingBar: slI }); tr = -1; slO = false; ilO = false; ihO = false; evDn = true; }

    // 5) Sweep-Extrem nachfuehren, LiQ
    if (!isNaN(swLE) && i - swLB <= 60) swLE = Math.min(swLE, c.l);
    if (!isNaN(swHE) && i - swHB <= 60) swHE = Math.max(swHE, c.h);
    if (sUp) { shSw = true; swHB = i; swHE = c.h; out.sweeps.push({ dir: -1, bar: i, level: shP }); }
    if (sDn) { slSw = true; swLB = i; swLE = c.l; out.sweeps.push({ dir: 1, bar: i, level: slP }); }

    // 6) Idm
    if (ilO && c.l < ilP) { ilO = false; out.idm.push({ dir: 1, bar: i, level: ilP }); }
    if (ihO && c.h > ihP) { ihO = false; out.idm.push({ dir: -1, bar: i, level: ihP }); }

    // 7) geholte Liquiditaet ist kein Ziel mehr
    for (let k = phA.length - 1; k >= 0; k--) if (c.h > phA[k]) phA.splice(k, 1);
    for (let k = plA.length - 1; k >= 0; k--) if (c.l < plA[k]) plA.splice(k, 1);

    // 8) FvG
    for (let k = fvs.length - 1; k >= 0; k--) {
      const g = fvs[k];
      const filled = (g.d === 1 && c.l <= g.b) || (g.d === -1 && c.h >= g.t);
      if (filled || i - g.i > FVGL) fvs.splice(k, 1);
    }
    if (i >= 2) {
      const a2 = bars[i - 2];
      if (c.l > a2.h) { const g = { t: c.l, b: a2.h, d: 1, i: i - 2 }; fvs.push(g); out.fvg.push({ ...g, bar: i }); }
      else if (c.h < a2.l) { const g = { t: a2.l, b: c.h, d: -1, i: i - 2 }; fvs.push(g); out.fvg.push({ ...g, bar: i }); }
      if (fvs.length > 0) {
        const nU = fvs.filter((g) => g.d === 1).length, nD = fvs.length - nU;
        if (nU > FVGN || nD > FVGN) { const dT = nU > FVGN ? 1 : -1; fvs.splice(fvs.findIndex((g) => g.d === dT), 1); }
      }
    }
    out.maxFvgOpen = Math.max(out.maxFvgOpen, fvs.filter((g) => g.d === 1).length, fvs.filter((g) => g.d === -1).length);

    // 9) Einstieg, Teil 1: laufender Trade -> Stop oder Ziel?
    if (tD !== 0) {
      const lg = tD === 1;
      if ((lg && c.l <= tS) || (!lg && c.h >= tS)) { out.trades.push({ dir: tD, entry: tE, stop: tS, target: tT, rr: tRR, bar: tB, close: i, R: -1 }); tD = 0; }
      else if ((lg && c.h >= tT) || (!lg && c.l <= tT)) { out.trades.push({ dir: tD, entry: tE, stop: tS, target: tT, rr: tRR, bar: tB, close: i, R: tRR }); tD = 0; }
    }

    // 10) Einstieg, Teil 2: wartender Einstieg
    if (aD !== 0) {
      const ag = aD === 1;
      if ((ag && c.l <= aS) || (!ag && c.h >= aS)) { out.setups.push({ dir: aD, bar: aB, at: i, status: 'ungueltig' }); aD = 0; }
      else if (i - aB > EXP) { out.setups.push({ dir: aD, bar: aB, at: i, status: 'verfallen' }); aD = 0; }
      else if ((ag && c.l <= aE) || (!ag && c.h >= aE)) {
        let tg = NaN;
        if (ag) { for (const pv of phA) if (pv > aE && (isNaN(tg) || pv < tg)) tg = pv; }
        else { for (const pw of plA) if (pw < aE && (isNaN(tg) || pw > tg)) tg = pw; }
        const rsk = Math.abs(aE - aS), rwd = isNaN(tg) ? NaN : Math.abs(tg - aE);
        const dOld = aD;
        aD = 0;
        if (!isNaN(tg) && rsk > 0 && rwd / rsk >= RR) {
          tD = dOld; tE = aE; tS = aS; tT = tg; tRR = rwd / rsk; tB = i;
          out.setups.push({ dir: dOld, bar: aB, at: i, status: 'aktiv' });
        } else out.setups.push({ dir: dOld, bar: aB, at: i, status: 'crv' });
      }
    }

    // 11) Einstieg, Teil 3: neuer wartender Einstieg
    if (SET && aD === 0 && tD === 0 && (evUp || evDn)) {
      const cD = evUp ? 1 : -1;
      const swB = cD === 1 ? swLB : swHB;
      const swRec = swB >= i - 30;
      if (swRec || !SWREQ) {
        const zS = swRec ? swB : i - 30;
        let cE = NaN, cSz = 0;
        for (let k = 0; k < fvs.length; k++) {
          const gSz = fvs[k].t - fvs[k].b;
          if (fvs[k].d === cD && fvs[k].i >= zS && gSz >= 0.3 * at && gSz > cSz) { cSz = gSz; cE = (fvs[k].t + fvs[k].b) / 2; }
        }
        if (isNaN(cE)) {
          for (let j = 1; j <= 10; j++) {
            if (i - j < 0) break;
            const bj = bars[i - j];
            if (i - j >= zS && ((cD === 1 && bj.c < bj.o) || (cD === -1 && bj.c > bj.o))) { cE = cD === 1 ? bj.h : bj.l; break; }
          }
        }
        const cB = swRec ? (cD === 1 ? swLE : swHE) : (cD === 1 ? slP : shP);
        const cS = cD === 1 ? cB - BUF * at : cB + BUF * at;
        if (!isNaN(cE) && !isNaN(cS)) {
          const side = cD === 1 ? (cS < cE && cE < c.c) : (cS > cE && cE > c.c);
          if (side) { aD = cD; aE = cE; aS = cS; aB = i; }
        }
      }
    }
  }
  out.fvgOpen = fvs.length;
  out.endState = { trend: tr, armed: aD, active: tD };
  return out;
}

// ---------------------------------------------------------------- Testdaten
const bar = (o, h, l, c) => ({ o, h, l, c });

// Wegpunkte [Index, Kurs, 'H' | 'L'?]: H = Hoch (Kerze bekommt Hoch +1), L = Tief (Tief -1)
export function path(wps, wick = 0.2) {
  const last = wps[wps.length - 1][0], close = new Array(last + 1);
  for (let s = 0; s < wps.length - 1; s++) {
    const [i0, p0] = wps[s], [i1, p1] = wps[s + 1];
    for (let i = i0; i <= i1; i++) close[i] = p0 + ((p1 - p0) * (i - i0)) / (i1 - i0);
  }
  const bars = [];
  for (let i = 0; i <= last; i++) {
    const o = i === 0 ? close[0] : close[i - 1], c = close[i];
    let h = Math.max(o, c) + wick, l = Math.min(o, c) - wick;
    const w = wps.find((x) => x[0] === i);
    if (w && w[2] === 'H') h = w[1] + 1;
    if (w && w[2] === 'L') l = w[1] - 1;
    bars.push(bar(o, h, l, c));
  }
  return bars;
}

// Szenario E: Tief wird geholt (Sweep), Bruch nach oben, FvG, Rücksetzer, Ziel bei 118
function scenarioBars({ bigGap = true, invalid = false, flat = false, noTarget = false } = {}) {
  const b = path([[0, 100], [5, 110, 'H'], [10, 96, 'L'], [13, 99]]);
  b.push(bar(99, 99.5, 93, 97));           // 14 Sweep des Tiefs (Docht bis 93, Schluss 97)
  b.push(bar(97, 99, 96.5, 98.5));         // 15
  b.push(bar(98.5, 101, 98.2, 100.8));     // 16
  b.push(bar(100.8, 106, 101.5, 105.5));   // 17 FvG: Tief 101,5 über Hoch von Kerze 15 (99)
  b.push(bar(105.5, 107, 103.2, 105));     // 18 kleinere Lücke (2,2) als die erste (2,5)
  b.push(bar(105, 112, 104.5, 111.5));     // 19 Schluss über 111 -> MSs aufwärts
  b.push(bar(111.5, 112, 109, 110));       // 20
  b.push(bar(110, 110.5, 107, 108));       // 21
  b.push(bar(108, 109, 106, 107));         // 22
  if (noTarget) {
    b.push(bar(107, 112.8, 106.5, 111));   // 23 Hoch 112,8 (kleinstes Ziel)
    b.push(bar(111, 111.5, 110, 110.5));   // 24
    b.push(bar(110.5, 112, 109, 111.5));   // 25
    b.push(bar(111.5, 112, 108, 109));     // 26
  } else {
    b.push(bar(107, 118, 106.5, 117));     // 23 Hoch 118 (Ziel)
    b.push(bar(117, 117.5, 110, 111));     // 24
    b.push(bar(111, 113, 109, 112));       // 25
    b.push(bar(112, 112.5, 108, 109));     // 26
  }
  if (flat) { for (let i = 27; i <= 60; i++) b.push(bar(112, 112.5, 111.5, 112)); return b; }
  b.push(bar(109, 109.5, invalid ? 91 : 104, invalid ? 105 : 105)); // 27 Rücksetzer (bei invalid: Stop getroffen)
  b.push(bar(105, 106, 100, 101));         // 28 Rücksetzer erreicht Einstieg 100,25
  b.push(bar(101, 101.5, 99, 100.5));      // 29
  b.push(bar(100.5, 119, 100.8, 118.5));   // 30 Ziel 118 erreicht
  return b;
}

// ---------------------------------------------------------------- Pruefungen
const checks = [];
const check = (name, fn) => checks.push({ name, fn });

check('A: Bruch nach oben ist ein MSs auf dem letzten Swing-Hoch', () => {
  const b = path([[0, 100], [5, 110, 'H'], [10, 96, 'L'], [16, 108], [20, 112], [22, 114]]);
  const o = runStructure(b);
  const ev = o.events.find((e) => e.dir === 1);
  assert.ok(ev, 'Bruch nach oben erkannt');
  assert.equal(ev.kind, 'MSs');
  assert.equal(ev.level, b[5].h);
  assert.equal(ev.swingBar, 5);
  assert.ok(ev.bar >= 17 && ev.bar <= 20, 'Bruch in der richtigen Kerze');
});

check('B: Docht über dem Hoch, Schluss darunter = LiQ, kein Bruch', () => {
  const b = path([[0, 100], [5, 110, 'H'], [10, 96, 'L'], [14, 109]]);
  b[14] = bar(108, 112, 107, 109);
  const o = runStructure(b);
  assert.equal(o.events.length, 0, 'kein Strukturbruch');
  assert.ok(o.sweeps.some((s) => s.dir === -1 && s.bar === 14 && s.level === b[5].h), 'LiQ am Hoch erkannt');
});

check('C: Bruch nach unten nach Aufwärtstrend ist ein MSs auf dem Swing-Tief', () => {
  const b = path([[0, 100], [5, 110, 'H'], [10, 96, 'L'], [16, 108], [20, 112], [24, 100], [28, 92]]);
  const o = runStructure(b);
  const down = o.events.find((e) => e.dir === -1);
  assert.ok(down, 'Bruch nach unten erkannt');
  assert.equal(down.kind, 'MSs');
  assert.equal(down.level, b[10].l);
});

check('D: FvG entsteht aus drei Kerzen und verschwindet, wenn er gefüllt wird', () => {
  const b = [
    bar(100, 100, 99.8, 100),
    bar(100, 103, 99.9, 102.8),
    bar(102.8, 104, 102.0, 103.8),
    bar(103.8, 105, 103.5, 104.5),
    bar(104.5, 104.8, 99.5, 99.8),
  ];
  const o = runStructure(b);
  assert.equal(o.fvg.length, 2, 'zwei Lücken');
  assert.deepEqual(o.fvg.map((g) => [g.d, g.b, g.t]), [[1, 100, 102], [1, 103, 103.5]]);
  assert.equal(o.fvgOpen, 0, 'beide gefüllt');
});

check('E: Sweep, Bruch, FvG-Rücksetzer, Ziel getroffen -> Gewinn mit CRV', () => {
  const o = runStructure(scenarioBars());
  assert.ok(o.sweeps.some((s) => s.dir === 1 && s.bar === 14), 'LiQ am Tief bei Kerze 14');
  assert.equal(o.events[0].kind, 'MSs');
  assert.equal(o.events[0].bar, 19);
  assert.equal(o.trades.length, 1, 'ein Trade');
  const t = o.trades[0];
  assert.equal(t.dir, 1);
  assert.ok(Math.abs(t.entry - 100.25) < 1e-9, 'Einstieg in der Mitte des FvG');
  assert.ok(t.stop < t.entry && t.stop > 90, 'Stop unter dem Sweep');
  assert.ok(t.target === 118, 'Ziel ist die offene Liquidität bei 118');
  assert.ok(t.rr >= 2, 'CRV mindestens 2');
  assert.equal(t.R, t.rr, 'Gewinn in R = CRV');
  assert.equal(t.close, 30);
});

check('F: Stop vor dem Einstieg macht das Setup ungültig (kein Trade)', () => {
  const o = runStructure(scenarioBars({ invalid: true }));
  assert.equal(o.trades.length, 0);
  assert.equal(o.setups[0].status, 'ungueltig');
});

check('G: Einstieg wird nicht erreicht -> verfällt nach Ablauf', () => {
  const o = runStructure(scenarioBars({ flat: true }));
  assert.equal(o.trades.length, 0);
  assert.equal(o.setups[0].status, 'verfallen');
});

check('H: kein ausreichendes Ziel (CRV unter 2) -> kein Trade', () => {
  const o = runStructure(scenarioBars({ noTarget: true }));
  assert.equal(o.trades.length, 0);
  assert.equal(o.setups[0].status, 'crv');
});

check('I: Spiegelbild der Szenario E ergibt den Short-Spiegel (gleiche R)', () => {
  const base = runStructure(scenarioBars());
  const mirror = scenarioBars().map((x) => bar(200 - x.o, 200 - x.l, 200 - x.h, 200 - x.c));
  const m = runStructure(mirror);
  assert.equal(m.trades.length, base.trades.length);
  assert.equal(m.trades[0].dir, -1);
  assert.ok(Math.abs(m.trades[0].R - base.trades[0].R) < 1e-9, 'gleiches R');
  assert.ok(Math.abs(200 - m.trades[0].entry - base.trades[0].entry) < 1e-9, 'gleicher Einstieg (gespiegelt)');
  assert.equal(m.events[0].dir, -1);
});

check('J: ein Trade gleichzeitig; kein neuer Trade, solange einer läuft', () => {
  const o = runStructure(scenarioBars());
  for (let k = 1; k < o.trades.length; k++) assert.ok(o.trades[k].bar > o.trades[k - 1].close);
  assert.ok(o.setups.filter((s) => s.status === 'aktiv').length === o.trades.length);
});

// Zufallsläufe: Pruefungen, die bei jedem Lauf gelten muessen
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function randomBars(seed, n = 600) {
  const rnd = mulberry32(seed), bars = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const trend = Math.sin(i / 70 + seed) * 0.0012;
    const c = o * (1 + (rnd() - 0.5) * 0.012 + trend);
    const h = Math.max(o, c) + rnd() * 0.006 * o, l = Math.min(o, c) - rnd() * 0.006 * o;
    bars.push(bar(o, h, l, c));
    p = c;
  }
  return bars;
}

function invariants(bars, o, RR = 2, L = 3, maxF = 2) {
  for (const e of o.events) {
    if (e.dir === 1) {
      assert.ok(bars[e.bar].c > e.level, 'Bruch nach oben: Schluss über dem Level');
      for (let k = e.swingBar + L; k < e.bar; k++) assert.ok(bars[k].c <= e.level, 'Level vorher nicht gebrochen');
    } else {
      assert.ok(bars[e.bar].c < e.level, 'Bruch nach unten: Schluss unter dem Level');
      for (let k = e.swingBar + L; k < e.bar; k++) assert.ok(bars[k].c >= e.level, 'Level vorher nicht gebrochen');
    }
  }
  for (const s of o.sweeps) {
    if (s.dir === -1) assert.ok(bars[s.bar].h > s.level && bars[s.bar].c <= s.level, 'LiQ Hoch: Docht darüber, Schluss darunter');
    else assert.ok(bars[s.bar].l < s.level && bars[s.bar].c >= s.level, 'LiQ Tief: Docht darunter, Schluss darüber');
  }
  for (const t of o.trades) {
    const lg = t.dir === 1;
    assert.ok(lg ? t.stop < t.entry && t.entry < t.target : t.target < t.entry && t.entry < t.stop, 'Lage von Stop, Einstieg, Ziel');
    assert.ok(t.rr >= RR - 1e-9, 'CRV eingehalten');
    assert.ok(t.R === -1 || Math.abs(t.R - t.rr) < 1e-9, 'Ergebnis ist -1R oder CRV');
    const b0 = bars[t.bar];
    assert.ok(lg ? b0.l <= t.entry : b0.h >= t.entry, 'Einstieg in der Eröffnungskerze berührt');
    for (let k = t.bar + 1; k < t.close; k++) {
      const x = bars[k];
      assert.ok(lg ? (x.l > t.stop && x.h < t.target) : (x.h < t.stop && x.l > t.target), 'vor dem Ende nichts getroffen');
    }
    const xc = bars[t.close];
    if (t.R === -1) assert.ok(lg ? xc.l <= t.stop : xc.h >= t.stop, 'Verlust: Stop getroffen');
    else assert.ok(lg ? xc.h >= t.target : xc.l <= t.target, 'Gewinn: Ziel getroffen');
  }
  for (let k = 1; k < o.trades.length; k++) assert.ok(o.trades[k].bar > o.trades[k - 1].close, 'keine überlappenden Trades');
  assert.ok(o.maxFvgOpen <= maxF, `FvG je Richtung höchstens ${maxF} offen`);
}

check('K: Zufallsläufe (200 Serien x 600 Kerzen, Voll und Sauber): alle Prüfungen gelten', () => {
  let events = 0, sweeps = 0, trades = 0, setups = 0;
  for (let seed = 1; seed <= 200; seed++) for (const cf of [{ piv: 3, fvgN: 2 }, { piv: 5, fvgN: 1, idmL: 2 }, { piv: 8, fvgN: 1, idmL: 3 }, { piv: 2, fvgN: 1, idmL: 1 }]) {
    const bars = randomBars(seed);
    const o = runStructure(bars, cf);
    invariants(bars, o, 2, cf.piv, cf.fvgN);
    events += o.events.length; sweeps += o.sweeps.length; trades += o.trades.length; setups += o.setups.length;
  }
  assert.ok(events > 500 && sweeps > 200, 'Zufallsläufe haben genug Ereignisse');
  console.log(`      Ereignisse ${events}, LiQ ${sweeps}, Einstiege ${trades}, Setups ${setups}`);
});

check('L: Spiegeltest auf Zufallsläufen: Hoch/Tief vertauscht ergibt gleiche Anzahl Ereignisse', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const bars = randomBars(seed);
    const m = bars.map((x) => bar(200 - x.o, 200 - x.l, 200 - x.h, 200 - x.c));
    const a = runStructure(bars), b = runStructure(m);
    assert.equal(b.events.length, a.events.length, `Serie ${seed}: Ereignisse`);
    assert.equal(b.sweeps.length, a.sweeps.length, `Serie ${seed}: LiQ`);
    assert.equal(b.trades.length, a.trades.length, `Serie ${seed}: Einstiege`);
    a.trades.forEach((t, k) => assert.ok(Math.abs(t.R - b.trades[k].R) < 1e-9, `Serie ${seed}: R`));
  }
});

check('M: Pine-Lint — keine doppelten Funktions-/Methodennamen im Abschnitt', async () => {
  const { readFileSync } = await import('node:fs');
  const url = new URL('../tradingview-levels.txt', import.meta.url);
  const src = readFileSync(url, 'utf8');
  const seen = {};
  src.split('\n').forEach((l, i) => {
    const m = l.match(/^(?:method\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*=>/);
    if (m) (seen[m[1]] = seen[m[1]] || []).push(i + 1);
  });
  for (const [name, ls] of Object.entries(seen)) assert.equal(ls.length, 1, `${name} mehrfach definiert (Zeilen ${ls.join(', ')})`);
  assert.ok(!/\bmethod\s/.test(src.split('// 6 · MARKTSTRUKTUR')[1] || ''), 'Abschnitt 6 nutzt keine Methoden');
});

export async function runAll() {
let failed = 0;
for (const c of checks) {
  try {
    await c.fn();
    console.log('ok   ' + c.name);
  } catch (e) {
    failed++;
    console.log('FEHL ' + c.name + '\n      ' + (e.message || e).toString().split('\n').join('\n      '));
  }
}
console.log(failed ? `\n${failed} Prüfung(en) fehlgeschlagen` : `\nAlle ${checks.length} Prüfungen bestanden`);
return failed;
}
if (process.argv[1] && process.argv[1].endsWith('test_struktur.mjs')) {
  process.exit((await runAll()) ? 1 : 0);
}
