// Prueft Abschnitt 13 (Volumenprofil rechts, sichtbarer Bereich) aus trade/tradingview-levels.txt.
// Aufruf: node trade/tests/test_vr.mjs
import assert from 'node:assert/strict';

// put: wie vrPut (kleinere Kerzen, sonst die Chart-Kerze); fine = anteilige Aufteilung (Bulk Volume Classification)
export function phi(z) {
  const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
  const er = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + er) : 0.5 * (1 - er);
}
export function put(store, bar, sub, useL, fine = false) {
  let sg = 0;
  if (useL && sub && sub.length > 1) {
    const mv = sub.map((s) => s.c - s.o), m = mv.reduce((a, x) => a + x, 0) / mv.length;
    sg = Math.sqrt(mv.reduce((a, x) => a + (x - m) ** 2, 0) / (mv.length - 1));
  }
  const f = fine && sg > 0;
  if (useL && sub && sub.length) for (const s of sub) { const mv = s.c - s.o; store.push({ h: s.h, l: s.l, v: s.v > 0 ? s.v : 1, t: bar.t, b: f ? phi(mv / sg) : mv > 0 ? 1 : mv < 0 ? 0 : 0.5 }); }
  else store.push({ h: bar.h, l: bar.l, v: bar.v > 0 ? bar.v : 1, t: bar.t, b: bar.h > bar.l ? (bar.c - bar.l) / (bar.h - bar.l) : 0.5 });
}
// Tabelle: Delta im Fenster und Absorption
export function windowDelta(store, t0, priceNow, priceStart, absPct) {
  let V = 0, D = 0;
  for (let k = store.length - 1; k >= 0 && store[k].t >= t0; k--) { V += store[k].v; D += store[k].v * (2 * store[k].b - 1); }
  if (!(V > 0)) return null;
  const pct = (D / V) * 100;
  return { pct, absUp: priceNow < priceStart && pct >= absPct, absDn: priceNow > priceStart && pct <= -absPct };
}
export function profile(store, left, right, rows, W) {
  let i0 = store.length;
  for (let k = store.length - 1; k >= 0; k--) { if (store[k].t < left) break; i0 = k; }
  const sel = store.slice(i0).filter((x) => x.t <= right);
  if (!sel.length) return null;
  const lo = Math.min(...sel.map((x) => x.l)), hi = Math.max(...sel.map((x) => x.h));
  if (!(hi > lo)) return null;
  const st = (hi - lo) / rows, vol = new Array(rows).fill(0), del = new Array(rows).fill(0);
  for (const x of sel) {
    const b0 = Math.min(rows - 1, Math.floor((x.l - lo) / st)), b1 = Math.min(rows - 1, Math.floor((x.h - lo) / st));
    const sh = x.v / (b1 - b0 + 1), sd = sh * (2 * (x.b ?? 0.5) - 1);
    for (let j = b0; j <= b1; j++) { vol[j] += sh; del[j] += sd; }
  }
  const mx = Math.max(...vol), pb = vol.indexOf(mx);
  return { lo, hi, vol, del, dSumPct: (del.reduce((a, x) => a + x, 0) / vol.reduce((a, x) => a + x, 0)) * 100, poc: lo + (pb + 0.5) * st, len: vol.map((v) => (v > 0 ? Math.max(1, Math.round((v / mx) * W)) : 0)), n: sel.length };
}

const checks = [];
const check = (n, f) => checks.push({ n, f });

check('A: nur Kerzen im sichtbaren Bereich zählen', () => {
  const s = [];
  for (let t = 0; t < 10; t++) put(s, { t, h: t < 5 ? 200 : 101, l: t < 5 ? 199 : 100, v: 10 }, null, false);
  const p = profile(s, 5, 9, 50, 30);
  assert.equal(p.n, 5);
  assert.ok(p.lo === 100 && p.hi === 101, 'alte Kerzen bei 200 sind nicht im Profil');
});

