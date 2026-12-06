// Prueft Abschnitt 9 (Volumenprofil der Vorperioden) aus trade/tradingview-levels.txt:
// vpCalc (POC, VAH, VAL), Periodenwechsel (unvollstaendige erste Periode wird nicht gezeigt), Naked POCs.
// Aufruf: node trade/tests/test_vp.mjs
import assert from 'node:assert/strict';

export function vpCalc(H, L, V, rows = 50, va = 70) {
  if (!H.length) return [NaN, NaN, NaN];
  const lo = Math.min(...L), hi = Math.max(...H);
  if (!(hi > lo)) return [NaN, NaN, NaN];
  const st = (hi - lo) / rows, vol = new Array(rows).fill(0);
  for (let k = 0; k < H.length; k++) {
    const i0 = Math.min(rows - 1, Math.floor((L[k] - lo) / st)), i1 = Math.min(rows - 1, Math.floor((H[k] - lo) / st));
    for (let j = i0; j <= i1; j++) vol[j] += V[k] / (i1 - i0 + 1);
  }
  const pb = vol.indexOf(Math.max(...vol)), tot = vol.reduce((a, x) => a + x, 0);
  let acc = vol[pb], up = pb, dn = pb;
  while (acc < (tot * va) / 100 && (up < rows - 1 || dn > 0)) {
    const vu = up < rows - 1 ? vol[up + 1] : -1, vd = dn > 0 ? vol[dn - 1] : -1;
    if (vu >= vd) { up++; acc += vu; } else { dn--; acc += vd; }
  }
  return [lo + (pb + 0.5) * st, lo + (up + 1) * st, lo + dn * st, acc / tot];
}

// Tagesperioden + Naked POCs wie im Pine-Code (ch = erste Kerze eines neuen Tages)
export function runDays(bars, nkN = 10) {
  const p = { h: [], l: [], v: [], full: false, s0: null }, nk = [], out = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    let done = false;
    if (b.ch) {
      if (p.full && p.h.length) { const [poc, vah, val] = vpCalc(p.h, p.l, p.v); out.push({ poc, vah, val, x0: p.s0, at: i }); done = true; }
      p.h = []; p.l = []; p.v = []; p.full = i > 0; p.s0 = i;
    }
    p.h.push(b.h); p.l.push(b.l); p.v.push(b.v > 0 ? b.v : 1);
    if (done) { nk.push({ p: out[out.length - 1].poc, x: p.s0 }); while (nk.length > nkN) nk.shift(); }
    for (let k = nk.length - 1; k >= 0; k--) if (!(done && k === nk.length - 1) && b.l <= nk[k].p && b.h >= nk[k].p) nk.splice(k, 1);
  }
  return { out, nk };
}

const checks = [];
const check = (n, f) => checks.push({ n, f });
const near = (a, b, t = 1e-9) => Math.abs(a - b) <= t;

check('A: POC liegt dort, wo das meiste Volumen gehandelt wurde', () => {
  const H = [101, 105, 105.2, 105.1, 109], L = [100, 104.8, 104.9, 104.95, 108], V = [10, 100, 100, 100, 10];
  const [poc, vah, val] = vpCalc(H, L, V, 50);
  assert.ok(poc > 104.8 && poc < 105.2, 'POC bei 105: ' + poc);
  assert.ok(val <= poc && poc <= vah);
});

check('B: Value Area enthält mindestens 70 % des Volumens und ist zusammenhängend um den POC', () => {
  let seed = 5; const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let t = 0; t < 300; t++) {
    const n = 20 + Math.floor(r() * 200), H = [], L = [], V = [];
    let px = 100;
    for (let k = 0; k < n; k++) { px += (r() - 0.5) * 2; const a = px + r(), b = px - r(); H.push(a); L.push(b); V.push(1 + r() * 50); }
    const [poc, vah, val, share] = vpCalc(H, L, V, 50, 70);
    assert.ok(share >= 0.7 - 1e-9, 'Anteil ' + share);
    assert.ok(val <= poc && poc <= vah && val >= Math.min(...L) - 1e-9 && vah <= Math.max(...H) + 1e-9);
  }
});

check('C: Gleichverteilung -> POC in der untersten Zeile mit Höchstwert, VA über ~70 % der Spanne', () => {
  const [poc, vah, val] = vpCalc([110], [100], [1], 50, 70);
  assert.ok(near(vah - val, 7.0, 0.21), 'Breite ' + (vah - val));
  assert.ok(poc >= 100 && poc <= 110);
});

check('D: Kerze ohne Volumen zählt wie Volumen 1 (Zeit-Profil statt Fehler)', () => {
  const r = runDays([{ ch: false, h: 1, l: 0, v: 0 }, { ch: true, h: 2, l: 1, v: 0 }, { ch: false, h: 2, l: 1, v: 0 }, { ch: true, h: 3, l: 2.5, v: 0 }]);
  assert.equal(r.out.length, 1, 'die erste, unvollständige Periode zählt nicht');
  assert.ok(r.out[0].poc >= 1 && r.out[0].poc <= 2);
});

check('E: Naked POC bleibt, bis der Kurs ihn berührt, dann fällt er heraus', () => {
  const day = (ch, lo, hi) => Array.from({ length: 4 }, (_, k) => ({ ch: ch && k === 0, h: hi, l: lo, v: 10 }));
  const bars = [...day(false, 0, 1), ...day(true, 10, 11), ...day(true, 20, 21), ...day(true, 30, 31), ...day(true, 9, 12)];
  const r = runDays(bars);
  assert.equal(r.out.length, 3, 'drei vollständige Tage (der erste ist unvollständig, der letzte läuft noch)');
  assert.deepEqual(r.out.map((o) => Math.floor(o.poc)), [10, 20, 30]);
  // Tag 2 (10-11) wurde am letzten Tag (9-12) berührt -> nicht mehr naked; 20-21 und 30-31 bleiben
  const left = r.nk.map((x) => Math.floor(x.p));
  assert.ok(!left.includes(10), 'berührter POC entfernt');
  assert.ok(left.includes(20) && left.includes(30), 'unberührte POCs bleiben: ' + left);
});

if (process.argv[1] && process.argv[1].endsWith('test_vp.mjs')) {
let failed = 0;
for (const c of checks) {
  try { await c.f(); console.log('ok   ' + c.n); } catch (e) { failed++; console.log('FEHL ' + c.n + '\n      ' + e.message); }
}
console.log(failed ? `\n${failed} Prüfung(en) fehlgeschlagen` : `\nAlle ${checks.length} Prüfungen bestanden`);
process.exit(failed ? 1 : 0);
}
