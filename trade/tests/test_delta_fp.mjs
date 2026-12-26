// Prueft die Buendelung in trade/tradingview-delta.txt: Footprint-Zeilen (Mitte, Kauf, Verkauf) -> Profil + Delta.
import assert from 'node:assert/strict';
export function compose(rows, left, right, N) {
  const sel = rows.filter((r) => r.t >= left && r.t <= right && r.b + r.s > 0);
  const P = sel.map((r) => (r.up + r.dn) / 2), lo = Math.min(...P), hi = Math.max(...P);
  if (!(hi > lo)) return null;
  const st = (hi - lo) / N, vol = new Array(N).fill(0), del = new Array(N).fill(0);
  sel.forEach((r, k) => { const j = Math.min(N - 1, Math.floor((P[k] - lo) / st)); vol[j] += r.b + r.s; del[j] += r.b - r.s; });
  return { vol, del, lo, hi, pct: (del.reduce((a, x) => a + x, 0) / vol.reduce((a, x) => a + x, 0)) * 100 };
}
const ok = (n, f) => { try { f(); console.log('ok   ' + n); } catch (e) { console.log('FEHL ' + n + '\n      ' + e.message); process.exitCode = 1; } };
ok('A: Kauf und Verkauf je Zeile landen im richtigen Preis-Eimer, Summe exakt', () => {
  const r = [{ t: 1, up: 101, dn: 100, b: 70, s: 30 }, { t: 1, up: 111, dn: 110, b: 10, s: 90 }];
  const c = compose(r, 0, 5, 10);
  assert.equal(c.del[0], 40); assert.equal(c.del[9], -80);
  assert.ok(Math.abs(c.pct - (-40 / 200) * 100) < 1e-9);
});
ok('B: nur der sichtbare Bereich zählt', () => {
  const r = [{ t: 1, up: 101, dn: 100, b: 5, s: 5 }, { t: 9, up: 501, dn: 500, b: 5, s: 5 }, { t: 2, up: 103, dn: 102, b: 5, s: 5 }];
  const c = compose(r, 0, 5, 10);
  assert.ok(c.hi < 200, 'Zeile außerhalb ignoriert');
});
ok('C: Zeilen ohne Volumen werden übersprungen', () => {
  const r = [{ t: 1, up: 101, dn: 100, b: 0, s: 0 }, { t: 1, up: 103, dn: 102, b: 1, s: 0 }, { t: 1, up: 105, dn: 104, b: 0, s: 1 }];
  const c = compose(r, 0, 5, 4);
  assert.equal(c.vol.reduce((a, x) => a + x, 0), 2);
});
console.log(process.exitCode ? '\nFehler' : '\nAlle 3 Prüfungen bestanden');