check('B: zurückgescrollt — Kerzen rechts vom sichtbaren Bereich zählen nicht', () => {
  const s = [];
  for (let t = 0; t < 10; t++) put(s, { t, h: t > 6 ? 300 : 101, l: t > 6 ? 299 : 100, v: 10 }, null, false);
  const p = profile(s, 2, 6, 50, 30);
  assert.equal(p.n, 5);
  assert.equal(p.hi, 101);
});

check('C: POC liegt beim meisten Volumen, längster Balken = volle Breite, kleinster mindestens 1', () => {
  const s = [];
  put(s, { t: 1, h: 110, l: 100, v: 10 }, null, false);
  put(s, { t: 2, h: 105.2, l: 104.8, v: 500 }, null, false);
  const p = profile(s, 0, 10, 100, 35);
  assert.ok(p.poc > 104.7 && p.poc < 105.3, 'POC ' + p.poc);
  assert.equal(Math.max(...p.len), 35);
  assert.equal(Math.min(...p.len.filter((x) => x > 0)), 1);
});

check('D: kleinere Kerzen genauer als die Chart-Kerze; ohne kleinere Daten wird die Chart-Kerze genommen', () => {
  const a = [], b = [];
  const bar = { t: 1, h: 110, l: 100, v: 100 };
  put(a, bar, [{ h: 101, l: 100, v: 90 }, { h: 110, l: 101, v: 10 }], true); // fast alles unten gehandelt
  put(b, bar, [], true); // keine kleineren Daten -> Chart-Kerze
  const pa = profile(a, 0, 5, 50, 30), pb = profile(b, 0, 5, 50, 30);
  assert.ok(pa.poc < 101.5, 'mit kleineren Kerzen liegt der POC unten: ' + pa.poc);
  assert.equal(b.length, 1, 'Rückfall auf die Chart-Kerze');
  assert.ok(Math.abs(pb.vol[0] - pb.vol[49]) < 1e-9, 'Chart-Kerze verteilt gleichmäßig');
});

check('E: Volumen 0 zählt als 1 (Profil nach Zeit statt leer)', () => {
  const s = []; put(s, { t: 1, h: 2, l: 1, v: 0 }, null, false);
  const p = profile(s, 0, 5, 10, 30);
  assert.ok(Math.abs(p.vol.reduce((x, y) => x + y, 0) - 1) < 1e-9);
});

check('F: Delta — steigende kleine Kerzen zählen als Kauf (grün), fallende als Verkauf (rot)', () => {
  const s = [];
  put(s, { t: 1, h: 102, l: 100, v: 100 }, [{ h: 101, l: 100, v: 60, o: 100, c: 101 }, { h: 102, l: 101, v: 40, o: 102, c: 101 }], true);
  const p = profile(s, 0, 5, 20, 30);
  assert.ok(p.del[2] > 0, 'unten Kaufüberhang');
  assert.ok(p.del[17] < 0, 'oben Verkaufsüberhang');
  assert.ok(Math.abs(p.dSumPct - 20) < 1e-9, 'gesamt +20 % (60 Kauf − 40 Verkauf von 100)');
});

check('G: Delta ohne kleinere Daten — Schluss am Hoch = Kauf, am Tief = Verkauf, Mitte = 0', () => {
  for (const [c, want] of [[110, 100], [100, -100], [105, 0]]) {
    const s = []; put(s, { t: 1, h: 110, l: 100, c, v: 10 }, [], true);
    assert.ok(Math.abs(profile(s, 0, 5, 10, 30).dSumPct - want) < 1e-9, 'Schluss ' + c);
  }
});

check('H: Spiegelbild — gespiegelte Kerzen ergeben genau das negative Delta', () => {
  const a = [], b = [];
  let seed = 3; const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let t = 0; t < 200; t++) {
    const o = 100 + r() * 5, c = 100 + r() * 5, h = Math.max(o, c) + r(), l = Math.min(o, c) - r(), v = 1 + r() * 9;
    put(a, { t, h, l, v }, [{ h, l, v, o, c }], true);
    put(b, { t, h: 200 - l, l: 200 - h, v }, [{ h: 200 - l, l: 200 - h, v, o: 200 - o, c: 200 - c }], true);
  }
  const pa = profile(a, 0, 999, 60, 30), pb = profile(b, 0, 999, 60, 30);
  assert.ok(Math.abs(pa.dSumPct + pb.dSumPct) < 1e-9);
});

