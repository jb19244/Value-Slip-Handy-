// Prueft Abschnitt 12 (Supply/Demand) und den Session-POC aus Abschnitt 9 von trade/tradingview-levels.txt.
// Nachbildung auf der Chart-Zeiteinheit (wie im Pine-Code, wenn Chart = Zonen-Zeiteinheit; Meldung eine Kerze spaeter).
// Aufruf: node trade/tests/test_sd.mjs
import assert from 'node:assert/strict';
import { atr, randomBars } from './test_struktur.mjs';
import { vpCalc } from './test_vp.mjs';

export function detect(bars, imp = 1.5) {
  const A = atr(bars), ev = new Array(bars.length).fill(null);
  for (let i = 3; i < bars.length; i++) {
    const b = bars[i], a = A[i], rg = b.h - b.l;
    if (isNaN(a)) continue;
    const isImp = rg >= imp * a && Math.abs(b.c - b.o) >= 0.6 * rg;
    let nb = 0, bt = NaN, bb = NaN;
    for (let j = 1; j <= 3; j++) {
      const x = bars[i - j];
      if (x.h - x.l <= 0.8 * a) { nb++; bt = isNaN(bt) ? x.h : Math.max(bt, x.h); bb = isNaN(bb) ? x.l : Math.min(bb, x.l); } else break;
    }
    let d = 0;
    if (isImp && nb > 0) { if (b.c > b.o && b.c > bt) d = 1; else if (b.c < b.o && b.c < bb) d = -1; }
    if (d && i + 1 < bars.length) ev[i + 1] = { d, t: bt, b: bb, src: i }; // gemeldet eine Kerze spaeter
  }
  return ev;
}

export function runSD(bars, o = {}) {
  const ev = detect(bars, o.imp), Z = [], out = { made: [], removed: [] };
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    for (let k = Z.length - 1; k >= 0; k--) {
      const z = Z[k];
      let gone = (z.d === 1 && b.c < z.b) || (z.d === -1 && b.c > z.t), why = gone ? 'durchbrochen' : null;
      if (!gone) {
        if (z.d === 1 ? b.l > z.t : b.h < z.b) z.left = true;
        else if (z.left) { z.left = false; z.n++; if (z.n >= 2) { gone = true; why = 'verbraucht'; } }
      }
      if (gone || i - z.x > 3000) { out.removed.push({ ...z, at: i, why }); Z.splice(k, 1); }
    }
    const e = ev[i];
    if (e && e.t > e.b) {
      const z = { d: e.d, t: e.t, b: e.b, x: i, n: 0, left: e.d === 1 ? b.l > e.t : b.h < e.b };
      Z.push(z); out.made.push({ ...z });
      while (Z.length > 40) Z.shift();
    }
  }
  out.active = Z;
  return out;
}

const bar = (o, h, l, c) => ({ o, h, l, c });
const flat = (n, p = 100) => Array.from({ length: n }, (_, k) => bar(p, p + 0.6 + (k % 2) * 0.2, p - 0.6, p + 0.1));
const checks = [];
const check = (n, f) => checks.push({ n, f });

check('A: ruhige Basis + starke Kerze nach oben -> Demand-Zone = Spanne der Basis', () => {
  const b = flat(20);
  b.push(bar(100, 100.3, 99.8, 100.1), bar(100.1, 100.35, 99.9, 100.2)); // Basis 99,8 .. 100,35
  b.push(bar(100.2, 103.5, 100.1, 103.3)); // Ausbruch
  b.push(bar(103.3, 104, 103, 103.8), bar(103.8, 104.2, 103.5, 104));
  const o = runSD(b);
  assert.equal(o.made.length, 1);
  assert.equal(o.made[0].d, 1);
  assert.equal(o.made[0].b, 99.8, 'unterer Rand = tiefstes Tief der Basis');
  assert.equal(o.made[0].t, 100.35, 'oberer Rand = höchstes Hoch der Basis (Kerze davor ist zu breit und gehört nicht dazu)');
});

