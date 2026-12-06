// Prueft Abschnitt 10 (IFVG) und die Heatmap-Rechnung aus Abschnitt 7 von trade/tradingview-levels.txt.
// runIfvg() bildet den Pine-Code nach: gleiche Schritte (a aktive pruefen, b Inversion, c neue Luecken, d Begrenzung).
// Aufruf: node trade/tests/test_ifvg.mjs
import assert from 'node:assert/strict';
import { atr, randomBars } from './test_struktur.mjs';

export function runIfvg(bars, o = {}) {
  const N = o.n ?? 2, MIN = o.min ?? 0.25, AGE = o.age ?? 300, A = atr(bars);
  const gaps = [], iv = [], out = { inv: [], dead: [], sigL: [], sigS: [], maxPerDir: 0 };
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    // a) aktive IFVG
    for (let k = iv.length - 1; k >= 0; k--) {
      const z = iv[k];
      const dead = (z.d === 1 && b.c < z.b) || (z.d === -1 && b.c > z.t) || i - z.i > AGE;
      if (dead) { out.dead.push({ ...z, at: i }); iv.splice(k, 1); continue; }
      if (!z.r) {
        if (z.d === 1 && b.l <= z.t && b.c > z.t && b.c > b.o) { z.r = true; out.sigL.push({ at: i, z: { ...z } }); }
        else if (z.d === -1 && b.h >= z.b && b.c < z.b && b.c < b.o) { z.r = true; out.sigS.push({ at: i, z: { ...z } }); }
      }
    }
    // b) Inversion
    for (let k = gaps.length - 1; k >= 0; k--) {
      const g = gaps[k];
      if ((g.d === 1 && b.c < g.b) || (g.d === -1 && b.c > g.t)) {
        const z = { t: g.t, b: g.b, d: -g.d, i, o: g.i, r: false };
        iv.push(z); out.inv.push({ ...z });
        gaps.splice(k, 1);
      } else if (i - g.i > AGE) gaps.splice(k, 1);
    }
    // c) neue Luecken
    if (i >= 2) {
      const mn = MIN * (isNaN(A[i]) ? 0 : A[i]), a2 = bars[i - 2];
      if (b.l > a2.h && b.l - a2.h >= mn) gaps.push({ t: b.l, b: a2.h, d: 1, i: i - 2 });
      else if (b.h < a2.l && a2.l - b.h >= mn) gaps.push({ t: a2.l, b: b.h, d: -1, i: i - 2 });
      while (gaps.length > 60) gaps.shift();
    }
    // d) je Richtung nur die letzten N
    for (const want of [1, -1]) {
      let cnt = iv.filter((z) => z.d === want).length;
      while (cnt > N) { iv.splice(iv.findIndex((z) => z.d === want), 1); cnt--; }
    }
    out.maxPerDir = Math.max(out.maxPerDir, iv.filter((z) => z.d === 1).length, iv.filter((z) => z.d === -1).length);
  }
  out.active = iv;
  return out;
}

// Heatmap: Gewichte je Zeile, Nachbarzeilen 0,4
export function heat(levels, lo, hi, rows) {
  const h = (hi - lo) / rows, w = new Array(rows).fill(0);
  for (const { p, g } of levels) {
    if (!(p > lo && p < hi)) continue;
    const b = Math.min(rows - 1, Math.floor((p - lo) / h));
    w[b] += g; if (b > 0) w[b - 1] += g * 0.25; if (b < rows - 1) w[b + 1] += g * 0.25;
  }
  return w;
}

const bar = (o, h, l, c) => ({ o, h, l, c });
const pad = (n, p = 100) => Array.from({ length: n }, () => bar(p, p + 0.5, p - 0.5, p));
const checks = [];
const check = (n, f) => checks.push({ n, f });

check('A: Aufwärts-Lücke, Schluss darunter -> Widerstands-IFVG; Retest von unten mit Abweisung -> Short-Signal', () => {
  const b = pad(20);
  b.push(bar(100, 101, 99.8, 100.9), bar(100.9, 104, 100.3, 103.8), bar(103.8, 105, 103, 104.5)); // Luecke 101..103 (Kerzen 20-22)
  b.push(bar(104.5, 104.6, 102, 102.2), bar(102.2, 102.4, 100, 100.3)); // 24: Schluss 100,3 < 101 -> Inversion
  b.push(bar(100.3, 101.6, 100.1, 100.6)); // 25: Docht in die Zone (101..103), Schluss darunter, rot? o 100,3 c 100,6 -> gruen, kein Signal
  b.push(bar(100.6, 101.8, 99.9, 100.2)); // 26: Docht in die Zone, roter Schluss unter 101 -> Signal
  b.push(bar(100.2, 101.7, 99.8, 100.0)); // 27: zweiter Retest -> kein weiteres Signal
  const o = runIfvg(b);
  assert.equal(o.inv.length, 1);
  assert.deepEqual([o.inv[0].d, o.inv[0].b, o.inv[0].t, o.inv[0].i], [-1, 101, 103, 24]);
  assert.deepEqual(o.sigS.map((x) => x.at), [26], 'nur der erste echte Retest');
  assert.equal(o.sigL.length, 0);
});

