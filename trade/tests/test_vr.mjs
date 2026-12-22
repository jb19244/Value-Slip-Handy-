// Prueft Abschnitt 13 (Volumenprofil rechts, sichtbarer Bereich) aus trade/tradingview-levels.txt.
// Aufruf: node trade/tests/test_vr.mjs
import assert from 'node:assert/strict';

// put: wie vrPut (kleinere Kerzen, sonst die Chart-Kerze)
export function put(store, bar, sub, useL) {
  if (useL && sub && sub.length) for (const s of sub) store.push({ h: s.h, l: s.l, v: s.v > 0 ? s.v : 1, t: bar.t });
  else store.push({ h: bar.h, l: bar.l, v: bar.v > 0 ? bar.v : 1, t: bar.t });
}
export function profile(store, left, right, rows, W) {
  let i0 = store.length;
  for (let k = store.length - 1; k >= 0; k--) { if (store[k].t < left) break; i0 = k; }
  const sel = store.slice(i0).filter((x) => x.t <= right);
  if (!sel.length) return null;
  const lo = Math.min(...sel.map((x) => x.l)), hi = Math.max(...sel.map((x) => x.h));
  if (!(hi > lo)) return null;
  const st = (hi - lo) / rows, vol = new Array(rows).fill(0);
  for (const x of sel) {
    const b0 = Math.min(rows - 1, Math.floor((x.l - lo) / st)), b1 = Math.min(rows - 1, Math.floor((x.h - lo) / st));
    for (let j = b0; j <= b1; j++) vol[j] += x.v / (b1 - b0 + 1);
  }
  const mx = Math.max(...vol), pb = vol.indexOf(mx);
  return { lo, hi, vol, poc: lo + (pb + 0.5) * st, len: vol.map((v) => (v > 0 ? Math.max(1, Math.round((v / mx) * W)) : 0)), n: sel.length };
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

if (process.argv[1] && process.argv[1].endsWith('test_vr.mjs')) {
  let failed = 0;
  for (const c of checks) { try { await c.f(); console.log('ok   ' + c.n); } catch (e) { failed++; console.log('FEHL ' + c.n + '\n      ' + e.message); } }
  console.log(failed ? `\n${failed} Prüfung(en) fehlgeschlagen` : `\nAlle ${checks.length} Prüfungen bestanden`);
  process.exit(failed ? 1 : 0);
}