check('B: schwache Kerze (kleiner Körper) erzeugt keine Zone', () => {
  const b = flat(20);
  b.push(bar(100, 100.3, 99.8, 100.1), bar(100.1, 103.5, 99.9, 100.4)); // grosse Spanne, kleiner Koerper
  b.push(bar(100.4, 100.6, 100.1, 100.3));
  assert.equal(runSD(b).made.length, 0);
});

check('C: Lebenszyklus — frisch, 1× getestet, beim 2. Test verbraucht', () => {
  const b = flat(20);
  b.push(bar(100, 100.3, 99.8, 100.1), bar(100.2, 103.5, 100.1, 103.3), bar(103.3, 104, 103, 103.8)); // Zone, Kurs verlässt sie
  const top = runSD(b).made[0].t;
  b.push(bar(103.8, 104, 102, 102.2), bar(102.2, 102.3, top - 0.1, top + 0.05)); // 1. Test (Docht in die Zone)
  b.push(bar(top + 0.1, 103, top + 0.2, 102.8)); // verlässt
  let o = runSD(b);
  assert.equal(o.active.length, 1);
  assert.equal(o.active[0].n, 1, 'einmal getestet');
  b.push(bar(102.8, 102.9, top - 0.15, top + 0.1)); // 2. Test
  o = runSD(b);
  assert.equal(o.active.length, 0);
  assert.equal(o.removed[0].why, 'verbraucht');
});

check('D: Schlusskurs durch die Zone macht sie ungültig', () => {
  const b = flat(20);
  b.push(bar(100, 100.3, 99.8, 100.1), bar(100.2, 103.5, 100.1, 103.3), bar(103.3, 104, 103, 103.8));
  b.push(bar(103.8, 103.9, 98, 98.5));
  const o = runSD(b);
  assert.equal(o.active.length, 0);
  assert.equal(o.removed[0].why, 'durchbrochen');
});

check('E: Spiegelbild: Demand wird zu Supply mit gleichem Ablauf', () => {
  for (let s = 1; s <= 60; s++) {
    const b = randomBars(s), m = b.map((x) => bar(200 - x.o, 200 - x.l, 200 - x.h, 200 - x.c));
    const x = runSD(b, { imp: 1.3 }), y = runSD(m, { imp: 1.3 });
    assert.equal(y.made.length, x.made.length, 'Serie ' + s);
    x.made.forEach((z, k) => assert.equal(y.made[k].d, -z.d));
    assert.deepEqual(y.removed.map((z) => z.at + z.why), x.removed.map((z) => z.at + z.why), 'Serie ' + s);
  }
});

check('F: Zufallsläufe — Zonen liegen immer auf der richtigen Seite der Ausbruchskerze', () => {
  let n = 0;
  for (let s = 1; s <= 200; s++) {
    const b = randomBars(s), ev = detect(b, 1.3);
    ev.forEach((e) => {
      if (!e) return;
      n++;
      const k = b[e.src];
      assert.ok(e.t > e.b);
      if (e.d === 1) assert.ok(k.c > e.t && k.c > k.o); else assert.ok(k.c < e.b && k.c < k.o);
    });
  }
  assert.ok(n >= 10, 'genug Zonen: ' + n);
  console.log('      Zonen ' + n);
});

check('G: Session-POC = POC der Kerzen genau innerhalb der Session', () => {
  const H = [10, 12, 12.1, 12.05, 15], L = [9, 11.8, 11.9, 11.95, 14], V = [5, 50, 50, 50, 5];
  const [poc] = vpCalc(H, L, V, 50);
  assert.ok(poc > 11.8 && poc < 12.1, 'POC ' + poc);
});

if (process.argv[1] && process.argv[1].endsWith('test_sd.mjs')) {
let failed = 0;
for (const c of checks) {
  try { await c.f(); console.log('ok   ' + c.n); } catch (e) { failed++; console.log('FEHL ' + c.n + '\n      ' + e.message); }
}
console.log(failed ? `\n${failed} Prüfung(en) fehlgeschlagen` : `\nAlle ${checks.length} Prüfungen bestanden`);
process.exit(failed ? 1 : 0);
}