check('I: Feine Methode — Phi ist korrekt und symmetrisch', () => {
  assert.ok(Math.abs(phi(0) - 0.5) < 1e-9);
  assert.ok(Math.abs(phi(1) - 0.8413) < 1e-3 && Math.abs(phi(-1) - 0.1587) < 1e-3);
  assert.ok(Math.abs(phi(2.5) + phi(-2.5) - 1) < 1e-9);
});

check('J: Feine Methode — kleine grüne Kerze zählt nur teilweise als Kauf, starke fast ganz', () => {
  const s = [];
  put(s, { t: 1, h: 110, l: 100, v: 30 }, [{ h: 101, l: 100, v: 10, o: 100, c: 100.2 }, { h: 106, l: 101, v: 10, o: 101, c: 106 }, { h: 106, l: 104, v: 10, o: 106, c: 104 }], true, true);
  assert.ok(s[0].b > 0.5 && s[0].b < 0.75, 'kleine grüne Kerze: ' + s[0].b.toFixed(2));
  assert.ok(s[1].b > 0.9, 'starke grüne Kerze: ' + s[1].b.toFixed(2));
  assert.ok(s[2].b < 0.4, 'rote Kerze überwiegend Verkauf: ' + s[2].b.toFixed(2));
});

check('K: Feine Methode — Spiegelbild ergibt genau das negative Delta', () => {
  const a = [], b = [];
  let seed = 7; const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let t = 0; t < 100; t++) {
    const sub = [], subM = [];
    for (let k = 0; k < 15; k++) { const o = 100 + r() * 4, c = 100 + r() * 4, h = Math.max(o, c) + r() * 0.3, l = Math.min(o, c) - r() * 0.3, v = 1 + r() * 9; sub.push({ o, c, h, l, v }); subM.push({ o: 200 - o, c: 200 - c, h: 200 - l, l: 200 - h, v }); }
    put(a, { t, h: 105, l: 99, v: 1 }, sub, true, true); put(b, { t, h: 101, l: 95, v: 1 }, subM, true, true);
  }
  assert.ok(Math.abs(profile(a, 0, 999, 60, 30).dSumPct + profile(b, 0, 999, 60, 30).dSumPct) < 1e-6);
});

check('L: Absorption — Kurs fällt, Käufer dominieren -> ▲; Kurs steigt, Verkäufer dominieren -> ▼; sonst keine', () => {
  const s = [{ t: 1, v: 10, b: 0.9 }, { t: 2, v: 10, b: 0.8 }];
  assert.equal(windowDelta(s, 1, 99, 100, 10).absUp, true);
  assert.equal(windowDelta(s, 1, 101, 100, 10).absUp, false);
  const d = [{ t: 1, v: 10, b: 0.1 }, { t: 2, v: 10, b: 0.2 }];
  assert.equal(windowDelta(d, 1, 101, 100, 10).absDn, true);
  assert.equal(windowDelta(d, 1, 99, 100, 10).absDn, false);
  assert.equal(windowDelta([{ t: 1, v: 10, b: 0.52 }], 1, 99, 100, 10).absUp, false, 'unter der Schwelle');
  assert.equal(windowDelta(s, 5, 99, 100, 10), null, 'nichts im Fenster');
});

if (process.argv[1] && process.argv[1].endsWith('test_vr.mjs')) {
  let failed = 0;
  for (const c of checks) { try { await c.f(); console.log('ok   ' + c.n); } catch (e) { failed++; console.log('FEHL ' + c.n + '\n      ' + e.message); } }
  console.log(failed ? `\n${failed} Prüfung(en) fehlgeschlagen` : `\nAlle ${checks.length} Prüfungen bestanden`);
  process.exit(failed ? 1 : 0);
}