check('B: IFVG verschwindet, wenn der Kurs auf der anderen Seite hindurch schließt', () => {
  const b = pad(20);
  b.push(bar(100, 101, 99.8, 100.9), bar(100.9, 104, 100.3, 103.8), bar(103.8, 105, 103, 104.5));
  b.push(bar(104.5, 104.6, 100, 100.3)); // Inversion
  b.push(bar(100.3, 103.5, 100.2, 103.4)); // Schluss ueber 103 -> ungueltig
  const o = runIfvg(b);
  assert.equal(o.inv.length, 1);
  assert.equal(o.dead.length, 1);
  assert.equal(o.dead[0].at, 24);
  assert.equal(o.active.length, 0);
});

check('C: Lücke nur angetippt (Docht), kein Schluss hindurch -> keine IFVG', () => {
  const b = pad(20);
  b.push(bar(100, 101, 99.8, 100.9), bar(100.9, 104, 100.3, 103.8), bar(103.8, 105, 103, 104.5));
  b.push(bar(104.5, 104.6, 100.5, 101.5)); // Docht unter 101, Schluss darueber
  const o = runIfvg(b);
  assert.equal(o.inv.length, 0);
});

check('D: Mini-Lücke unter der Mindestgröße zählt nicht', () => {
  const b = pad(30);
  b.push(bar(100, 100.6, 99.9, 100.55), bar(100.55, 100.8, 100.5, 100.75), bar(100.75, 101, 100.6, 100.9)); // Luecke 0,1 bei ATR ~1
  b.push(bar(100.9, 100.9, 99, 99.2));
  assert.equal(runIfvg(b).inv.length, 0);
});

check('E: Spiegelbild ergibt dieselben Ereignisse mit umgekehrter Richtung', () => {
  for (let s = 1; s <= 40; s++) {
    const b = randomBars(s), m = b.map((x) => bar(200 - x.o, 200 - x.l, 200 - x.h, 200 - x.c));
    const x = runIfvg(b), y = runIfvg(m);
    assert.equal(y.inv.length, x.inv.length, 'Serie ' + s);
    assert.deepEqual(y.sigS.map((q) => q.at), x.sigL.map((q) => q.at), 'Serie ' + s);
    assert.deepEqual(y.sigL.map((q) => q.at), x.sigS.map((q) => q.at), 'Serie ' + s);
  }
});

check('F: Zufallsläufe (200 x 600 Kerzen): Regeln gelten immer', () => {
  let inv = 0, sig = 0;
  for (let s = 1; s <= 200; s++) {
    const b = randomBars(s), o = runIfvg(b);
    assert.ok(o.maxPerDir <= 2, 'je Richtung höchstens 2');
    for (const z of o.inv) {
      assert.ok(z.t > z.b, 'Zone hat Höhe');
      const c = b[z.i].c;
      assert.ok(z.d === -1 ? c < z.b : c > z.t, 'Inversion nur bei Schluss hindurch');
    }
    for (const q of [...o.sigL.map((x) => ({ ...x, d: 1 })), ...o.sigS.map((x) => ({ ...x, d: -1 }))]) {
      const k = b[q.at];
      assert.ok(q.at > q.z.i, 'Retest erst nach der Inversion');
      if (q.d === 1) assert.ok(k.l <= q.z.t && k.c > q.z.t && k.c > k.o);
      else assert.ok(k.h >= q.z.b && k.c < q.z.b && k.c < k.o);
    }
    inv += o.inv.length; sig += o.sigL.length + o.sigS.length;
  }
  assert.ok(inv > 300 && sig > 50, `genug Ereignisse (IFVG ${inv}, Retests ${sig})`);
  console.log(`      IFVG ${inv}, Retests ${sig}`);
});

check('G: Heatmap — gestapelte Level (z. B. PDH + 2 Swings) sind die heißeste Zeile', () => {
  const w = heat([{ p: 105.05, g: 2 }, { p: 105.1, g: 1 }, { p: 105.12, g: 1 }, { p: 98, g: 1 }, { p: 102, g: 1.5 }], 95, 110, 60);
  const hot = w.indexOf(Math.max(...w));
  assert.equal(hot, Math.floor((105.05 - 95) / 0.25));
  assert.equal(Math.max(...w), 4);
});

check('H: Heatmap — Level außerhalb des Bereichs zählen nicht, Ränder ohne Fehler', () => {
  const w = heat([{ p: 94, g: 4 }, { p: 111, g: 4 }, { p: 95.01, g: 1 }, { p: 109.99, g: 1 }], 95, 110, 60);
  assert.equal(w.length, 60);
  assert.ok(w[0] === 1 && w[59] === 1 && w[1] === 0.25 && w[58] === 0.25);
  assert.equal(w.reduce((a, x) => a + x, 0), 2.5);
});

if (process.argv[1] && process.argv[1].endsWith('test_ifvg.mjs')) {
let failed = 0;
for (const c of checks) {
  try { await c.f(); console.log('ok   ' + c.n); } catch (e) { failed++; console.log('FEHL ' + c.n + '\n      ' + e.message); }
}
console.log(failed ? `\n${failed} Prüfung(en) fehlgeschlagen` : `\nAlle ${checks.length} Prüfungen bestanden`);
process.exit(failed ? 1 : 0);
}
