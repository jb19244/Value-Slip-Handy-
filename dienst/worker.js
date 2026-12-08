// Value Slip Dienst fuer Cloudflare Workers (kostenlos). Zwei Aufgaben:
// 1) Push: Erinnerung vor Anpfiff, Value-Alarm und Schlussquote. Laeuft alle 5 Minuten, auch wenn die App zu ist.
// 2) Zwischendienst: leitet Abrufe der App an The Odds API weiter (nur noetig, wenn der direkte Abruf blockiert wird).
//
// Einrichtung (Anleitung auch in der App unter Einstellungen > Benachrichtigungen):
//   Settings > Variables and Secrets:  ALLOWED_ORIGIN (Text, PFLICHT) = Adresse deiner App ohne Pfad, z. B. https://deinname.github.io
//   Bindings > KV namespace:           Variable name VS, dazu einen neuen KV-Speicher anlegen (Name egal, z. B. value-slip)
//   Settings > Trigger Events > Cron:  */5 * * * *   (alle 5 Minuten)
//
// Sicherheit: Nur deine App-Adresse darf zugreifen. Das erste Geraet, das Push einschaltet, wird Besitzer; jedes andere Geraet
// wird abgewiesen. Zum Zuruecksetzen im KV-Speicher den Eintrag "owner" loeschen.
// Den API-Schluessel schickt die App, er liegt nur in deinem KV-Speicher und wird nur fuer die Push-Abrufe benutzt.
//
// Diese Datei wird automatisch erzeugt. Der Block "App-Logik" ist eine Kopie aus der App, damit Value hier exakt gleich gerechnet wird.

const WORKER_VER = '676ae033e9';
const UPSTREAM = 'https://api.the-odds-api.com';
const QUOTA_HEADERS = ['x-requests-remaining', 'x-requests-used', 'x-requests-last'];
// Nur diese Parameter und Werte reicht der Zwischendienst weiter (so kann niemand teure Abfragen ueber ihn laufen lassen)
const ALLOWED_PARAMS = ['apiKey', 'bookmakers', 'markets', 'oddsFormat', 'dateFormat', 'commenceTimeFrom', 'commenceTimeTo', 'daysFrom', 'eventIds'];
const ALLOWED_BOOKMAKERS = ['pinnacle'];
const ALLOWED_MARKETS = ['h2h', 'spreads', 'totals'];

function cors(allowed) {
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Content-Type',
    'Access-Control-Expose-Headers': QUOTA_HEADERS.join(', '),
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}
const json = (status, msg, headers) => new Response(JSON.stringify({ message: msg }), { status, headers: { ...headers, 'Content-Type': 'application/json' } });
const jsonData = (data, headers) => new Response(JSON.stringify(data), { status: 200, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const listOk = (v, allowed) => v.split(',').every((x) => allowed.includes(x)) && v.split(',').length <= allowed.length;
const originOf = (env) => (env.ALLOWED_ORIGIN || '').trim().replace(/\/+$/, '');

// OddsPapi weiterleiten (falls der Browser den direkten Abruf blockiert); nur Lese-Endpunkte, Schluessel kommt von der App
const OP_PATHS = ['account', 'sports', 'bookmakers', 'tournaments', 'markets', 'odds-by-tournaments'];
const OP_PARAMS = ['apiKey', 'sportId', 'bookmaker', 'tournamentIds', 'oddsFormat', 'language'];
async function opProxy(request, headers) {
  if (request.method !== 'GET') return json(405, 'Method not allowed', headers);
  const url = new URL(request.url);
  const m = /^\/op\/v4\/([a-z-]+)$/.exec(url.pathname);
  if (!m || !OP_PATHS.includes(m[1])) return json(404, 'Not found', headers);
  const target = new URL('https://api.oddspapi.io/v4/' + m[1]);
  for (const [k, v] of url.searchParams) {
    if (!OP_PARAMS.includes(k)) return json(400, 'Parameter not allowed: ' + k, headers);
    target.searchParams.set(k, v);
  }
  if (!target.searchParams.get('apiKey')) return json(401, 'Missing API key', headers);
  const upstream = await fetch(target.toString(), { headers: { Accept: 'application/json' } });
  const out = new Headers(headers);
  out.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json');
  out.set('Cache-Control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
async function proxy(request, headers, env) {
  if (request.method !== 'GET') return json(405, 'Method not allowed', headers);
  const url = new URL(request.url);
  if (!/^\/v4\/sports\/([a-z0-9_]+\/(odds|events|scores)\/)?$/.test(url.pathname)) return json(404, 'Not found', headers);
  const target = new URL(UPSTREAM + url.pathname);
  for (const [k, v] of url.searchParams) {
    if (!ALLOWED_PARAMS.includes(k)) return json(400, 'Parameter not allowed: ' + k, headers);
    if (k === 'bookmakers' && !listOk(v, ALLOWED_BOOKMAKERS)) return json(400, 'Bookmaker not allowed', headers);
    if (k === 'markets' && !listOk(v, ALLOWED_MARKETS)) return json(400, 'Market not allowed', headers);
    target.searchParams.set(k, v);
  }
  if (url.pathname.endsWith('/odds/') && !target.searchParams.get('bookmakers')) return json(400, 'bookmakers required', headers);
  if (target.searchParams.has('daysFrom') && !/^[1-3]$/.test(target.searchParams.get('daysFrom'))) return json(400, 'daysFrom 1-3', headers);
  if (env.ODDS_API_KEY) target.searchParams.set('apiKey', env.ODDS_API_KEY);
  if (!target.searchParams.get('apiKey')) return json(401, 'Missing API key', headers);
  const upstream = await fetch(target.toString(), { headers: { Accept: 'application/json' } });
  const out = new Headers(headers);
  out.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json');
  for (const h of QUOTA_HEADERS) {
    const v = upstream.headers.get(h);
    if (v != null) out.set(h, v);
  }
  out.set('Cache-Control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

// ---------------------------------------------------------------------------------------------------------------
// App-Logik (automatisch aus index.html eingefuegt, nicht von Hand aendern)
const APP = (function () {
function parseNum(v){ var n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return isFinite(n) ? n : NaN; }

var SPORTS = {
  fb: { name: 'Fußball',    unit: 'Tore',    ph: '2,5' },
  bb: { name: 'Basketball', unit: 'Punkte',  ph: '224,5' },
  ih: { name: 'Eishockey',  unit: 'Tore',    ph: '5,5' }
};

// Wahrscheinlichkeiten ohne Buchmacher-Marge. prop = proportional, power = Potenz-Methode (beruecksichtigt Favoriten-Aussenseiter-Verzerrung)
function fairProbs(odds, method){
  var inv = odds.map(function(o){ return 1 / o; });
  var s = inv.reduce(function(a, b){ return a + b; }, 0);
  if (method === 'prop' || s <= 1) return inv.map(function(x){ return x / s; });
  var lo = 1, hi = 12;
  for (var i = 0; i < 70; i++){
    var k = (lo + hi) / 2;
    var f = inv.reduce(function(a, x){ return a + Math.pow(x, k); }, 0);
    if (f > 1) lo = k; else hi = k;
  }
  var kk = (lo + hi) / 2;
  var p = inv.map(function(x){ return Math.pow(x, kk); });
  var t = p.reduce(function(a, b){ return a + b; }, 0);
  return p.map(function(x){ return x / t; });
}

// Nur halbe Linien (2,5 / 5,5 / 224,5): kein Push, also genau zwei Ausgaenge.
function isHalfLine(line){
  if (!(line > 0)) return false;
  var d = line * 2;
  return Math.abs(d - Math.round(d)) < 1e-9 && Math.round(d) % 2 === 1;
}
function fmtLine(line){ return String(line).replace('.', ','); }
// Handicap-Linie mit Vorzeichen: -5.5 -> "−5,5", 1.5 -> "+1,5"
function fmtHc(line){ return line === 0 ? '0' : (line > 0 ? '+' : '−') + fmtLine(Math.abs(line)); }
function isHcLine(line){ return typeof line === 'number' && isHalfLine(Math.abs(line)); }
// Asiatisches Handicap (Fussball): Viertel-, halbe und ganze Linien bis +-5
function isAhLine(line){ return typeof line === 'number' && isFinite(line) && Math.abs(line) <= 5 && Math.abs(line * 4 - Math.round(line * 4)) < 1e-9; }
function hcLineOk(sport, line){ return (sport || 'fb') === 'fb' ? isAhLine(line) : isHcLine(line); }

var MARKETS = { res: 'Ergebnis', dc: 'Doppelte Chance', ou: 'Über/Unter', hc: 'Handicap', x: 'Weitere Märkte' };

// Torverteilungsmodell (Dixon-Coles): Torerwartung beider Teams so bestimmen, dass das Modell die marginfreien
// Marktchancen fuer 1, X, 2 und Ueber/Unter trifft. Daraus folgen Chancen fuer weitere Fussballmaerkte.
var DC_RHO = -0.06, MAXG = 10;
function poissonPmf(l){ var p = [Math.exp(-l)]; for (var k = 1; k <= MAXG; k++) p[k] = p[k - 1] * l / k; return p; }
function scoreMatrix(lh, la){
  var ph = poissonPmf(lh), pa = poissonPmf(la), M = [], tot = 0;
  for (var i = 0; i <= MAXG; i++){
    M[i] = [];
    for (var j = 0; j <= MAXG; j++){
      var t = 1;
      if (i === 0 && j === 0) t = 1 - lh * la * DC_RHO; else if (i === 0 && j === 1) t = 1 + lh * DC_RHO;
      else if (i === 1 && j === 0) t = 1 + la * DC_RHO; else if (i === 1 && j === 1) t = 1 - DC_RHO;
      M[i][j] = Math.max(0, ph[i] * pa[j] * t); tot += M[i][j];
    }
  }
  for (i = 0; i <= MAXG; i++) for (j = 0; j <= MAXG; j++) M[i][j] /= tot;
  return M;
}
function sumWhere(M, f){ var s = 0; for (var i = 0; i <= MAXG; i++) for (var j = 0; j <= MAXG; j++) if (f(i, j)) s += M[i][j]; return s; }
function modelErr(M, tg){
  var e = Math.pow(sumWhere(M, function(i, j){ return i > j; }) - tg.h, 2) + Math.pow(sumWhere(M, function(i, j){ return i === j; }) - tg.d, 2) +
          Math.pow(sumWhere(M, function(i, j){ return i < j; }) - tg.a, 2);
  if (tg.ouLine != null) e += Math.pow(sumWhere(M, function(i, j){ return i + j > tg.ouLine; }) - tg.ouP, 2);
  return e;
}
var fitCache = {};
function fitGoals(tg){
  var ck = [tg.h, tg.d, tg.a, tg.ouLine, tg.ouP].map(function(x){ return x == null ? '-' : x.toFixed(6); }).join('|');
  if (fitCache[ck]) return fitCache[ck];
  var x = [Math.log(1.4), Math.log(1.1)], step = 0.5;
  var cur = modelErr(scoreMatrix(Math.exp(x[0]), Math.exp(x[1])), tg);
  for (var it = 0; it < 400 && step > 1e-5; it++){
    var improved = false;
    for (var d = 0; d < 2; d++) for (var sg = -1; sg <= 1; sg += 2){
      var y = x.slice(); y[d] += sg * step;
      if (y[d] < Math.log(0.05) || y[d] > Math.log(6)) continue;
      var e = modelErr(scoreMatrix(Math.exp(y[0]), Math.exp(y[1])), tg);
      if (e < cur){ cur = e; x = y; improved = true; }
    }
    if (!improved) step /= 2;
  }
  var res = { lh: Math.exp(x[0]), la: Math.exp(x[1]), M: scoreMatrix(Math.exp(x[0]), Math.exp(x[1])), err: Math.sqrt(cur / (tg.ouLine != null ? 4 : 3)) };
  var keys = Object.keys(fitCache); if (keys.length > 300) fitCache = {};
  fitCache[ck] = res;
  return res;
}
// Weitere Fussballmaerkte mit Modell-Chance. Nur halbe Linien, also immer genau Gewinn oder Verlust.
// Faire Chancen aus geladenen Pinnacle-Paaren (z. B. Beide treffen Ja/Nein), Schluessel wie in extraMarkets
function pinExtraProbs(m, method){
  var out = {};
  (Array.isArray(m.xpairs) ? m.xpairs : []).forEach(function(pr){
    if (!pr || !Array.isArray(pr.keys) || !Array.isArray(pr.odds) || pr.odds.length !== 2 || !(pr.odds[0] > 1 && pr.odds[1] > 1)) return;
    var f = fairProbs(pr.odds, method);
    pr.keys.forEach(function(k, i){ if (k && f[i] > 0.001 && f[i] < 0.999) out[k] = f[i]; });
  });
  return out;
}
function extraMarkets(m, method){
  var ref = m.ref || {};
  if ((m.sport || 'fb') !== 'fb' || !(ref.h > 1 && ref.d > 1 && ref.a > 1)) return [];
  var f = fairProbs([ref.h, ref.d, ref.a], method);
  var tg = { h: f[0], d: f[1], a: f[2], ouLine: null, ouP: null };
  if (m.ou && isHalfLine(m.ou.line) && m.ou.ref && m.ou.ref.o > 1 && m.ou.ref.u > 1){ tg.ouLine = m.ou.line; tg.ouP = fairProbs([m.ou.ref.o, m.ou.ref.u], method)[0]; }
  var fit = fitGoals(tg), M = fit.M, H = m.home, A = m.away;
  var P = function(fn){ return sumWhere(M, fn); };
  var out = [];
  // Vorsichtsabschlag: Modell-Chancen sind unsicherer als Marktquoten (ohne Ue/U-Markt noch mehr)
  var unc = 0.02 + fit.err + (tg.ouLine == null ? 0.03 : 0);
  // Geladene Pinnacle-Quoten fuer weitere Maerkte ersetzen die Modell-Chance (ohne Abschlag, es ist der Markt selbst)
  var pin = pinExtraProbs(m, method);
  var add = function(key, group, label, p){
    if (pin[key] != null){ out.push({ key: key, group: group, label: label, praw: pin[key], p: pin[key], model: false }); return; }
    if (p > 0.001 && p < 0.999) out.push({ key: key, group: group, label: label, praw: p, p: Math.max(0.002, p - unc), model: true });
  };
  [0.5, 1.5, 2.5, 3.5, 4.5].forEach(function(L){
    if (tg.ouLine === L) return;
    var po = P(function(i, j){ return i + j > L; }), k = String(L).replace('.', '');
    add('o' + k, 'Tore', 'Über ' + fmtLine(L) + ' Tore', po); add('u' + k, 'Tore', 'Unter ' + fmtLine(L) + ' Tore', 1 - po);
  });
  var bt = P(function(i, j){ return i > 0 && j > 0; });
  add('btsy', 'Beide treffen', 'Beide treffen: Ja', bt); add('btsn', 'Beide treffen', 'Beide treffen: Nein', 1 - bt);
  add('h05', 'Team-Tore', H + ' trifft (Über 0,5)', P(function(i){ return i > 0; }));
  add('h15', 'Team-Tore', H + ' Über 1,5 Tore', P(function(i){ return i > 1; }));
  add('a05', 'Team-Tore', A + ' trifft (Über 0,5)', P(function(i, j){ return j > 0; }));
  add('a15', 'Team-Tore', A + ' Über 1,5 Tore', P(function(i, j){ return j > 1; }));
  var hm = P(function(i, j){ return i - j >= 2; }), am = P(function(i, j){ return j - i >= 2; });
  add('hm15', 'Handicap', H + ' −1,5', hm); add('ap15', 'Handicap', A + ' +1,5', 1 - hm);
  add('am15', 'Handicap', A + ' −1,5', am); add('hp15', 'Handicap', H + ' +1,5', 1 - am);
  add('ho15', 'Kombi', H + ' siegt & Über 1,5', P(function(i, j){ return i > j && i + j > 1; }));
  add('ao15', 'Kombi', A + ' siegt & Über 1,5', P(function(i, j){ return j > i && i + j > 1; }));
  add('hxu35', 'Kombi', H + ' oder Remis & Unter 3,5', P(function(i, j){ return i >= j && i + j < 4; }));
  add('xau35', 'Kombi', 'Remis oder ' + A + ' & Unter 3,5', P(function(i, j){ return j >= i && i + j < 4; }));
  out.fitErr = fit.err; out.lh = fit.lh; out.la = fit.la; out.unc = unc; out.noOu = tg.ouLine == null;
  return out;
}
var DC_KEYS = ['hx', 'xa', 'ha'];

function selectionsFor(m, method){
  var out = [];
  var sport = m.sport && SPORTS[m.sport] ? m.sport : 'fb';
  var sp = SPORTS[sport];
  var prov = m.bookName || 'Betano';
  // Wettsteuer des Anbieters: Anteil der Auszahlung, der bei dir ankommt (Betano: 0,947; bet365: 1)
  var tf = m.taxF > 0 && m.taxF <= 1 ? m.taxF : 1;
  var base = { mid: m.id, game: m.home + ' – ' + m.away, league: m.league, lkey: m.lkey || '', kickoff: m.kickoff || null, sport: sport, sample: !!m.sample, prov: prov };
  var ref = m.ref || {}, book = m.book || {};
  var push = function(market, key, label, p, b, line){
    var tag = market + '.' + key;
    var src = (m.ovf && m.ovf[tag]) ? prov : ((m.bsrc && m.bsrc[tag]) || prov);
    out.push(Object.assign({}, base, { market: market, key: key, label: label, p: p, fairOdds: 1 / p, book: b, tf: tf, evRaw: p * b - 1, ev: p * b * tf - 1, src: src, line: line == null ? null : line }));
  };
  // Ergebnis-Markt
  if (ref.h > 1 && ref.a > 1){
    var three = ref.d > 1;
    var keys = three ? ['h', 'd', 'a'] : ['h', 'a'];
    var fair = fairProbs(keys.map(function(k){ return ref[k]; }), method);
    keys.forEach(function(k, i){
      var b = book[k];
      if (!(b > 1)) return;
      push('res', k, k === 'h' ? m.home : (k === 'a' ? m.away : 'Unentschieden'), fair[i], b);
    });
    // Doppelte Chance (nur Fussball): Chance = Summe zweier fairer 1X2-Chancen
    if (sport === 'fb' && three && m.dc){
      var pdc = { hx: fair[0] + fair[1], xa: fair[1] + fair[2], ha: fair[0] + fair[2] };
      var ldc = { hx: m.home + ' oder Remis', xa: 'Remis oder ' + m.away, ha: m.home + ' oder ' + m.away };
      DC_KEYS.forEach(function(k){
        var b = m.dc && m.dc[k];
        if (b > 1 && pdc[k] < 1) push('dc', k, ldc[k], pdc[k], b);
      });
    }
  }
  // Handicap (Basketball, Eishockey): Linie gilt fuer das Heimteam, nur halbe Linien (kein Push)
  var hc = m.hc;
  // Fussball: asiatisches Handicap auch mit Viertel- und ganzen Linien. Dort ist die "Chance" die faire Chance ohne
  // Rueckerstattungen (aus Pinnacle ohne Marge); Value = Quote / faire Quote - 1, wie im Markt ueblich.
  if (hc && hcLineOk(sport, hc.line) && hc.ref && hc.ref.h > 1 && hc.ref.a > 1){
    var fh = fairProbs([hc.ref.h, hc.ref.a], method);
    var split = !isHalfLine(Math.abs(hc.line));
    if (hc.book && hc.book.h > 1){ push('hc', 'h', m.home + ' ' + fmtHc(hc.line), fh[0], hc.book.h, hc.line); out[out.length - 1].split = split; }
    if (hc.book && hc.book.a > 1){ push('hc', 'a', m.away + ' ' + fmtHc(-hc.line), fh[1], hc.book.a, hc.line); out[out.length - 1].split = split; }
  }
  // Ueber/Unter-Markt
  var ou = m.ou;
  if (ou && isHalfLine(ou.line) && ou.ref && ou.ref.o > 1 && ou.ref.u > 1){
    var f = fairProbs([ou.ref.o, ou.ref.u], method);
    [['o', 'Über', 0], ['u', 'Unter', 1]].forEach(function(t){
      var b = ou.book && ou.book[t[0]];
      if (b > 1) push('ou', t[0], t[1] + ' ' + fmtLine(ou.line) + ' ' + sp.unit, f[t[2]], b, ou.line);
    });
  }
  return out;
}

function passes(sel, st){
  return (!st.sport || st.sport === 'all' || sel.sport === st.sport) &&
         (!st.market || st.market === 'all' || sel.market === st.market);
}

var MODES = {
  hit:      { name: 'Treffer',    leg: function(s){ return s.ev >= -0.05; },                  score: function(p, o){ return p; } },
  safe:     { name: 'Sicher',     leg: function(s){ return s.ev >= 0 && s.p >= 0.5; },        score: function(p, o){ return p; } },
  balanced: { name: 'Ausgewogen', leg: function(s, st){ return s.ev >= st.minEdge; },        score: function(p, o){ return p; } },
  value:    { name: 'Value',      leg: function(s, st){ return s.ev >= st.minEdge; },        score: function(p, o){ return p * o - 1; } }
};

// Pro Spiel hoechstens ein Tipp: alle Maerkte desselben Spiels haengen zusammen.
// Exakte Suche mit Schranken (Branch and Bound): jeder Tipp jedes Spiels wird beruecksichtigt,
// Aeste werden nur abgeschnitten, wenn sie beweisbar keinen besseren Schein mehr liefern koennen.
var MAX_MATCHES = 60;
// Sicherheitsnetz: bei kuenstlich gleichfoermigen Daten (viele exakt gleiche Spiele) stoppt die Suche nach so vielen Schritten
// und liefert die besten bis dahin gefundenen Scheine (approx = true). Bei echten Spieltagen wird die Grenze nicht erreicht.
var SEARCH_BUDGET = 1500000;
function buildSlips(matches, st){
  var mode = MODES[st.mode];
  var byP = st.mode !== 'value';
  var cands = [], singles = [];
  matches.forEach(function(m){
    var list = selectionsFor(m, st.devig).filter(function(x){ return passes(x, st) && mode.leg(x, st); });
    list.forEach(function(x){ singles.push(x); });
    if (!list.length) return;
    list.sort(byP ? function(a, b){ return (b.p - a.p) || (b.ev - a.ev); } : function(a, b){ return (b.ev - a.ev) || (b.p - a.p); });
    cands.push(list);
  });
  singles.sort(function(a, b){ return b.ev - a.ev; });
  // Bei mehr als MAX_MATCHES Spielen: in Chance-Modi die Spiele mit den sichersten Tipps behalten, sonst die mit dem meisten Value
  var bestOf = function(l){ return l.reduce(function(a, x){ return Math.max(a, byP ? x.p : x.ev); }, -1); };
  cands.sort(function(a, b){ return bestOf(b) - bestOf(a); });
  cands = cands.slice(0, MAX_MATCHES);
  var n = cands.length, K = st.maxLegs;
  // Fuer jede Startposition i: die groessten Quoten bzw. Value-Faktoren der restlichen Spiele (je Spiel das Maximum), absteigend
  var sufBook = [], sufFac = [];
  for (var i = n; i >= 0; i--){
    var bk = [], fc = [];
    for (var j = i; j < n; j++){
      var mb = 1, mf = 1;
      cands[j].forEach(function(x){ if (x.book > mb) mb = x.book; if (1 + x.ev > mf) mf = 1 + x.ev; });
      bk.push(mb); fc.push(mf);
    }
    bk.sort(function(a, b){ return b - a; }); fc.sort(function(a, b){ return b - a; });
    sufBook[i] = bk; sufFac[i] = fc;
  }
  var prodTop = function(arr, k){ var r = 1; for (var q = 0; q < k && q < arr.length; q++) r *= arr[q]; return r; };
  var top = [], steps = 0, approx = false;
  function cmp(a, b){ return (b.score - a.score) || (b.ev - a.ev); }
  function consider(legs, odds, p){
    var sl = { legs: legs.slice(), odds: odds, p: p, ev: p * odds - 1, score: mode.score(p, odds) };
    if (top.length < 3 || cmp(sl, top[top.length - 1]) < 0){
      top.push(sl); top.sort(cmp); if (top.length > 3) top.pop();
    }
  }
  function dfs(i, chosen, odds, p){
    if (++steps > SEARCH_BUDGET){ approx = true; return; }
    if (chosen.length && odds >= st.target - 1e-9) consider(chosen, odds, p);
    var left = K - chosen.length;
    if (left <= 0 || i >= n) return;
    // Zielquote mit den verbleibenden Tipps ueberhaupt erreichbar?
    if (odds * prodTop(sufBook[i], left) < st.target - 1e-9) return;
    if (top.length === 3){
      var worst = top[2].score;
      var fac = prodTop(sufFac[i], left);
      // Chance-Modi: jeder Tipp hat Chance = (1 + Value) / Quote. Wer noch den Faktor target/odds an Quote braucht,
      // verliert mindestens diesen Faktor an Chance, gewinnt aber hoechstens die besten Value-Faktoren zurueck.
      // Value-Modus: der Score steigt hoechstens um die besten verbleibenden Value-Faktoren.
      var bound = byP ? p * Math.min(1, odds >= st.target ? 1 : fac * odds / st.target) : p * odds * fac - 1;
      if (bound <= worst + 1e-15) return;
    }
    for (var j = i; j < n; j++){
      for (var c = 0; c < cands[j].length; c++){
        var s = cands[j][c];
        chosen.push(s);
        dfs(j + 1, chosen, odds * s.book, p * s.p);
        chosen.pop();
      }
    }
  }
  dfs(0, [], 1, 1);
  return { slips: top, singles: singles, approx: approx };
}

// Feste Regel fuer die besten Wetten (keine Zielquote, keine Modi):
// 1. Nur 2er- und 3er-Kombis, pro Spiel hoechstens ein Tipp.
// 2. Jeder Tipp braucht mindestens den Mindest-Value (Einstellung, Standard 2 %) und eine Quote ab RULE.minLeg.
// 3. Gesamtquote mindestens RULE.minSlip.
// 4. Rangfolge: erwartetes Bankroll-Wachstum (Kelly-Wachstum) mit dem Einsatz, den die App empfiehlt.
//    Das gewichtet Trefferchance und Value gemeinsam: hoher Value bei kleiner Chance zaehlt weniger als
//    etwas weniger Value bei deutlich hoeherer Chance.
// 5. Hoechstens 3 Scheine; zwei Scheine teilen sich hoechstens einen Tipp, damit sie wirklich verschieden sind.
var RULE = { minLeg: 1.2, minSlip: 1.5, minLegs: 2, maxLegs: 3, show: 3, maxCands: 150, pool: 60 };
// Zweite feste Regel "Hohe Trefferchance": jeder Tipp mit mindestens 60 % Chance und nicht negativem Value (0 % oder mehr),
// 2er/3er-Kombi mit Gesamtquote ab 1,50, sortiert nach Trefferchance. Einzelwetten ab 65 % Chance.
var SAFE = { minP: 0.6, minEv: 0, show: 2, singleMinP: 0.65 };
function slipStakeFrac(p, o, st){ var k = kellyFull(p, o); return k > 0 ? Math.min(k * (st.kelly || 0.25), 0.03) : 0; }
function slipGrowth(p, o, st){
  var f = slipStakeFrac(p, o, st);
  if (!(f > 0)) return 0;
  return p * Math.log(1 + f * (o - 1)) + (1 - p) * Math.log(1 - f);
}
function legSig(l){ return l.mid + '|' + l.market + '|' + l.key; }
// Alle 2er- und 3er-Kombis aus den Kandidaten durchgehen; score(p, odds) bewertet, keep(p, odds) filtert.
// score(p, effektive Quote); keep(p, Quote); minEv: Mindest-Value des ganzen Scheins nach Steuer
function enumCombos(legs, score, keep, poolSize, minEv){
  var n = legs.length, pool = [], worst = -Infinity;
  function add(ls, p, o){
    if (!keep(p, o)) return;
    var tf = ls[0].tf || 1;
    if (minEv != null && p * o * tf - 1 < minEv - 1e-12) return;
    var sc = score(p, o * tf);
    if (pool.length >= poolSize && sc <= worst) return;
    pool.push({ legs: ls, odds: o, eff: o * (ls[0].tf || 1), p: p, ev: p * o * (ls[0].tf || 1) - 1, score: sc });
    if (pool.length > poolSize * 2){ pool.sort(cmpSlip); pool.length = poolSize; worst = pool[poolSize - 1].score; }
  }
  for (var i = 0; i < n; i++){
    var a = legs[i];
    for (var j = i + 1; j < n; j++){
      var b = legs[j];
      // eine Kombi setzt du bei einem Anbieter: alle Tipps muessen vom selben Anbieter sein
      if (b.mid === a.mid || b.prov !== a.prov) continue;
      var p2 = a.p * b.p, o2 = a.book * b.book;
      if (RULE.minLegs <= 2) add([a, b], p2, o2);
      if (RULE.maxLegs < 3) continue;
      for (var k = j + 1; k < n; k++){
        var c = legs[k];
        if (c.mid === a.mid || c.mid === b.mid || c.prov !== a.prov) continue;
        add([a, b, c], p2 * c.p, o2 * c.book);
      }
    }
  }
  pool.sort(cmpSlip);
  return pool.slice(0, poolSize);
}
function cmpSlip(a, b){ return (b.score - a.score) || (b.p - a.p) || (b.ev - a.ev); }
// Aus der Rangliste die besten Scheine, die sich hoechstens einen Tipp teilen
function diverse(pool, count){
  var out = [];
  for (var i = 0; i < pool.length && out.length < count; i++){
    var sigs = pool[i].legs.map(legSig);
    var clash = out.some(function(o){ var os = o.legs.map(legSig); return sigs.filter(function(x){ return os.indexOf(x) >= 0; }).length >= 2; });
    if (!clash) out.push(pool[i]);
  }
  return out;
}
function bestBets(matches, st){
  var all = [];
  matches.forEach(function(m){ selectionsFor(m, st.devig).forEach(function(x){ if (passes(x, st) && x.book >= RULE.minLeg) all.push(x); }); });
  var minEdge = st.minEdge == null ? 0.02 : st.minEdge;
  // Einzeltipp: Value nach Steuer. In Kombis zieht der Anbieter die Steuer nur einmal ab, daher gilt dort:
  // jeder Tipp mit Value vor Steuer UND der ganze Schein mit Value nach Steuer.
  var value = all.filter(function(x){ return x.ev >= minEdge; });
  var comboLegs = all.filter(function(x){ return (x.evRaw != null ? x.evRaw : x.ev) >= minEdge && !x.split; });
  value.sort(function(a, b){ return b.ev - a.ev || b.p - a.p; });
  comboLegs.sort(function(a, b){ return slipGrowth(b.p, b.book, st) - slipGrowth(a.p, a.book, st) || b.p - a.p; });
  var capped = comboLegs.length > RULE.maxCands;
  var vc = comboLegs.slice(0, RULE.maxCands);
  var pool = enumCombos(vc, function(p, o){ return slipGrowth(p, o, st); }, function(p, o){ return o >= RULE.minSlip - 1e-9; }, RULE.pool, minEdge);
  var slips = diverse(pool, RULE.show);
  // Hohe Trefferchance: sichere Tipps mit kleinem, aber nie negativem Value; Scheine, die schon oben stehen, nicht doppelt
  var sure = all.filter(function(x){ return x.p >= SAFE.minP && (x.evRaw != null ? x.evRaw : x.ev) >= SAFE.minEv - 1e-12 && !x.split; });
  var sureSingles = all.filter(function(x){ return x.p >= SAFE.minP && x.ev >= SAFE.minEv - 1e-12; });
  sure.sort(function(a, b){ return (b.p - a.p) || (b.ev - a.ev); });
  var sigOf = function(sl){ return sl.legs.map(legSig).sort().join(','); };
  var taken = {}; slips.forEach(function(sl){ taken[sigOf(sl)] = true; });
  var spool = enumCombos(sure.slice(0, RULE.maxCands), function(p, o){ return p + (p * o - 1) * 1e-6; }, function(p, o){ return o >= RULE.minSlip - 1e-9; }, RULE.pool, SAFE.minEv)
    .filter(function(sl){ return !taken[sigOf(sl)]; });
  var safeSlips = diverse(spool, SAFE.show);
  var singles = value.slice().sort(function(a, b){ return b.ev - a.ev; });
  var safeSingles = sureSingles.filter(function(x){ return x.p >= SAFE.singleMinP && x.ev < minEdge; }).sort(function(a, b){ return (b.p - a.p) || (b.ev - a.ev); });
  return { slips: slips, safeSlips: safeSlips, singles: singles, safeSingles: safeSingles, capped: capped, valueLegs: value.length, sureLegs: sure.length };
}

// Geladene Tagesdaten (von Claude in den Datenspeicher geschrieben) pruefen und vereinheitlichen.
function feedOdd(x){ return typeof x === 'number' && isFinite(x) && x > 1 && x < 1000 ? Math.round(x * 1000) / 1000 : null; }
function feedStr(x, max){ return typeof x === 'string' ? x.slice(0, max || 80) : ''; }
var SRC_KEYS = ['res.h', 'res.d', 'res.a', 'ou.o', 'ou.u', 'hc.h', 'hc.a'];
// Keine automatischen Buchmacher-Quoten: Betano traegst du selbst ein. Aeltere gespeicherte automatische Quoten werden verworfen.
var AUTO_BOOK_NAME = '';
function cleanSrc(o){
  var out = {};
  if (o && typeof o === 'object') SRC_KEYS.forEach(function(k){ if (typeof o[k] === 'string') out[k] = o[k].slice(0, 20); });
  return out;
}
function normalizeFeed(raw){
  if (!raw || typeof raw !== 'object') return null;
  var list = Array.isArray(raw.matches) ? raw.matches.slice(0, 1500) : [];
  var seen = {};
  var matches = [];
  list.forEach(function(r, i){
    if (!r || typeof r !== 'object') return;
    var home = feedStr(r.home), away = feedStr(r.away);
    if (!home || !away) return;
    var rr = r.ref || {}, rb = r.book || {};
    var ref = { h: feedOdd(rr.h), d: feedOdd(rr.d), a: feedOdd(rr.a) };
    var book = { h: feedOdd(rb.h), d: feedOdd(rb.d), a: feedOdd(rb.a) };
    var ou = null;
    if (r.ou && typeof r.ou === 'object'){
      var line = typeof r.ou.line === 'number' ? r.ou.line : NaN;
      var ro = r.ou.ref || {}, bo = r.ou.book || {};
      var oref = { o: feedOdd(ro.o), u: feedOdd(ro.u) };
      if (isHalfLine(line) && oref.o && oref.u) ou = { line: line, ref: oref, book: { o: feedOdd(bo.o), u: feedOdd(bo.u) } };
    }
    var sport = SPORTS[r.sport] ? r.sport : 'fb';
    var dc = null;
    if (sport === 'fb' && r.dc && typeof r.dc === 'object'){
      dc = { hx: feedOdd(r.dc.hx), xa: feedOdd(r.dc.xa), ha: feedOdd(r.dc.ha) };
    }
    var hc = null;
    if (r.hc && typeof r.hc === 'object' && hcLineOk(sport, r.hc.line)){
      var hr = r.hc.ref || {}, hb = r.hc.book || {};
      var href = { h: feedOdd(hr.h), a: feedOdd(hr.a) };
      if (href.h && href.a) hc = { line: r.hc.line, ref: href, book: { h: feedOdd(hb.h), a: feedOdd(hb.a) } };
    }
    var fixture = r.fixture === true;
    // Nur Pinnacle als Referenz: aeltere Daten mit anderer Referenz werden zu Spielen ohne Quoten (beim naechsten Laden neu)
    var srcName = feedStr(r.src, 40);
    if (srcName && srcName !== 'Pinnacle'){ ref = { h: null, d: null, a: null }; book = { h: null, d: null, a: null }; ou = null; hc = null; dc = null; fixture = true; srcName = ''; }
    if (!(ref.h && ref.a) && !ou && !hc && !fixture) return;
    var bookSrcName = feedStr(r.bookSrc, 40), bsrcClean = cleanSrc(r.bsrc);
    var foreign = Object.keys(bsrcClean).some(function(k){ return bsrcClean[k] !== AUTO_BOOK_NAME; }) || (bookSrcName && bookSrcName !== AUTO_BOOK_NAME);
    if (foreign){ book = { h: null, d: null, a: null }; if (ou) ou.book = { o: null, u: null }; if (hc) hc.book = { h: null, a: null }; bookSrcName = ''; bsrcClean = {}; }
    var id = feedStr(r.id, 120) || ('f' + i + '-' + (home + '-' + away).toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    if (seen[id]) id += '-' + i;
    seen[id] = true;
    var ko = typeof r.kickoff === 'string' ? Date.parse(r.kickoff) : NaN;
    matches.push({ id: id, feed: true, sport: sport, league: feedStr(r.league, 40), time: feedStr(r.time, 20),
      kickoff: isFinite(ko) ? ko : null, home: home, away: away, ref: ref, book: book, ou: ou, dc: dc, hc: hc, src: srcName, bookSrc: bookSrcName, noRef: r.noRef === true, refAt: typeof r.refAt === 'number' && isFinite(r.refAt) ? r.refAt : null, bsrc: bsrcClean, lkey: feedStr(r.lkey, 60), fixture: fixture && !(ref.h && ref.a) && !ou && !hc,
      oddsAt: typeof r.oddsAt === 'number' && isFinite(r.oddsAt) ? r.oddsAt : (typeof r.oddsAt === 'string' && isFinite(Date.parse(r.oddsAt)) ? Date.parse(r.oddsAt) : null) });
  });
  matches.sort(function(a, b){ return (a.kickoff || 0) - (b.kickoff || 0); });
  return { date: feedStr(raw.date, 10), fetchedAt: feedStr(raw.fetchedAt, 40), notes: feedStr(raw.notes, 600), matches: matches };
}
// Eigene Betano-Quoten des Nutzers ueberschreiben die geladenen.
// Eigene (Betano-)Quoten ueberschreiben nur die Felder, die der Nutzer eingetragen hat. Leere Felder = automatische Quote.
// m.ovf merkt sich, welche Ausgaenge eigene Quoten sind (fuer die Quellenangabe).
function applyOverride(m, ov){
  if (!ov) return m;
  var out = Object.assign({}, m), ovf = {};
  var pick = function(auto, val, tag){ var v = feedOdd(val); if (v){ ovf[tag] = true; return v; } return auto > 1 ? auto : null; };
  // Ue/U- und Handicap-Quoten gelten nur fuer die Linie, zu der sie eingetragen wurden. Hat sich die Linie verschoben, verfallen sie.
  var sameLine = function(a, b){ return a === undefined || a === b; };
  // Eigene Referenzquoten (z. B. Pinnacle von OddsPortal) nur, wenn keine geladen sind
  var hasRef = m.ref && m.ref.h > 1 && m.ref.a > 1;
  if (!hasRef && ov.ref && feedOdd(ov.ref.h) && feedOdd(ov.ref.a)){
    out.ref = { h: feedOdd(ov.ref.h), d: feedOdd(ov.ref.d), a: feedOdd(ov.ref.a) }; ovf.ref = true;
  }
  if (!m.ou && ov.ouRef && isHalfLine(ov.ouRef.line) && feedOdd(ov.ouRef.o) && feedOdd(ov.ouRef.u)){
    out.ou = { line: ov.ouRef.line, ref: { o: feedOdd(ov.ouRef.o), u: feedOdd(ov.ouRef.u) }, book: { o: null, u: null } }; ovf.ouRef = true;
  }
  if (!m.hc && (out.sport || 'fb') !== 'fb' && ov.hcRef && isHcLine(ov.hcRef.line) && feedOdd(ov.hcRef.h) && feedOdd(ov.hcRef.a)){
    out.hc = { line: ov.hcRef.line, ref: { h: feedOdd(ov.hcRef.h), a: feedOdd(ov.hcRef.a) }, book: { h: null, a: null } }; ovf.hcRef = true;
  }
  if (ovf.ref || ovf.ouRef || ovf.hcRef) out.fixture = false;
  m = out;
  if (ov.book){ var b = m.book || {}; out.book = { h: pick(b.h, ov.book.h, 'res.h'), d: pick(b.d, ov.book.d, 'res.d'), a: pick(b.a, ov.book.a, 'res.a') }; }
  if (m.ou && ov.ou && sameLine(ov.ou.line, m.ou.line)){ var ob = m.ou.book || {}; out.ou = Object.assign({}, m.ou, { book: { o: pick(ob.o, ov.ou.o, 'ou.o'), u: pick(ob.u, ov.ou.u, 'ou.u') } }); }
  if (out.sport === 'fb' && ov.dc){ var d = m.dc || {}; out.dc = { hx: pick(d.hx, ov.dc.hx, 'dc.hx'), xa: pick(d.xa, ov.dc.xa, 'dc.xa'), ha: pick(d.ha, ov.dc.ha, 'dc.ha') }; }
  if (out.sport === 'fb' && ov.x && typeof ov.x === 'object'){
    out.xb = Object.assign({}, m.xb || {});
    Object.keys(ov.x).forEach(function(k){ var v = feedOdd(ov.x[k]); if (v){ out.xb[k] = v; ovf['x.' + k] = true; } });
  }
  if (m.hc && ov.hc && sameLine(ov.hc.line, m.hc.line)){ var hb = m.hc.book || {}; out.hc = Object.assign({}, m.hc, { book: { h: pick(hb.h, ov.hc.h, 'hc.h'), a: pick(hb.a, ov.hc.a, 'hc.a') } }); }
  out.ovf = ovf;
  out.mine = Object.keys(ovf).filter(function(k){ return k !== 'ref' && k !== 'ouRef' && k !== 'hcRef'; }).length > 0;
  out.ownRef = !!(ovf.ref || ovf.ouRef || ovf.hcRef);
  return out;
}
function hasStarted(m, now){ return m.kickoff != null && now >= m.kickoff; }
// Faire Quoten je Ausgang, auch ohne Buchmacher-Quote (fuer "Value ab ...").
function fairOddsFor(m, method){
  var out = { res: {}, ou: {}, dc: {}, hc: {}, x: {} };
  var ref = m.ref || {};
  if (ref.h > 1 && ref.a > 1){
    var keys = ref.d > 1 ? ['h', 'd', 'a'] : ['h', 'a'];
    var f = fairProbs(keys.map(function(k){ return ref[k]; }), method);
    keys.forEach(function(k, i){ out.res[k] = 1 / f[i]; });
    if (ref.d > 1 && (m.sport || 'fb') === 'fb'){
      out.dc = { hx: 1 / (f[0] + f[1]), xa: 1 / (f[1] + f[2]), ha: 1 / (f[0] + f[2]) };
    }
  }
  if (m.hc && hcLineOk(m.sport, m.hc.line) && m.hc.ref && m.hc.ref.h > 1 && m.hc.ref.a > 1){
    var hf = fairProbs([m.hc.ref.h, m.hc.ref.a], method);
    out.hc = { h: 1 / hf[0], a: 1 / hf[1] };
  }
  if (m.ou && m.ou.ref && m.ou.ref.o > 1 && m.ou.ref.u > 1){
    var g = fairProbs([m.ou.ref.o, m.ou.ref.u], method);
    out.ou.o = 1 / g[0]; out.ou.u = 1 / g[1];
  }
  return out;
}

function allPicks(m, method){
  var real = {};
  selectionsFor(m, method).forEach(function(s){ real[s.market + '|' + s.key] = s; });
  var q = 2;
  var fill = Object.assign({}, m, {
    book: { h: q, d: q, a: q },
    dc: (m.sport || 'fb') === 'fb' ? { hx: q, xa: q, ha: q } : null,
    ou: m.ou ? Object.assign({}, m.ou, { book: { o: q, u: q } }) : null,
    hc: m.hc ? Object.assign({}, m.hc, { book: { h: q, a: q } }) : null,
    xb: {}
  });
  var groups = {};
  return selectionsFor(fill, method).filter(function(s){ return s.p < 0.999; }).map(function(s){
    var r = real[s.market + '|' + s.key];
    return Object.assign({}, s, { book: r ? r.book : null, ev: r ? r.ev : null, src: r ? r.src : '', est: !!(r && r.est), model: s.market === 'x' && !!s.model, group: s.market === 'x' ? groups[s.key] : MARKETS[s.market] });
  });
}

// Tipp nach Endstand abrechnen: 'won' | 'lost' | null (unbekannt). hs/as = Tore/Punkte Heim/Gast.
function settleLeg(l, hs, as){
  if (!(hs >= 0) || !(as >= 0)) return null;
  var t = hs + as, d = hs - as, k = l.key, w;
  switch (l.market){
    case 'res':
      if (d === 0 && l.sport && l.sport !== 'fb') return null; // Sieger inkl. Verlaengerung: Gleichstand = Endstand unvollstaendig
      w = k === 'h' ? d > 0 : (k === 'a' ? d < 0 : d === 0); break;
    case 'dc': w = k === 'hx' ? d >= 0 : (k === 'xa' ? d <= 0 : d !== 0); break;
    case 'ou': if (!isHalfLine(l.line)) return null; w = k === 'o' ? t > l.line : t < l.line; break;
    case 'hc': {
      if (!(isHcLine(l.line) || isAhLine(l.line))) return null;
      // Marge aus Sicht des Tipps; Viertel-Linien = je halber Einsatz auf die beiden Nachbarlinien
      var base2 = k === 'h' ? d : -d, L2 = k === 'h' ? l.line : -l.line;
      var q = Math.abs(L2 * 4 - Math.round(L2 * 4)) < 1e-9 && Math.abs((L2 * 2) - Math.round(L2 * 2)) > 1e-9;
      var one = function(L){ var mm = base2 + L; return mm > 0 ? 1 : (mm < 0 ? -1 : 0); };
      if (!q){ var r1 = one(L2); return r1 > 0 ? 'won' : (r1 < 0 ? 'lost' : 'void'); }
      var a1 = one(L2 - 0.25), a2 = one(L2 + 0.25), sum = a1 + a2;
      return sum === 2 ? 'won' : (sum === -2 ? 'lost' : (sum === 1 ? 'halfwon' : (sum === -1 ? 'halflost' : 'void')));
    }
    case 'x': {
      var mo = /^([ou])(\d)(\d)$/.exec(k);
      if (mo){ var L = +(mo[2] + '.' + mo[3]); w = mo[1] === 'o' ? t > L : t < L; break; }
      var X = { btsy: hs > 0 && as > 0, btsn: !(hs > 0 && as > 0), h05: hs > 0, h15: hs > 1, a05: as > 0, a15: as > 1,
        hm15: d >= 2, ap15: d <= 1, am15: d <= -2, hp15: d >= -1, ho15: d > 0 && t > 1, ao15: d < 0 && t > 1,
        hxu35: d >= 0 && t < 4, xau35: d <= 0 && t < 4 };
      if (!(k in X)) return null;
      w = X[k]; break;
    }
    default: return null;
  }
  return w ? 'won' : 'lost';
}
// Zustaende je Tipp: open, won, lost, void (Einsatz zurueck), halfwon, halflost (Viertel-Linien)
function slipResult(legStates){
  if (legStates.some(function(s){ return s === 'lost'; })) return 'lost';
  if (!legStates.length || legStates.some(function(s){ return s === 'open' || s == null; })) return 'open';
  if (legStates.every(function(s){ return s === 'void'; })) return 'void';
  if (legStates.some(function(s){ return s === 'halfwon' || s === 'halflost'; })) return 'part';
  return 'won';
}
function legFactor(l){ return l.state === 'won' ? l.book : (l.state === 'void' ? 1 : (l.state === 'halfwon' ? (l.book + 1) / 2 : (l.state === 'halflost' ? 0.5 : 0))); }
// Auszahlung eines Scheins: stornierte Tipps zaehlen mit Quote 1
// Wettsteuer (z. B. Betano) wird von der Auszahlung eines gewonnenen Scheins abgezogen, nicht von Rueckerstattungen
function slipPayout(bet){
  if (bet.status === 'lost') return 0;
  if (bet.status === 'void') return bet.stake;
  if (bet.status !== 'won' && bet.status !== 'part') return null;
  // Gesamtquote, wie du sie eingetragen hast; Tipps mit Rueckerstattung oder halbem Ergebnis anteilig herausrechnen
  var o = bet.odds > 1 ? bet.odds : bet.legs.reduce(function(a, l){ return a * l.book; }, 1);
  bet.legs.forEach(function(l){ if (l.state !== 'won' && l.book > 1) o *= legFactor(l) / l.book; });
  var tf = bet.tax > 0 && bet.tax <= 1 ? bet.tax : 1;
  return bet.stake * o * (o > 1 ? tf : 1);
}

function kellyFull(p, o){ return o > 1 ? (p * o - 1) / (o - 1) : 0; }
function stakeFor(p, o, bank, frac){
  var k = kellyFull(p, o);
  if (!(k > 0) || !(bank > 0)) return 0;
  return Math.round(bank * Math.min(k * frac, 0.03) * 10) / 10;
}
// Eingetragene Betano-Quoten (ov.bt) als eigenes Spiel-Objekt mit Betano-Quoten zur aktuellen Linie
function withBetano(m, bt){
  if (!bt || typeof bt !== 'object') return null;
  var g = function(t){ return bt[t] > 1 ? bt[t] : null; };
  return Object.assign({}, m, { book: { h: g('res.h'), d: g('res.d'), a: g('res.a') }, dc: (m.sport || 'fb') === 'fb' ? { hx: g('dc.hx'), xa: g('dc.xa'), ha: g('dc.ha') } : null,
    ou: m.ou ? Object.assign({}, m.ou, { book: bt.ouLine === m.ou.line ? { o: g('ou.o'), u: g('ou.u') } : { o: null, u: null } }) : null,
    hc: m.hc ? Object.assign({}, m.hc, { book: bt.hcLine === m.hc.line ? { h: g('hc.h'), a: g('hc.a') } : { h: null, a: null } }) : null,
    bsrc: {}, ovf: {}, btClone: true });
}
// Surebets zwischen deinen Anbietern: je Ausgang die beste Quote (nach Wettsteuer); Summe der Kehrwerte unter 1 = sicherer Gewinn.
// books: [{ name, tf, m }] (m = Spiel mit den Quoten dieses Anbieters). Auch 1X2 gegen Doppelte Chance (z. B. 1 bei bet365, X2 bei Betano).
function sbOdd(m, mk, k){
  if (mk === 'res') return m.book && m.book[k];
  if (mk === 'dc') return m.dc && m.dc[k];
  if (mk === 'ou') return m.ou && m.ou.book && m.ou.book[k];
  if (mk === 'hc') return m.hc && m.hc.book && m.hc.book[k];
  return null;
}
function sbLabel(m, mk, k){
  if (mk === 'res') return k === 'h' ? m.home : (k === 'a' ? m.away : 'Unentschieden');
  if (mk === 'dc') return { hx: m.home + ' oder Remis', xa: 'Remis oder ' + m.away, ha: m.home + ' oder ' + m.away }[k];
  if (mk === 'ou') return (k === 'o' ? 'Über ' : 'Unter ') + fmtLine(m.ou.line);
  if (mk === 'hc') return (k === 'h' ? m.home + ' ' + fmtHc(m.hc.line) : m.away + ' ' + fmtHc(-m.hc.line));
  return k;
}
function findSurebets(m, books){
  var out = [], sport = m.sport || 'fb', ref = m.ref || {};
  var groups = [];
  if (sport === 'fb' && ref.d > 1){
    groups.push({ market: 'res', parts: [['res', 'h'], ['res', 'd'], ['res', 'a']] });
    groups.push({ market: 'res+dc', parts: [['res', 'h'], ['dc', 'xa']] }, { market: 'res+dc', parts: [['res', 'a'], ['dc', 'hx']] }, { market: 'res+dc', parts: [['res', 'd'], ['dc', 'ha']] });
  } else groups.push({ market: 'res', parts: [['res', 'h'], ['res', 'a']] });
  if (m.ou) groups.push({ market: 'ou', parts: [['ou', 'o'], ['ou', 'u']], line: m.ou.line });
  if (m.hc) groups.push({ market: 'hc', parts: [['hc', 'h'], ['hc', 'a']], line: m.hc.line });
  groups.forEach(function(g){
    var legs = g.parts.map(function(pt){
      var best = null;
      books.forEach(function(bk){
        var bm = bk.m;
        if (pt[0] === 'ou' && !(bm.ou && bm.ou.line === g.line)) return;
        if (pt[0] === 'hc' && !(bm.hc && bm.hc.line === g.line)) return;
        var o = sbOdd(bm, pt[0], pt[1]);
        if (!(o > 1)) return;
        var e = o * (bk.tf > 0 && bk.tf <= 1 ? bk.tf : 1);
        if (!best || e > best.eff) best = { book: bk.name, market: pt[0], key: pt[1], odds: o, eff: e, label: sbLabel(m, pt[0], pt[1]) };
      });
      return best;
    });
    if (legs.some(function(l){ return !l; })) return;
    var S = legs.reduce(function(a, l){ return a + 1 / l.eff; }, 0);
    if (S < 1 - 1e-9) out.push({ mid: m.id, game: m.home + ' – ' + m.away, sport: sport, league: m.league, kickoff: m.kickoff, market: g.market, legs: legs, S: S, profit: 1 / S - 1 });
  });
  return out.sort(function(a, b){ return b.profit - a.profit; });
}
// Einsaetze fuer einen Gesamtbetrag: gleiche Auszahlung bei jedem Ausgang, auf 10 Cent gerundet; Gewinn = schlechtester Fall
function surebetStakes(sb, total){
  var stakes = sb.legs.map(function(l){ return Math.round(total / (l.eff * sb.S) * 10) / 10; });
  var sum = stakes.reduce(function(a, x){ return a + x; }, 0);
  var pays = stakes.map(function(x, i){ return x * sb.legs[i].eff; });
  var minPay = Math.min.apply(null, pays);
  return { stakes: stakes, sum: Math.round(sum * 100) / 100, pays: pays, profit: Math.round((minPay - sum) * 100) / 100 };
}
// Profi-Auswertung des Tagebuchs: erwarteter gegen tatsaechlichen Gewinn, Schwankungsband, Drawdown, Aufschluesselung.
// Gewinn eines Scheins ist zweiwertig: +Einsatz*(Quote*Steuer-1) mit Chance p, sonst -Einsatz. Varianz = Einsatz^2 * (Quote*Steuer)^2 * p*(1-p).
var EDGE_TIERS = [[-Infinity, 0.02, 'unter 2 %'], [0.02, 0.05, '2–5 %'], [0.05, 0.1, '5–10 %'], [0.1, Infinity, 'ab 10 %']];
function betTax(b){ return b.tax > 0 && b.tax <= 1 ? b.tax : 1; }
function betEdge(b){ return b.p * b.odds * betTax(b) - 1; }
function betGroupKey(b, by){
  var legs = b.legs || [];
  var one = function(f){ var v = legs.map(f).filter(function(x, i, a){ return a.indexOf(x) === i; }); return v.length === 1 ? v[0] : null; };
  if (by === 'sport'){ var sp = one(function(l){ return l.sport || 'fb'; }); return sp ? (SPORTS[sp] ? SPORTS[sp].name : sp) : 'Gemischt'; }
  if (by === 'market'){ var mk = one(function(l){ return l.market; }); return mk ? (MARKETS[mk] || mk) : 'Gemischt'; }
  if (by === 'book') return b.book || 'Betano';
  if (by === 'legs') return legs.length <= 1 ? 'Einzelwette' : (legs.length >= 4 ? '4er und mehr' : legs.length + 'er-Kombi');
  var e = betEdge(b);
  for (var i = 0; i < EDGE_TIERS.length; i++) if (e >= EDGE_TIERS[i][0] && e < EDGE_TIERS[i][1]) return EDGE_TIERS[i][2];
  return EDGE_TIERS[0][2];
}
function clvStats(vals){
  var n = vals.length; if (!n) return null;
  var mean = vals.reduce(function(a, x){ return a + x; }, 0) / n;
  var sd = n > 1 ? Math.sqrt(vals.reduce(function(a, x){ return a + (x - mean) * (x - mean); }, 0) / (n - 1)) : 0;
  var se = n > 1 ? sd / Math.sqrt(n) : 0;
  return { n: n, mean: mean, sd: sd, lo: mean - 1.96 * se, hi: mean + 1.96 * se };
}
function legClv(l){ return l.close > 1 && l.book > 1 ? l.book / l.close - 1 : null; }
function analyzeBets(bets, by){
  var played = (bets || []).filter(function(b){ return b && b.status !== 'open' && b.status !== 'void' && b.stake > 0 && b.odds > 1 && b.p > 0 && b.p < 1 && slipPayout(b) != null; })
    .slice().sort(function(a, b){ return (a.at || 0) - (b.at || 0); });
  var stake = 0, profit = 0, exp = 0, vr = 0, peak = 0, maxDD = 0, curve = [{ act: 0, exp: 0, sd: 0 }];
  var groups = {};
  played.forEach(function(b){
    var eff = b.odds * betTax(b), pr = slipPayout(b) - b.stake, ex = b.stake * (b.p * eff - 1), v = b.stake * b.stake * eff * eff * b.p * (1 - b.p);
    stake += b.stake; profit += pr; exp += ex; vr += v;
    if (profit > peak) peak = profit;
    if (peak - profit > maxDD) maxDD = peak - profit;
    curve.push({ act: profit, exp: exp, sd: Math.sqrt(vr) });
    var k = betGroupKey(b, by || 'sport');
    var g = groups[k] || (groups[k] = { key: k, n: 0, stake: 0, profit: 0, exp: 0, clv: [] });
    g.n++; g.stake += b.stake; g.profit += pr; g.exp += ex;
    (b.legs || []).forEach(function(l){ var c = legClv(l); if (c != null) g.clv.push(c); });
  });
  var allClv = [];
  (bets || []).forEach(function(b){ (b.legs || []).forEach(function(l){ var c = legClv(l); if (c != null) allClv.push(c); }); });
  var sd = Math.sqrt(vr);
  var list = Object.keys(groups).map(function(k){ var g = groups[k]; return { key: k, n: g.n, stake: g.stake, profit: g.profit, roi: g.stake ? g.profit / g.stake : 0, exp: g.exp, clv: clvStats(g.clv) }; })
    .sort(function(a, b){ return b.stake - a.stake; });
  return { n: played.length, stake: stake, profit: profit, exp: exp, sd: sd, z: sd > 0 ? (profit - exp) / sd : 0,
    roi: stake ? profit / stake : 0, roiExp: stake ? exp / stake : 0,
    roiLo: stake ? (profit - 1.96 * sd) / stake : 0, roiHi: stake ? (profit + 1.96 * sd) / stake : 0,
    maxDD: maxDD, curve: curve, groups: list, clv: clvStats(allClv) };
}



// Abruf bei The Odds API (v4). Referenz: Pinnacle, Ersatz: Betfair-Boerse. Betano liefert die API nicht, diese Quoten traegst du selbst ein.
var API_BASE = 'https://api.the-odds-api.com';
// Referenz (scharf, ohne/mit kleiner Marge) in dieser Reihenfolge; deutsche Buchmacher liefern eine automatische Quote.
// Alle fuenf zusammen kosten wie einer (bis 10 Buchmacher zaehlen als 1 Region).
// Referenz: ausschliesslich Pinnacle. Spiele ohne Pinnacle-Quote bekommen keine automatische Chance.
var REF_BOOKS = ['pinnacle'];
// Buchmacher-Quoten werden nicht geladen: die Betano-Quote traegst du selbst ein (sicherer)
var DE_BOOKS = [];
var BOOK_VER = 2;
var BOOK_NAMES = { betano_uk: 'Betano UK', pinnacle: 'Pinnacle', betfair_ex_eu: 'Betfair-Börse', matchbook: 'Matchbook', tipico_de: 'Tipico', winamax_de: 'Winamax' };
var LEAGUES = [
  { key: 'soccer_germany_bundesliga', name: 'Bundesliga', sport: 'fb', on: true },
  { key: 'soccer_germany_bundesliga2', name: '2. Bundesliga', sport: 'fb', on: true },
  { key: 'soccer_epl', name: 'Premier League', sport: 'fb', on: true },
  { key: 'soccer_spain_la_liga', name: 'La Liga', sport: 'fb', on: true },
  { key: 'soccer_italy_serie_a', name: 'Serie A', sport: 'fb', on: true },
  { key: 'soccer_france_ligue_one', name: 'Ligue 1', sport: 'fb', on: true },
  { key: 'soccer_uefa_champs_league', name: 'Champions League', sport: 'fb', on: true, cup: true },
  { key: 'soccer_germany_dfb_pokal', name: 'DFB-Pokal', sport: 'fb', on: true, cup: true },
  { key: 'soccer_fa_cup', name: 'FA Cup', sport: 'fb', on: true, cup: true },
  { key: 'soccer_england_efl_cup', name: 'EFL Cup', sport: 'fb', on: true, cup: true },
  { key: 'soccer_spain_copa_del_rey', name: 'Copa del Rey', sport: 'fb', on: true, cup: true },
  { key: 'soccer_italy_coppa_italia', name: 'Coppa Italia', sport: 'fb', on: true, cup: true },
  { key: 'soccer_france_coupe_de_france', name: 'Coupe de France', sport: 'fb', on: true, cup: true },
  { key: 'soccer_uefa_europa_league', name: 'Europa League', sport: 'fb', on: false, cup: true },
  { key: 'soccer_uefa_europa_conference_league', name: 'Conference League', sport: 'fb', on: false, cup: true },
  { key: 'basketball_nba', name: 'NBA', sport: 'bb', on: true },
  { key: 'basketball_euroleague', name: 'Euroleague', sport: 'bb', on: false },
  { key: 'icehockey_nhl', name: 'NHL', sport: 'ih', on: true },
  { key: 'icehockey_sweden_hockey_league', name: 'SHL (Schweden)', sport: 'ih', on: false },
  { key: 'icehockey_liiga', name: 'Liiga (Finnland)', sport: 'ih', on: false }
];
function leagueByKey(k){ return LEAGUES.filter(function(l){ return l.key === k; })[0] || null; }
// Asiatisches Handicap im Fussball: 1 Abruf mehr je Liga (in den Einstellungen abschaltbar)
var AH_FB = true;
function marketsFor(sport){ return sport === 'fb' ? (AH_FB ? ['h2h', 'totals', 'spreads'] : ['h2h', 'totals']) : ['h2h', 'spreads', 'totals']; }
// Kosten pro Laden: Anzahl Maerkte je Liga (bis 10 Buchmacher zaehlen wie 1 Region)
function costFor(leagues){ return leagues.reduce(function(a, l){ return a + marketsFor(l.sport).length; }, 0); }
function isoNoMs(ms){ return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function apiRoot(base){ var b = String(base || '').trim().replace(/\/+$/, ''); return b || API_BASE; }
function qs(o){ return Object.keys(o).filter(function(k){ return o[k] != null && o[k] !== ''; }).map(function(k){ return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&'); }
function sportsUrl(base, key){ return apiRoot(base) + '/v4/sports/?' + qs({ apiKey: key }); }
function oddsUrl(base, key, league, fromMs, toMs){
  return apiRoot(base) + '/v4/sports/' + encodeURIComponent(league.key) + '/odds/?' + qs({
    apiKey: key, bookmakers: REF_BOOKS.concat(DE_BOOKS).join(','), markets: marketsFor(league.sport).join(','),
    oddsFormat: 'decimal', dateFormat: 'iso', commenceTimeFrom: isoNoMs(fromMs), commenceTimeTo: isoNoMs(toMs) });
}
// Spielplan (kostenlos) und Endstaende (2 Abrufe je Liga)
function eventsUrl(base, key, league, fromMs, toMs){
  return apiRoot(base) + '/v4/sports/' + encodeURIComponent(league.key) + '/events/?' + qs({ apiKey: key, dateFormat: 'iso', commenceTimeFrom: isoNoMs(fromMs), commenceTimeTo: isoNoMs(toMs) });
}
function scoresUrl(base, key, sportKey, ids){
  return apiRoot(base) + '/v4/sports/' + encodeURIComponent(sportKey) + '/scores/?' + qs({ apiKey: key, daysFrom: 3, dateFormat: 'iso', eventIds: ids.join(',') });
}
function fixturesFromEvents(events, league, nowMs){
  var out = [];
  (Array.isArray(events) ? events : []).forEach(function(ev){
    if (!ev || typeof ev.id !== 'string' || typeof ev.home_team !== 'string' || typeof ev.away_team !== 'string') return;
    var ko = Date.parse(ev.commence_time);
    if (!isFinite(ko) || ko <= nowMs) return;
    out.push({ id: ev.id, sport: league.sport, league: league.name, lkey: league.key, kickoff: new Date(ko).toISOString(), time: timeLabel(ko, nowMs),
      home: ev.home_team, away: ev.away_team, ref: { h: null, d: null, a: null }, book: { h: null, d: null, a: null }, ou: null, hc: null, dc: null, fixture: true, src: '' });
  });
  return out;
}
// Endstand aus der Scores-Antwort: { hs, as } nur bei abgeschlossenen Spielen
function scoreOf(ev){
  if (!ev || ev.completed !== true || !Array.isArray(ev.scores)) return null;
  var get = function(n){ var x = ev.scores.filter(function(s){ return s && s.name === n; })[0]; var v = x ? parseFloat(x.score) : NaN; return isFinite(v) && v >= 0 ? v : null; };
  var hs = get(ev.home_team), as = get(ev.away_team);
  return hs == null || as == null ? null : { hs: hs, as: as };
}
function priceOk(x){ return typeof x === 'number' && isFinite(x) && x > 1 && x < 1000; }
function findOutcome(mk, name){ var o = (mk && Array.isArray(mk.outcomes) ? mk.outcomes : []).filter(function(x){ return x && x.name === name; }); return o.length === 1 ? o[0] : null; }
function convH2h(mk, ev, sport){
  var h = findOutcome(mk, ev.home_team), a = findOutcome(mk, ev.away_team), d = findOutcome(mk, 'Draw');
  if (!h || !a || !priceOk(h.price) || !priceOk(a.price)) return null;
  if (sport === 'fb' && !(d && priceOk(d.price))) return null;
  return { h: h.price, d: d && priceOk(d.price) ? d.price : null, a: a.price };
}
function convTotals(mk){
  var o = findOutcome(mk, 'Over'), u = findOutcome(mk, 'Under');
  if (!o || !u || !priceOk(o.price) || !priceOk(u.price) || o.point !== u.point || !isHalfLine(o.point)) return null;
  return { line: o.point, o: o.price, u: u.price };
}
function convSpreads(mk, ev, sport){
  var h = findOutcome(mk, ev.home_team), a = findOutcome(mk, ev.away_team);
  if (!h || !a || !priceOk(h.price) || !priceOk(a.price) || typeof h.point !== 'number' || typeof a.point !== 'number') return null;
  if (Math.abs(h.point + a.point) > 1e-9 || !hcLineOk(sport || 'bb', h.point)) return null;
  return { line: h.point, h: h.price, a: a.price };
}
// Erster Referenz-Buchmacher (Pinnacle vor Betfair), dessen Markt vollstaendig und gueltig ist
function refMarket(ev, mkey, conv){
  var books = Array.isArray(ev.bookmakers) ? ev.bookmakers : [];
  for (var i = 0; i < REF_BOOKS.length; i++){
    var bm = books.filter(function(b){ return b && b.key === REF_BOOKS[i]; })[0];
    var mk = bm && Array.isArray(bm.markets) ? bm.markets.filter(function(m){ return m && m.key === mkey; })[0] : null;
    var v = mk ? conv(mk) : null;
    if (v){ var at = Date.parse(mk.last_update || bm.last_update || ''); return { v: v, book: REF_BOOKS[i], at: isFinite(at) ? at : null }; }
  }
  return null;
}
// Beste Quote deutscher Buchmacher je Ausgang. Ue/U und Handicap nur bei derselben Linie wie die Referenz.
// Beste Quote deutscher Buchmacher je Ausgang (mit Quelle je Ausgang). Ue/U und Handicap nur bei derselben Linie wie die Referenz.
// twoWay: Referenz hat kein Remis (z. B. Sieger inkl. Verlaengerung) -> 3-Weg-Maerkte der Buchmacher passen nicht und werden verworfen.
function deMarket(ev, mkey, conv, keys, line, twoWay){
  var books = Array.isArray(ev.bookmakers) ? ev.bookmakers : [];
  var best = {}, src = {};
  DE_BOOKS.forEach(function(bk){
    var bm = books.filter(function(b){ return b && b.key === bk; })[0];
    var mk = bm && Array.isArray(bm.markets) ? bm.markets.filter(function(m){ return m && m.key === mkey; })[0] : null;
    var v = mk ? conv(mk) : null;
    if (!v || (line != null && v.line !== line)) return;
    if (twoWay && v.d != null) return;
    keys.forEach(function(k){ if (v[k] > 1 && !(best[k] >= v[k])){ best[k] = v[k]; src[k] = BOOK_NAMES[bk]; } });
  });
  return { best: best, src: src };
}
function timeLabel(ms, nowMs){
  try {
    var d = new Date(ms);
    var hm = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }).format(d);
    var day = function(x){ return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(x); };
    if (day(d) === day(new Date(nowMs))) return hm;
    return new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', weekday: 'short' }).format(d).replace('.', '') + ' ' + hm;
  } catch (e) { return ''; }
}
function convertEvents(events, league, nowMs){
  var out = [];
  (Array.isArray(events) ? events : []).forEach(function(ev){
    if (!ev || typeof ev.id !== 'string' || typeof ev.home_team !== 'string' || typeof ev.away_team !== 'string') return;
    var ko = Date.parse(ev.commence_time);
    if (!isFinite(ko) || ko <= nowMs) return;
    var sport = league.sport;
    var r = refMarket(ev, 'h2h', function(mk){ return convH2h(mk, ev, sport); });
    var t = refMarket(ev, 'totals', convTotals);
    var s = refMarket(ev, 'spreads', function(mk){ return convSpreads(mk, ev, sport); });
    if (!r && !t && !s) return;
    var used = [r, t, s].filter(Boolean).map(function(x){ return BOOK_NAMES[x.book]; });
    used = used.filter(function(x, i){ return used.indexOf(x) === i; });
    var none = { best: {}, src: {} };
    var dr = r ? deMarket(ev, 'h2h', function(mk){ return convH2h(mk, ev, sport); }, r.v.d == null ? ['h', 'a'] : ['h', 'd', 'a'], null, r.v.d == null) : none;
    var dt = t ? deMarket(ev, 'totals', convTotals, ['o', 'u'], t.v.line) : none;
    var ds = s ? deMarket(ev, 'spreads', function(mk){ return convSpreads(mk, ev, sport); }, ['h', 'a'], s.v.line) : none;
    var bsrc = {};
    Object.keys(dr.src).forEach(function(k){ bsrc['res.' + k] = dr.src[k]; });
    Object.keys(dt.src).forEach(function(k){ bsrc['ou.' + k] = dt.src[k]; });
    Object.keys(ds.src).forEach(function(k){ bsrc['hc.' + k] = ds.src[k]; });
    var ats = [r, t, s].filter(function(x){ return x && x.at; }).map(function(x){ return x.at; });
    var refAt = ats.length ? Math.min.apply(null, ats) : null;
    var bused = Object.keys(bsrc).map(function(k){ return bsrc[k]; }).filter(function(x, i, arr){ return arr.indexOf(x) === i; });
    out.push({
      id: ev.id, sport: sport, league: league.name, kickoff: new Date(ko).toISOString(), time: timeLabel(ko, nowMs),
      home: ev.home_team, away: ev.away_team,
      ref: r ? { h: r.v.h, d: r.v.d, a: r.v.a } : { h: null, d: null, a: null },
      book: { h: dr.best.h || null, d: dr.best.d || null, a: dr.best.a || null },
      ou: t ? { line: t.v.line, ref: { o: t.v.o, u: t.v.u }, book: { o: dt.best.o || null, u: dt.best.u || null } } : null,
      hc: s ? { line: s.v.line, ref: { h: s.v.h, a: s.v.a }, book: { h: ds.best.h || null, a: ds.best.a || null } } : null,
      dc: null, src: used.join(' + '), bookSrc: bused.join(' / '), bsrc: bsrc, lkey: league.key, oddsAt: nowMs, refAt: refAt
    });
  });
  return out;
}
function buildFeed(matches, nowMs, leagueCount){
  var notes = 'Referenz ist ausschließlich Pinnacle (' + matches.length + ' Spiele mit Pinnacle-Quoten, ' + leagueCount + (leagueCount === 1 ? ' Liga' : ' Ligen') + ' abgefragt). ' +
    'Die Quoten deines Anbieters (Betano oder bet365) trägst du selbst ein. ' +
    'Doppelte Chance, Beide treffen, Tore und Team-Tore: Chance aus Pinnacle 1X2 und Über/Unter berechnet (kein zusätzlicher Abruf), die Quote deines Anbieters aus deinen 1X2-Quoten geschätzt.';
  var date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(nowMs));
  return { date: date, fetchedAt: new Date(nowMs).toISOString(), notes: notes, matches: matches };
}
function parseQuota(get){
  var n = function(k){ var v = get(k); var x = v == null ? NaN : parseFloat(v); return isFinite(x) ? x : null; };
  return { remaining: n('x-requests-remaining'), used: n('x-requests-used'), last: n('x-requests-last') };
}
function apiErrorText(status, body){
  var b = String(body || '').toLowerCase();
  if (status === -1) return 'Die Antwort hatte ein unerwartetes Format. Prüfe die Adresse des Zwischendienstes in den Einstellungen.';
  if (status === -2) return 'Keine Liga konnte geladen werden. Versuch es später noch einmal.';
  if (status === -3) return 'Zu wenige Abrufe übrig für alle Quoten. Spielplan ist aktuell; lade Quoten gezielt pro Liga.';
  if (status === 0) return 'Keine Verbindung zu The Odds API. Prüfe dein Internet. Klappt es mit Internet trotzdem nicht, blockiert der Browser den direkten Abruf: richte dann den Zwischendienst ein (Anleitung, Schritt 6).';
  if (b.indexOf('quota') >= 0 || b.indexOf('usage') >= 0) return 'Dein Kontingent bei The Odds API ist aufgebraucht. Es füllt sich mit dem nächsten Abrechnungsmonat wieder auf.';
  if (status === 401) return 'Der API-Schlüssel wird nicht akzeptiert. Prüfe ihn in den Einstellungen.';
  if (status === 429) return 'Zu viele Abrufe in kurzer Zeit. Versuch es in einer Minute noch einmal.';
  if (status === 422) return 'The Odds API hat die Anfrage abgelehnt (ungültige Liga oder Einstellung).';
  return 'The Odds API antwortet mit Fehler ' + status + '. Versuch es später noch einmal.';
}
// Spar-Modus: Tagesanteil am Restkontingent (20 Abrufe Reserve fuer Ergebnisse und Knopfdruck)
// Spar-Modus fuer 500 Abrufe im Monat:
// - Quoten einer Liga erst, wenn ihr naechstes Spiel in hoechstens 6 Std anpfeift (fruehere Quoten waeren bis dahin veraltet).
// - Danach hoechstens alle 4 Std neu, in den 90 Min vor Anpfiff noch einmal, wenn die Quoten aelter als 2 Std sind.
// - Tagesbudget nach Wochentag gewichtet: am Wochenende spielen viel mehr Ligen.
var SMART_RESERVE = 20, SMART_AHEAD = 6 * 3600000, SMART_FRESH = 4 * 3600000, SMART_SOON = 90 * 60000, SMART_FRESH_SOON = 2 * 3600000;
// Gewicht je Wochentag (So, Mo, ..., Sa)
var DAY_WEIGHT = [2, 1, 1, 1, 1, 1.5, 2.5];
function berlinDay(ms){ try { var w = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', weekday: 'short' }).format(new Date(ms)); return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(w); } catch (e) { return new Date(ms).getDay(); } }
function daysLeftInMonth(nowMs){
  var d = new Date(nowMs), end = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  return Math.max(1, Math.ceil((end - d) / 86400000));
}
// Summe der Gewichte von heute bis Monatsende
function weightLeft(nowMs){
  var n = daysLeftInMonth(nowMs), w = 0;
  for (var i = 0; i < n; i++) w += DAY_WEIGHT[berlinDay(nowMs + i * 86400000)];
  return w;
}
function dailyBudget(remaining, spentToday, nowMs){
  if (remaining == null || !isFinite(remaining)) return null;
  var spent = Math.max(0, spentToday || 0), start = remaining + spent;
  var allow = Math.floor(Math.max(0, start - SMART_RESERVE) * DAY_WEIGHT[berlinDay(nowMs)] / weightLeft(nowMs));
  return { allow: allow, spent: spent, left: Math.max(0, Math.min(allow - spent, remaining - SMART_RESERVE)) };
}
// Welche Ligen jetzt Quoten brauchen (siehe oben); zuerst Anpfiff-nah, dann Ligen, die dich interessieren, dann nach Anstosszeit.
// Schlussquote: Hast du in einer Liga eine offene Wette, deren Spiel in hoechstens 30 Min anpfeift, und sind die Quoten
// aelter als 15 Min, laedt die App diese Liga zuerst. Das zaehlt nicht gegen den Tagesanteil, nur gegen das Restkontingent (closeLeft).
var SMART_CLOSE = 30 * 60000, SMART_CLOSE_FRESH = 15 * 60000;
function closeDue(x, nowMs){
  var age = x.oddsAt ? nowMs - x.oddsAt : Infinity;
  return x.close > nowMs && x.close - nowMs <= SMART_CLOSE && age > SMART_CLOSE_FRESH;
}
function planSmart(infos, budgetLeft, nowMs, closeLeft){
  var out = [], cl = closeLeft == null ? Infinity : closeLeft;
  var closing = (infos || []).filter(function(x){ return closeDue(x, nowMs); }).sort(function(a, b){ return a.close - b.close; });
  closing.forEach(function(x){ if (x.cost <= cl){ out.push(x.key); cl -= x.cost; } });
  var need = (infos || []).filter(function(x){
    if (out.indexOf(x.key) >= 0) return false;
    if (!(x.next > nowMs) || x.next - nowMs > SMART_AHEAD) return false;
    var age = x.oddsAt ? nowMs - x.oddsAt : Infinity;
    var soon = x.next - nowMs <= SMART_SOON;
    return age > SMART_FRESH || (soon && age > SMART_FRESH_SOON);
  }).map(function(x){ return Object.assign({}, x, { prio: (x.next - nowMs <= SMART_SOON ? 0 : 2) + (x.interest ? 0 : 1) }); });
  need.sort(function(a, b){ return (a.prio - b.prio) || (a.next - b.next); });
  var left = budgetLeft == null ? Infinity : budgetLeft;
  need.forEach(function(x){ if (x.cost <= left){ out.push(x.key); left -= x.cost; } });
  return out;
}
// ---------------------------------------------------------------------------------------------------------------
// bet365 automatisch ueber OddsPapi (eigener Schluessel, eigenes Kontingent, unabhaengig von The Odds API)
// Ein Abruf "odds-by-tournaments" liefert bet365 fuer alle gewaehlten Ligen auf einmal (alle Maerkte).
// Zuordnung zu den Pinnacle-Spielen: gleiche Liga, gleiche Anstosszeit, Namen und vor allem aehnliche Quoten.
// Jede automatische Quote muss zur Pinnacle-Quote passen (Plausibilitaet), sonst wird sie verworfen.
var OP_BASE = 'https://api.oddspapi.io';
var OP_BOOK = 'bet365';
var AUTO_LABEL = 'bet365 auto';
var AUTO_MAX_AGE = 2 * 3600000;   // aeltere automatische Quoten zaehlen nicht (bet365 bewegt sich staendig)
var OP_LEAGUES = {
  soccer_germany_bundesliga: { cat: ['germany'], names: ['bundesliga', '1 bundesliga'] },
  soccer_germany_bundesliga2: { cat: ['germany'], names: ['2 bundesliga', 'bundesliga 2', '2nd bundesliga'] },
  soccer_epl: { cat: ['england'], names: ['premier league'] },
  soccer_spain_la_liga: { cat: ['spain'], names: ['laliga', 'la liga', 'primera division', 'laliga ea sports'] },
  soccer_italy_serie_a: { cat: ['italy'], names: ['serie a'] },
  soccer_france_ligue_one: { cat: ['france'], names: ['ligue 1', 'ligue 1 mcdonald s'] },
  soccer_uefa_champs_league: { cat: null, names: ['uefa champions league', 'champions league'] },
  soccer_germany_dfb_pokal: { cat: ['germany'], names: ['dfb pokal', 'dfb cup'] },
  soccer_fa_cup: { cat: ['england'], names: ['fa cup'] },
  soccer_england_efl_cup: { cat: ['england'], names: ['efl cup', 'league cup', 'carabao cup'] },
  soccer_spain_copa_del_rey: { cat: ['spain'], names: ['copa del rey'] },
  soccer_italy_coppa_italia: { cat: ['italy'], names: ['coppa italia'] },
  soccer_france_coupe_de_france: { cat: ['france'], names: ['coupe de france'] },
  soccer_uefa_europa_league: { cat: null, names: ['uefa europa league', 'europa league'] },
  soccer_uefa_europa_conference_league: { cat: null, names: ['uefa conference league', 'uefa europa conference league', 'conference league'] },
  basketball_nba: { cat: ['usa'], names: ['nba'] },
  basketball_euroleague: { cat: null, names: ['euroleague'] },
  icehockey_nhl: { cat: ['usa'], names: ['nhl'] },
  icehockey_sweden_hockey_league: { cat: ['sweden'], names: ['shl'] },
  icehockey_liiga: { cat: ['finland'], names: ['liiga'] }
};
function opNorm(s){
  var t = String(s == null ? '' : s).toLowerCase();
  try { t = t.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (e) {}
  return t.replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, ' ').trim();
}
function opUrl(base, path, params){
  var b = String(base || '').trim().replace(/\/+$/, '');
  return (b ? b + '/op' : OP_BASE) + path + '?' + qs(params);
}
// Sportarten-IDs aus /v4/sports
function opSportIds(list){
  var out = {};
  (Array.isArray(list) ? list : []).forEach(function(s){
    if (!s || typeof s.sportId !== 'number') return;
    var n = opNorm(s.slug) + ' ' + opNorm(s.sportName);
    if (!out.fb && /\b(soccer|football)\b/.test(n) && !/american|australian/.test(n)) out.fb = s.sportId;
    else if (!out.bb && /\bbasketball\b/.test(n)) out.bb = s.sportId;
    else if (!out.ih && /\b(ice hockey|icehockey|ice\-hockey)\b/.test(n.replace(/-/g, ' ')) ) out.ih = s.sportId;
  });
  return out;
}
// Ligen der App -> OddsPapi-Turnier-IDs (aus /v4/tournaments je Sportart)
function opMapTournaments(tours, sport){
  var out = {};
  LEAGUES.filter(function(l){ return l.sport === sport; }).forEach(function(l){
    var spec = OP_LEAGUES[l.key];
    if (!spec) return;
    var best = null, bestN = -1;
    (Array.isArray(tours) ? tours : []).forEach(function(t){
      if (!t || typeof t.tournamentId !== 'number') return;
      var nm = opNorm(t.tournamentName), slug = opNorm(t.tournamentSlug), cat = opNorm(t.categoryName) + ' ' + opNorm(t.categorySlug);
      if (spec.names.indexOf(nm) < 0 && spec.names.indexOf(slug) < 0) return;
      if (spec.cat && !spec.cat.some(function(c){ return (' ' + cat + ' ').indexOf(' ' + c + ' ') >= 0; })) return;
      var n = (t.upcomingFixtures || 0) + (t.futureFixtures || 0);
      if (n > bestN){ best = t; bestN = n; }
    });
    if (best) out[l.key] = best.tournamentId;
  });
  return out;
}
// Maerkte aus /v4/markets -> Index je Sportart: { marketId: { kind, line, ot, out: { outcomeId: key } } }
// kind: res3 (1X2), res2 (Sieger 2-Weg), dc, ou (Ueber/Unter), hc (Handicap; Linie = Heimteam)
function opOutcomeKey(name){
  var n = opNorm(name).replace(/\s+/g, '');
  if (n === '1' || n === 'home' || /^(competitor|team|participant)1$/.test(n)) return 'h';
  if (n === '2' || n === 'away' || /^(competitor|team|participant)2$/.test(n)) return 'a';
  if (n === 'x' || n === 'draw') return 'd';
  if (n === 'over') return 'o';
  if (n === 'under') return 'u';
  if (n === '1x' || n === 'homeordraw') return 'hx';
  if (n === 'x2' || n === 'draworaway') return 'xa';
  if (n === '12' || n === 'homeoraway') return 'ha';
  return null;
}
// OddsPapi-Perioden (echte Daten): "result" = ganzes Spiel, "p1"/"p1+p2" = Viertel/Haelfte, "ot" = nur Verlaengerung.
// "inkl. Verlaengerung" steht im Marktnamen, z. B. "Winner (incl. overtime)".
function opPeriodOk(p, name){
  var n = opNorm(p), nm = opNorm(name), both = n + ' ' + nm;
  var incl = /\bincl|\bincluding\b/.test(both) && /overtime|\bot\b|extra/.test(both);
  if (/^(ot|overtime|extra time|et|penalties|so|shootout)$/.test(n)) return { ok: false };
  if (!n || /^(result|fulltime|full time|ft|match|regular time|regulartime|regulation|game|full match|whole match)$/.test(n)) return { ok: true, ot: incl };
  if (incl && !/half|quarter|period|\bp\d|1st|2nd|3rd|4th/.test(n)) return { ok: true, ot: true };
  return { ok: false };
}
function opMarketIndex(markets, sportIds){
  var out = { fb: {}, bb: {}, ih: {} }, bySport = {};
  Object.keys(sportIds || {}).forEach(function(k){ bySport[sportIds[k]] = k; });
  (Array.isArray(markets) ? markets : []).forEach(function(mk){
    if (!mk || mk.playerProp === true) return;
    var sp = bySport[mk.sportId];
    if (!sp || !Array.isArray(mk.outcomes)) return;
    var per = opPeriodOk(mk.period, mk.marketName);
    if (!per.ok) return;
    var map = {}, keys = [];
    mk.outcomes.forEach(function(o){ var k = o ? opOutcomeKey(o.outcomeName) : null; if (k && keys.indexOf(k) < 0){ map[String(o.outcomeId)] = k; keys.push(k); } });
    if (keys.length !== mk.outcomes.length) return;
    var set = keys.slice().sort().join(','), type = opNorm(mk.marketType) + ' ' + opNorm(mk.marketName);
    var hcap = typeof mk.handicap === 'number' && isFinite(mk.handicap) ? mk.handicap : 0;
    var kind = null, line = null;
    if (/draw no bet|\bdnb\b|corner|card|booking|team total|odd even|exact|margin|race|both teams/.test(type)) return;
    if (set === 'a,d,h' && hcap === 0 && !/handicap|spread/.test(type)) kind = 'res3';
    else if (set === 'ha,hx,xa') kind = 'dc';
    else if (set === 'o,u'){ kind = 'ou'; line = hcap; }
    else if (set === 'a,h'){
      if (/handicap|spread|asian|\bline\b|puck|run line/.test(type) && !/moneyline|money line/.test(type)){ kind = 'hc'; line = hcap; }
      else if (hcap === 0) kind = 'res2';
    }
    if (!kind) return;
    out[sp][String(mk.marketId)] = { kind: kind, line: line, ot: !!per.ot, out: map };
  });
  return out;
}
function opPrice(o){
  if (!o || typeof o !== 'object') return null;
  var pl = o.players && typeof o.players === 'object' ? (o.players['0'] || o.players[Object.keys(o.players)[0]]) : o;
  if (!pl || pl.active === false) return null;
  var p = typeof pl.price === 'number' ? pl.price : parseFloat(pl.price);
  return isFinite(p) && p > 1 && p < 1000 ? Math.round(p * 1000) / 1000 : null;
}
// Antwort von odds-by-tournaments -> bet365-Quoten je Spiel
function opParse(list, idx, tid2lkey, book){
  var out = [];
  (Array.isArray(list) ? list : []).forEach(function(f){
    if (!f || f.fixtureId == null) return;
    var lkey = tid2lkey[f.tournamentId], lg = lkey ? leagueByKey(lkey) : null;
    if (!lg) return;
    var ko = Date.parse(f.startTime);
    if (!isFinite(ko)) return;
    var bo = f.bookmakerOdds && f.bookmakerOdds[book || OP_BOOK];
    if (!bo || bo.bookmakerIsActive === false || !bo.markets || typeof bo.markets !== 'object') return;
    var defs = idx[lg.sport] || {}, res3 = null, res2 = {}, dc = null, ou = {}, hc = {}, at = 0;
    Object.keys(bo.markets).forEach(function(mid){
      var def = defs[mid], mk = bo.markets[mid];
      if (!def || !mk || !mk.outcomes || typeof mk.outcomes !== 'object') return;
      var v = {}, n = 0;
      Object.keys(mk.outcomes).forEach(function(oid){
        var k = def.out[oid], pr = k ? opPrice(mk.outcomes[oid]) : null;
        if (!pr) return;
        v[k] = pr; n++;
        var pl = mk.outcomes[oid].players && mk.outcomes[oid].players['0'];
        var ch = pl && Date.parse(pl.changedAt); if (isFinite(ch) && ch > at) at = ch;
      });
      if (n !== Object.keys(def.out).length) return;
      var ot = def.ot ? 'ot' : 'ft';
      if (def.kind === 'res3') res3 = v;
      else if (def.kind === 'res2') res2[ot] = v;
      else if (def.kind === 'dc') dc = v;
      else if (def.kind === 'ou') (ou[ot] = ou[ot] || {})[String(def.line)] = v;
      else if (def.kind === 'hc') (hc[ot] = hc[ot] || {})[String(def.line)] = v;
    });
    var two = lg.sport !== 'fb';
    // Basketball/Eishockey: Maerkte inkl. Verlaengerung bevorzugen (wie Pinnacle)
    var pick = function(o){ return two ? (o.ot || o.ft || null) : (o.ft || null); };
    var res = two ? pick(res2) : res3;
    if (!res && !pick(ou) && !pick(hc)) return;
    out.push({ fid: String(f.fixtureId), lkey: lkey, sport: lg.sport, ko: ko, home: String(f.participant1Name || ''), away: String(f.participant2Name || ''),
      res: res, dc: two ? null : dc, ou: pick(ou) || {}, hc: pick(hc) || {}, at: at });
  });
  return out;
}
var OP_STOP = ['fc', 'sc', 'sv', 'cf', 'afc', 'ac', 'as', 'ss', 'us', 'rc', 'fk', 'bk', 'vfb', 'vfl', 'tsg', 'club', 'de', 'la', 'the', 'calcio', 'cd', 'ud', 'sd', 'rcd', 'ogc', 'osc', 'stade', '1', '04', '05', '1899', '1846', '1860', '1909', '1910'];
var OP_ALIAS = { munchen: 'munich', koln: 'cologne', monchengladbach: 'gladbach', nurnberg: 'nuremberg', hertha: 'hertha', inter: 'internazionale', internazionale: 'internazionale', man: 'manchester', utd: 'united', wolverhampton: 'wolves', spurs: 'tottenham', psg: 'paris' };
function opTokens(s){
  return opNorm(s).split(' ').filter(function(t){ return t && OP_STOP.indexOf(t) < 0; }).map(function(t){ return OP_ALIAS[t] || t; });
}
function opNameScore(a, b){
  var x = opTokens(a), y = opTokens(b);
  if (!x.length || !y.length) return 0;
  var hit = 0;
  x.forEach(function(t){ if (y.some(function(u){ return u === t || (t.length >= 4 && u.length >= 4 && (u.indexOf(t) === 0 || t.indexOf(u) === 0)); })) hit++; });
  return hit / Math.max(x.length, y.length);
}
// Abstand der 1X2-/Sieger-Chancen zwischen Pinnacle und bet365 (gleiches Spiel: meist unter 0,04)
function opOddsDist(ref, res){
  if (!ref || !res || !(ref.h > 1 && ref.a > 1 && res.h > 1 && res.a > 1)) return null;
  return Math.abs(1 / ref.h - 1 / res.h) + Math.abs(1 / ref.a - 1 / res.a);
}
// Zuordnung: raws = Spiele der App (Rohformat, mit Pinnacle), parsed = opParse-Ergebnis. Liefert { spielId: bet365-Quoten }
function opMatch(raws, parsed){
  var out = {}, used = {};
  (Array.isArray(raws) ? raws : []).forEach(function(m){
    if (!m || !m.lkey || m.fixture) return;
    var ko = typeof m.kickoff === 'number' ? m.kickoff : Date.parse(m.kickoff);
    if (!isFinite(ko)) return;
    var cands = parsed.filter(function(c){ return c.lkey === m.lkey && !used[c.fid] && Math.abs(c.ko - ko) <= 15 * 60000; }).map(function(c){
      var ns = (opNameScore(m.home, c.home) + opNameScore(m.away, c.away)) / 2, d = opOddsDist(m.ref, c.res);
      return { c: c, ns: ns, d: d, s: ns - (d == null ? 0.3 : 4 * d) };
    }).sort(function(a, b){ return b.s - a.s; });
    if (!cands.length) return;
    var top = cands[0], second = cands[1];
    var oddsOk = top.d != null && top.d <= 0.08;
    var namesOk = top.ns >= 0.5;
    // ohne passende Quoten nur bei sehr klaren Namen; mit Quoten muss das zweitbeste Spiel deutlich schlechter sein
    if (top.d != null && top.d > 0.15) return;
    if (!(oddsOk || (namesOk && top.d == null))) return;
    if (second && top.s - second.s < 0.25 && !(namesOk && second.ns < 0.3)) return;
    used[top.c.fid] = true;
    out[m.id] = { fid: top.c.fid, res: top.c.res, dc: top.c.dc, ou: top.c.ou, hc: top.c.hc, at: top.c.at };
  });
  return out;
}
function opSane(b, ref){ return b > 1 && ref > 1 && Math.abs(1 / b - 1 / ref) <= 0.08 && b / ref <= 1.35 && ref / b <= 1.35; }
function opMargin(arr, lo, hi){ var s = arr.reduce(function(a, x){ return a + 1 / x; }, 0); return s >= lo && s <= hi; }
// Automatische bet365-Quoten in ein Spiel (Rohformat) einsetzen; nur plausible, nur zur Pinnacle-Linie, nur frische
function withAuto(m, a, now, at){
  var t = a && (at || a.fetched || a.at);
  if (!a || !m || !(t > 0) || now - t > AUTO_MAX_AGE) return m;
  var out = Object.assign({}, m), bsrc = Object.assign({}, m.bsrc || {}), any = false;
  var ref = m.ref || {};
  if (a.res && ref.h > 1 && ref.a > 1){
    var keys = ref.d > 1 ? ['h', 'd', 'a'] : ['h', 'a'];
    if (keys.every(function(k){ return a.res[k] > 1; }) && opMargin(keys.map(function(k){ return a.res[k]; }), 1.0, keys.length === 3 ? 1.2 : 1.15)){
      var bk = Object.assign({}, m.book || {});
      keys.forEach(function(k){ if (opSane(a.res[k], ref[k])){ bk[k] = a.res[k]; bsrc['res.' + k] = AUTO_LABEL; any = true; } });
      out.book = bk;
      if (m.sport === 'fb' && a.dc && ref.d > 1){
        var fp = fairProbs([ref.h, ref.d, ref.a], 'power'), pdc = { hx: fp[0] + fp[1], xa: fp[1] + fp[2], ha: fp[0] + fp[2] }, dc = Object.assign({}, m.dc || {});
        DC_KEYS.forEach(function(k){ var b = a.dc[k]; if (b > 1 && Math.abs(1 / b - pdc[k]) <= 0.08 && 1 / b >= pdc[k] - 0.06){ dc[k] = b; bsrc['dc.' + k] = AUTO_LABEL; any = true; } });
        out.dc = dc;
      }
    }
  }
  if (m.ou && m.ou.ref && a.ou){
    var o = a.ou[String(m.ou.line)];
    if (o && o.o > 1 && o.u > 1 && opMargin([o.o, o.u], 1.0, 1.15) && opSane(o.o, m.ou.ref.o) && opSane(o.u, m.ou.ref.u)){
      out.ou = Object.assign({}, m.ou, { book: { o: o.o, u: o.u } }); bsrc['ou.o'] = bsrc['ou.u'] = AUTO_LABEL; any = true;
    }
  }
  if (m.hc && m.hc.ref && a.hc){
    var hh = a.hc[String(m.hc.line)];
    if (hh && hh.h > 1 && hh.a > 1 && opMargin([hh.h, hh.a], 1.0, 1.15) && opSane(hh.h, m.hc.ref.h) && opSane(hh.a, m.hc.ref.a)){
      out.hc = Object.assign({}, m.hc, { book: { h: hh.h, a: hh.a } }); bsrc['hc.h'] = bsrc['hc.a'] = AUTO_LABEL; any = true;
    }
  }
  if (!any) return m;
  out.bsrc = bsrc; out.autoAt = t;
  return out;
}
// Tagesanteil am OddsPapi-Kontingent (nach Wochentag gewichtet); reservePerDay bleibt fuer den Push-Dienst
function opBudget(remaining, spentToday, nowMs, reservePerDay){
  if (remaining == null || !isFinite(remaining)) return null;
  var spent = Math.max(0, spentToday || 0), start = remaining + spent;
  var res = Math.max(0, reservePerDay || 0) * daysLeftInMonth(nowMs);
  var allow = Math.floor(Math.max(0, start - 3 - res) * DAY_WEIGHT[berlinDay(nowMs)] / weightLeft(nowMs));
  return { allow: allow, spent: spent, left: Math.max(0, Math.min(allow - spent, remaining - 3)) };
}
  return { normalizeFeed, applyOverride, selectionsFor, fairOddsFor, convertEvents, leagueByKey, marketsFor, oddsUrl, fmtLine, fmtHc, RULE, SMART_RESERVE,
    opParse, opMatch, withAuto, opUrl, OP_BOOK, OP_BASE, withBetano, findSurebets,
    setAh: function (v) { AH_FB = v !== false; } };
})();

// ---------------------------------------------------------------------------------------------------------------
// Web Push (RFC 8291 Verschluesselung, RFC 8292 VAPID) mit WebCrypto
const enc = new TextEncoder();
function b64u(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - s.length % 4) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...parts) {
  const n = parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}
async function vapidKeys(env) {
  let k = await env.VS.get('vapid', 'json');
  if (k && k.pub && k.jwk) return k;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  k = { pub: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)), jwk: await crypto.subtle.exportKey('jwk', pair.privateKey) };
  await env.VS.put('vapid', JSON.stringify(k));
  return k;
}
async function vapidHeader(endpoint, keys, subject, nowMs) {
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', keys.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + keys.pub;
}
// fixed (nur fuer Tests): { salt, local } um das Beispiel aus RFC 8291 Anhang A nachzurechnen
async function encryptPayload(sub, text, fixed) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const local = fixed ? fixed.local : await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(auth, secret, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = fixed ? fixed.salt : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(text), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aes, plain));
  const rs = new Uint8Array([0, 0, 16, 0]); // Datensatzgroesse 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
function validSub(s) {
  try {
    return !!(s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000 && s.keys &&
      unb64u(s.keys.p256dh).length === 65 && unb64u(s.keys.auth).length === 16);
  } catch (e) { return false; }
}
async function sendPush(env, sub, msg, nowMs, ttl) {
  const keys = await vapidKeys(env);
  const body = await encryptPayload(sub, JSON.stringify(msg));
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(sub.endpoint, keys, originOf(env), nowMs),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: String(ttl || 3600), Urgency: 'high'
    },
    body
  });
  let text = '';
  try { text = (await r.text()).slice(0, 300); } catch (e) { /* leer */ }
  return { status: r.status, body: text };
}

// ---------------------------------------------------------------------------------------------------------------
// Push-Logik
const MIN = 60000;
const APP_AUTO_LABEL = 'bet365 auto';
// Erinnerung X Min vor Anpfiff: Dann sind Aufstellungen (Fussball ~60 Min, NBA 30 Min) bzw. Startgoalies (NHL) bekannt.
// Pinnacle preist sie in Minuten ein, bet365 und Betano oft spaeter: das beste Fenster fuer Value.
const DEFAULT_LEAD = { fb: 55, bb: 25, ih: 45 };
const WHY = {
  fb: 'Aufstellungen sind raus. Pinnacle hat sie eingepreist, bet365 und Betano ziehen oft erst später nach.',
  bb: 'Startformationen stehen. Späte Ausfälle bewegen die Linie, bet365 und Betano reagieren oft verzögert.',
  ih: 'Startgoalies sind bestätigt. Der Goalie bewegt die Quote am stärksten, bet365 und Betano reagieren oft verzögert.'
};
const DATA_FRESH = 30 * MIN; // juenger: kein neuer Abruf fuer die Erinnerung noetig
const CLOSE_WINDOW = 12 * MIN; // Schlussquote: Abruf in den letzten 12 Min vor Anpfiff
const KEEP_SNAPS = 24 * 3600000;
const WATCH_EXTRA = 30;          // Beobachtung beginnt 30 Min vor dem Vorlauf
const WATCH_EVERY = 20 * MIN;    // je Liga hoechstens alle 20 Min ein Blick
const MOVE_P = 0.03;             // Bewegung: faire Chance aendert sich um mindestens 3 Prozentpunkte

function berlinDay(ms) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(ms)); } catch (e) { return new Date(ms).toISOString().slice(0, 10); }
}
function berlinHm(ms) {
  try { return new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }).format(new Date(ms)); } catch (e) { return ''; }
}
const f2 = (n) => n.toFixed(2).replace('.', ',');
const pctS = (x) => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(1).replace('.', ',') + ' %';
const num = (x, lo, hi, d) => (typeof x === 'number' && isFinite(x) && x >= lo && x <= hi ? x : d);

function normCfg(c) {
  c = c && typeof c === 'object' ? c : {};
  const lead = {}, prov = {};
  for (const sp of ['fb', 'bb', 'ih']) {
    lead[sp] = num(c.lead && c.lead[sp], 0, 240, DEFAULT_LEAD[sp]);
    const p = c.prov && c.prov[sp];
    prov[sp] = { book: p && typeof p.book === 'string' ? p.book.slice(0, 20) : 'bet365', tf: num(p && p.tf, 0.5, 1, 1) };
  }
  return { lead, prov, mode: c.mode === 'smart' ? 'smart' : 'always', value: c.value !== false, calls: num(c.calls, 0, 50, 6), minEdge: num(c.minEdge, 0, 0.5, 0.02),
    devig: c.devig === 'prop' ? 'prop' : 'power', btTf: num(c.btTf, 0.5, 1, 0.947), ah: c.ah !== false, windowH: num(c.windowH, 6, 72, 24) };
}
function quotaOf(r) {
  const n = (k) => { const v = parseFloat(r.headers.get(k)); return isFinite(v) ? v : null; };
  return { remaining: n('x-requests-remaining'), used: n('x-requests-used'), last: n('x-requests-last') };
}
function newestQuota(a, b) {
  if (!a || a.remaining == null) return b && b.remaining != null ? b : null;
  if (!b || b.remaining == null) return a;
  return (b.at || 0) > (a.at || 0) ? b : a;
}
// Spiele (Rohformat der App) zu Spielen mit deinen Quoten und deinem Anbieter
function prepMatches(raw, user, cfg, auto, nowMs) {
  const f = APP.normalizeFeed({ matches: raw });
  return (f ? f.matches : []).map((m) => {
    const p = cfg.prov[m.sport] || cfg.prov.fb;
    const a = auto && auto[m.id];
    const base = a && p.book === APP.OP_BOOK ? APP.withAuto(m, a, nowMs, a.fetched) : m;
    return Object.assign(APP.applyOverride(base, user.ov && user.ov[m.id]), { bookName: p.book, taxF: p.tf });
  });
}
function valueLegs(m, cfg) {
  return APP.selectionsFor(m, cfg.devig).filter((s) => s.ev >= cfg.minEdge && s.book >= APP.RULE.minLeg && !s.split);
}
function fairText(m, cfg) {
  const f = APP.fairOddsFor(m, cfg.devig);
  if (!(f.res.h && f.res.a)) return '';
  const parts = [m.home.split(' ')[0] + ' ' + f2(f.res.h)];
  if (f.res.d) parts.push('X ' + f2(f.res.d));
  parts.push(m.away.split(' ')[0] + ' ' + f2(f.res.a));
  return 'Fair: ' + parts.join(' · ');
}
function shortGame(m) { return m.home + ' – ' + m.away; }

async function runCron(env, nowMs) {
  if (!env.VS) return { skipped: 'kv' };
  const user = await env.VS.get('user', 'json');
  if (!user || !validSub(user.sub)) return { skipped: 'nosub' };
  const st = (await env.VS.get('state', 'json')) || {};
  st.sent = st.sent || {}; st.closeDone = st.closeDone || {}; st.log = Array.isArray(st.log) ? st.log : [];
  // Schnappschuesse nur laden, wenn dieser Durchlauf sie braucht (spart Rechenzeit, Cloudflare-Limit 10 ms)
  let snaps = null;
  const loadSnaps = async () => { if (!snaps) snaps = (await env.VS.get('snaps', 'json')) || []; return snaps; };
  let dirtyState = false, dirtySnaps = false, dirtyUser = false;
  const cfg = normCfg(user.cfg);
  APP.setAh(cfg.ah);
  const day = berlinDay(nowMs);
  if (!st.spent || st.spent.day !== day) { st.spent = { day, n: 0 }; dirtyState = true; }
  const apiKey = env.ODDS_API_KEY || (typeof user.apiKey === 'string' ? user.apiKey : '');
  let fatal = false;
  const report = { fetched: [], pushed: 0 };
  const quota = () => newestQuota(st.quota, user.quota);
  const canSpend = (cost, kind) => {
    if (!apiKey || fatal) return false;
    const q = quota();
    if (q && q.remaining != null && q.remaining - cost < (kind === 'close' ? 5 : APP.SMART_RESERVE)) return false;
    if (kind !== 'close' && st.spent.n + cost > cfg.calls) return false;
    return true;
  };
  const logAdd = (txt) => { st.log.push({ at: nowMs, t: txt.slice(0, 160) }); st.log = st.log.slice(-15); dirtyState = true; };
  const fetchLeague = async (lkey, markets, fromMs, toMs, full, kind) => {
    const lg = APP.leagueByKey(lkey);
    if (!lg) return null;
    const u = new URL(APP.oddsUrl('', apiKey, lg, fromMs, toMs));
    u.searchParams.set('markets', markets.join(','));
    const cost = markets.length;
    if (!canSpend(cost, kind)) return null;
    let r;
    try { r = await fetch(u.toString(), { headers: { Accept: 'application/json' } }); } catch (e) { logAdd('Abruf fehlgeschlagen: ' + lg.name); return null; }
    const q = quotaOf(r);
    if (q.remaining != null) st.quota = { remaining: q.remaining, used: q.used, at: nowMs };
    if (!r.ok) {
      if (r.status === 401 || r.status === 429) fatal = true;
      logAdd('The Odds API Fehler ' + r.status + ' (' + lg.name + ')');
      return null;
    }
    st.spent.n += q.last != null ? q.last : cost; dirtyState = true;
    let ev;
    try { ev = await r.json(); } catch (e) { return null; }
    if (!Array.isArray(ev)) return null;
    const snap = { id: lkey + ':' + nowMs, lkey, at: nowMs, mk: markets, full, ev };
    (await loadSnaps()).push(snap); dirtySnaps = true;
    report.fetched.push(lkey + (full ? '' : ' (Schluss)'));
    return snap;
  };

  const games = Array.isArray(user.games) ? user.games : [];
  const koOf = (g) => Date.parse(g.kickoff);

  // 1) Schlussquote fuer offene Tipps: Abruf in den letzten 12 Min vor Anpfiff, nur die noetigen Maerkte
  const legs = (Array.isArray(user.legs) ? user.legs : []).filter((l) => l && typeof l.mid === 'string' && l.ko - nowMs > 0 && l.ko - nowMs <= CLOSE_WINDOW && !st.closeDone[l.mid]);
  const byLeague = {};
  legs.forEach((l) => { (byLeague[l.lkey] = byLeague[l.lkey] || []).push(l); });
  for (const lkey of Object.keys(byLeague)) {
    const ls = byLeague[lkey], need = {};
    ls.forEach((l) => { need[l.market === 'ou' ? 'totals' : (l.market === 'hc' ? 'spreads' : 'h2h')] = 1; });
    const lg = APP.leagueByKey(lkey);
    if (!lg) continue;
    const markets = APP.marketsFor(lg.sport).filter((k) => need[k]);
    const maxKo = Math.max.apply(null, ls.map((l) => l.ko));
    const snap = await fetchLeague(lkey, markets, nowMs, maxKo + MIN, false, 'close');
    if (snap) ls.forEach((l) => { st.closeDone[l.mid] = nowMs; });
  }

  // 2) Vor Anpfiff beobachten: Fenster von (Vorlauf + 30 Min) bis 8 Min vor Anpfiff, je Liga hoechstens alle 20 Min ein Blick.
  //    Gemeldet wird, wenn sich ein Blick lohnt: Value (bet365 automatisch oder deine Quoten) oder Pinnacle hat sich deutlich bewegt
  //    (dann haengen bet365/Betano oft hinterher). Modus "always": zusaetzlich die Erinnerung zum Vorlauf, auch ohne Signal.
  st.base = st.base || {}; st.valSent = st.valSent || {}; st.chk = st.chk || {};
  const inWin = (g) => { const lead = cfg.lead[g.sport] || 0, ms = koOf(g) - nowMs; return lead > 0 && isFinite(ms) && ms > 8 * MIN && ms <= (lead + WATCH_EXTRA) * MIN; };
  const mainDue = (g) => { const ms = koOf(g) - nowMs; return ms <= (cfg.lead[g.sport] || 0) * MIN && ms > 3 * MIN && !st.sent[g.id]; };
  const watch = games.filter(inWin);
  const leaguesAll = [...new Set(watch.map((g) => g.lkey))];
  const checkLeagues = leaguesAll.filter((k) => watch.some((g) => g.lkey === k && mainDue(g)) || nowMs - (st.chk[k] || 0) >= WATCH_EVERY);
  if (checkLeagues.length) {
    await loadSnaps();
    const hasOv = (k) => watch.some((g) => g.lkey === k && user.ov && user.ov[g.id]);
    checkLeagues.sort((a, b) => (watch.some((g) => g.lkey === b && mainDue(g)) - watch.some((g) => g.lkey === a && mainDue(g))) || (hasOv(b) - hasOv(a)) ||
      (watch.filter((g) => g.lkey === b).length - watch.filter((g) => g.lkey === a).length));
    // Pinnacle: zum Vorlauf alle Maerkte, dazwischen nur 1X2 (1 Abruf) als Bewegungs-Waechter
    for (const lkey of checkLeagues) {
      const lg = APP.leagueByKey(lkey);
      if (!lg) continue;
      st.chk[lkey] = nowMs; dirtyState = true;
      const appAt = Math.max(0, ...games.filter((g) => g.lkey === lkey && typeof g.oddsAt === 'number').map((g) => g.oddsAt));
      const snapAt = Math.max(0, ...snaps.filter((s) => s.lkey === lkey && s.ev).map((s) => s.at));
      if (nowMs - Math.max(appAt, snapAt) < 15 * MIN) continue;
      const full = watch.some((g) => g.lkey === lkey && mainDue(g));
      await fetchLeague(lkey, full ? APP.marketsFor(lg.sport) : ['h2h'], nowMs, nowMs + cfg.windowH * 3600000, full, 'remind');
    }
    // neueste Pinnacle-Daten je Spiel: 1X2 aus dem juengsten Abruf, Ue/U und Handicap aus dem juengsten vollen Abruf
    const rawById = {};
    games.forEach((g) => { rawById[g.id] = g; });
    const wl = new Set(leaguesAll);
    snaps.filter((s) => s.ev && wl.has(s.lkey)).sort((a, b) => a.at - b.at).forEach((s) => {
      const lg = APP.leagueByKey(s.lkey);
      if (!lg) return;
      APP.convertEvents(s.ev, lg, s.at).forEach((m) => {
        const old = rawById[m.id];
        if (old && old.oddsAt >= m.oddsAt) return;
        rawById[m.id] = s.full || !old ? m : Object.assign({}, old, { ref: m.ref.h > 1 ? m.ref : old.ref, oddsAt: m.oddsAt, refAt: m.refAt || old.refAt });
      });
    });
    // bet365 automatisch (OddsPapi): bei der Erinnerung oder wenn sich Pinnacle bewegt hat
    const moves = [];
    watch.forEach((g) => {
      const m = rawById[g.id];
      if (!m || !m.ref || !(m.ref.h > 1 && m.ref.a > 1)) return;
      const f = APP.fairOddsFor(APP.normalizeFeed({ matches: [m] }).matches[0] || {}, cfg.devig);
      const keys = m.ref.d > 1 ? ['h', 'd', 'a'] : ['h', 'a'];
      const now = {}; keys.forEach((k) => { now[k] = f.res[k] > 1 ? 1 / f.res[k] : null; });
      const b0 = st.base[g.id];
      if (!b0) { st.base[g.id] = { p: now, o: m.ref, at: m.oddsAt || nowMs }; dirtyState = true; return; }
      if (!((m.oddsAt || 0) > (b0.at || 0))) return;
      let best = null;
      keys.forEach((k) => { if (now[k] != null && b0.p[k] != null) { const d = now[k] - b0.p[k]; if (Math.abs(d) >= MOVE_P && (!best || Math.abs(d) > Math.abs(best.d))) best = { k, d }; } });
      if (best) { moves.push({ g, m, k: best.k, d: best.d, from: b0.o[best.k], to: m.ref[best.k] }); st.base[g.id] = { p: now, o: m.ref, at: m.oddsAt }; dirtyState = true; }
    });
    const auto = Object.assign({}, user.auto || {});
    const op = user.op;
    const wantOp = watch.filter((g) => mainDue(g) || moves.some((x) => x.g.id === g.id));
    if (op && op.key && op.tours && op.idx && wantOp.length) {
      const opDay = berlinDay(nowMs);
      if (!st.opSpent || st.opSpent.day !== opDay) st.opSpent = { day: opDay, n: 0 };
      const wantL = new Set(wantOp.map((g) => g.lkey));
      const tids = [...wantL].filter((k) => { const lg = APP.leagueByKey(k); return lg && op.tours[k] && (cfg.prov[lg.sport] || {}).book === APP.OP_BOOK; }).map((k) => op.tours[k]);
      const haveFresh = wantOp.every((g) => auto[g.id] && nowMs - (auto[g.id].fetched || 0) < 15 * MIN);
      const opLeft = op.remaining == null ? Infinity : op.remaining - (st.opTotal || 0) + (op.seen || 0);
      if (tids.length && !haveFresh && st.opSpent.n < (op.calls == null ? 3 : op.calls) && opLeft > 3) {
        try {
          const all = [...new Set(tids)], size = op.maxT > 0 ? op.maxT : 3, list = [];
          let okAny = false, lastStatus = 0;
          for (let i = 0; i < all.length && st.opSpent.n < (op.calls == null ? 3 : op.calls); i += size) {
            const u = APP.opUrl('', '/v4/odds-by-tournaments', { bookmaker: op.book || APP.OP_BOOK, tournamentIds: all.slice(i, i + size).join(','), oddsFormat: 'decimal', apiKey: op.key });
            if (i) await new Promise((res) => setTimeout(res, 1100));
            const r = await fetch(u, { headers: { Accept: 'application/json' } });
            st.opSpent.n++; st.opTotal = (st.opTotal || 0) + 1; dirtyState = true; lastStatus = r.status;
            if (r.ok) { okAny = true; const part = await r.json(); if (Array.isArray(part)) list.push(...part); }
          }
          if (okAny) {
            const tid2l = {};
            Object.keys(op.tours).forEach((k) => { tid2l[op.tours[k]] = k; });
            const parsed = APP.opParse(list, op.idx, tid2l, op.book || APP.OP_BOOK);
            const hit = APP.opMatch(Object.values(rawById).filter((g) => wantL.has(g.lkey)), parsed);
            Object.keys(hit).forEach((id) => { hit[id].fetched = nowMs; auto[id] = hit[id]; });
            if (Object.keys(hit).length) { snaps.push({ id: 'auto:' + nowMs, kind: 'auto', at: nowMs, auto: hit }); dirtySnaps = true; }
            report.fetched.push('bet365 (' + Object.keys(hit).length + ')');
          } else logAdd('OddsPapi Fehler ' + lastStatus);
        } catch (e) { logAdd('OddsPapi nicht erreichbar'); }
      }
    }
    // Value: nur neue (oder deutlich gestiegene) Tipps melden
    const ms = prepMatches(watch.map((g) => rawById[g.id] || g), user, cfg, auto, nowMs);
    const vals = [];
    if (cfg.value) ms.forEach((m) => valueLegs(m, cfg).forEach((s) => {
      const key = m.id + '|' + s.market + '|' + s.key + '|' + (s.line == null ? '' : s.line);
      const prev = st.valSent[key];
      if (!prev || s.ev >= prev.ev + 0.02 || nowMs - prev.at > 90 * MIN) vals.push({ m, s, key });
    }));
    vals.sort((a, b) => b.s.ev - a.s.ev);
    // Surebets: dein Anbieter gegen deine eingetragenen Betano-Quoten
    st.sbSent = st.sbSent || {};
    const sbs = [];
    ms.forEach((m) => {
      const bt = user.ov && user.ov[m.id] && user.ov[m.id].bt;
      if (!bt || m.bookName === 'Betano') return;
      const b = APP.withBetano(m, bt);
      APP.findSurebets(m, [{ name: m.bookName, tf: m.taxF, m }, { name: 'Betano', tf: cfg.btTf, m: b }]).forEach((sb) => {
        const key = m.id + '|' + sb.legs.map((l) => l.book + l.market + l.key).join(',');
        const prev = st.sbSent[key];
        if (!prev || sb.profit >= prev.p + 0.01 || nowMs - prev.at > 90 * MIN) sbs.push({ sb, key });
      });
    });
    sbs.sort((a, b) => b.sb.profit - a.sb.profit);
    const main = watch.filter(mainDue);
    let msg = null;
    if (sbs.length) {
      const sb = sbs[0].sb;
      msg = { title: '🔒 Surebet +' + (sb.profit * 100).toFixed(1).replace('.', ',') + ' %: ' + sb.game,
        body: sb.legs.map((l) => l.book + ': ' + l.label + ' @ ' + f2(l.odds)).join('\n') + '\nSicherer Gewinn, egal wie das Spiel ausgeht. Öffne die App für die Einsätze und prüf beide Quoten vor dem Setzen.',
        tag: 'sure', url: './' };
      sbs.forEach((x) => { st.sbSent[x.key] = { p: x.sb.profit, at: nowMs }; });
    } else if (vals.length) {
      const top = vals[0], prov = top.m.bookName;
      const lines = vals.slice(0, 3).map((v) => v.s.label + ' @ ' + f2(v.s.book) + ' (' + pctS(v.s.ev) + ')');
      const at = top.m.refAt || top.m.oddsAt;
      const viaAuto = top.s.src === APP_AUTO_LABEL;
      const mins = Math.round((top.m.kickoff - nowMs) / MIN);
      msg = { title: '💰 Value bei ' + prov + ': ' + vals.length + (vals.length === 1 ? ' Tipp' : ' Tipps'),
        body: lines.join('\n') + '\n' + (viaAuto ? prov + '-Quoten automatisch von ' + berlinHm(top.m.autoAt) : 'Mit deinen eingetragenen Quoten') + ', Pinnacle ' + (at ? 'von ' + berlinHm(at) : '') + '. Prüf, ob ' + prov + ' sie noch bietet. Anpfiff in ' + mins + ' Min.',
        tag: 'value', url: './' };
      vals.forEach((v) => { st.valSent[v.key] = { ev: v.s.ev, at: nowMs }; });
    } else if (moves.length) {
      moves.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
      const mv = moves[0], g = mv.g, mins = Math.round((koOf(g) - nowMs) / MIN);
      const who = mv.k === 'h' ? g.home : (mv.k === 'a' ? g.away : 'Remis');
      const more = moves.length > 1 ? ' (+' + (moves.length - 1) + ' weitere)' : '';
      msg = { title: '📈 Pinnacle bewegt sich: ' + shortGame(g),
        body: who + ' ' + f2(mv.from) + ' → ' + f2(mv.to) + more + '. Meist steckt eine News dahinter (Aufstellung, Ausfall). bet365 und Betano ziehen oft erst später nach: Jetzt lohnt sich ein Blick. Anpfiff in ' + mins + ' Min.',
        tag: 'move', url: './' };
    } else if (main.length && cfg.mode === 'always') {
      const mins = Math.round((Math.min(...main.map(koOf)) - nowMs) / MIN);
      const mm = prepMatches(main.map((g) => rawById[g.id] || g), user, cfg, auto, nowMs);
      const sports = [...new Set(main.map((g) => g.sport))];
      const names = mm.slice(0, 3).map(shortGame).join(', ') + (mm.length > 3 ? ' (+' + (mm.length - 3) + ')' : '');
      const one = mm.length === 1 ? fairText(mm[0], cfg) : '';
      msg = { title: '⏱ Anpfiff in ' + mins + ' Min', body: names + '\n' + (sports.length === 1 ? WHY[sports[0]] : 'Aufstellungen sind raus, bet365 und Betano ziehen oft erst später nach.') + ' Jetzt Quoten prüfen.' + (one ? '\n' + one : ''), tag: 'kickoff', url: './' };
    }
    main.forEach((g) => { st.sent[g.id] = nowMs; });
    if (main.length) dirtyState = true;
    if (msg) {
      const r = await sendPush(env, user.sub, msg, nowMs, 3600);
      if (r.status === 404 || r.status === 410) { user.sub = null; dirtyUser = true; logAdd('Abo abgelaufen: Push in der App neu einschalten'); }
      else if (r.status >= 200 && r.status < 300) { report.pushed++; logAdd(msg.title); }
      else logAdd('Push abgelehnt (' + r.status + '): ' + r.body);
    } else if (main.length) logAdd('Geprüft, nichts Lohnendes: ' + main.slice(0, 2).map(shortGame).join(', '));
  }

  // 3) Aufraeumen
  const old = nowMs - 2 * 86400000;
  for (const k of Object.keys(st.sent)) if (st.sent[k] < old) { delete st.sent[k]; dirtyState = true; }
  for (const k of Object.keys(st.closeDone)) if (st.closeDone[k] < old) { delete st.closeDone[k]; dirtyState = true; }
  for (const k of Object.keys(st.base || {})) if (!(st.base[k].at > old)) { delete st.base[k]; dirtyState = true; }
  for (const k of Object.keys(st.valSent || {})) if (st.valSent[k].at < old) { delete st.valSent[k]; dirtyState = true; }
  for (const k of Object.keys(st.sbSent || {})) if (st.sbSent[k].at < old) { delete st.sbSent[k]; dirtyState = true; }
  for (const k of Object.keys(st.chk || {})) if (st.chk[k] < old) { delete st.chk[k]; dirtyState = true; }
  // alte Schnappschuesse aufraeumen: wenn sie ohnehin geladen sind, sonst alle 6 Stunden
  const cleanDue = !st.cleanAt || nowMs - st.cleanAt > 6 * 3600000;
  if (snaps || cleanDue) {
    await loadSnaps();
    const keep = snaps.filter((s) => nowMs - s.at < KEEP_SNAPS).slice(-15);
    if (keep.length !== snaps.length) { snaps = keep; dirtySnaps = true; }
    if (cleanDue) { st.cleanAt = nowMs; dirtyState = true; }
  }
  if (dirtySnaps) await env.VS.put('snaps', JSON.stringify(snaps));
  if (dirtyState) await env.VS.put('state', JSON.stringify(st));
  if (dirtyUser) await env.VS.put('user', JSON.stringify(user));
  return report;
}

async function sha256hex(s) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}
async function readBody(request) {
  const t = await request.text();
  if (t.length > 600000) throw new Error('size');
  return JSON.parse(t);
}
async function checkOwner(env, token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{32,64}$/.test(token)) return false;
  const h = await sha256hex(token), own = await env.VS.get('owner');
  if (!own) { await env.VS.put('owner', h); return true; }
  return own === h;
}
const FOREIGN = 'Dieser Push-Dienst ist schon mit einem anderen Gerät verbunden. Zum Zurücksetzen im KV-Speicher den Eintrag „owner“ löschen.';

async function push(request, headers, env, nowMs) {
  if (!env.VS) return json(500, 'KV-Speicher fehlt: Lege beim Worker unter Bindings einen KV namespace mit dem Namen VS an.', headers);
  const path = new URL(request.url).pathname;
  if (path === '/push/key' && request.method === 'GET') return jsonData({ key: (await vapidKeys(env)).pub }, headers);
  if (request.method !== 'POST') return json(405, 'Method not allowed', headers);
  let b;
  try { b = await readBody(request); } catch (e) { return json(400, 'Ungültige Anfrage', headers); }
  if (!b || typeof b !== 'object') return json(400, 'Ungültige Anfrage', headers);
  if (!(await checkOwner(env, b.token))) return json(403, FOREIGN, headers);
  const user = (await env.VS.get('user', 'json')) || {};

  if (path === '/push/sync') {
    if (b.sub != null && !validSub(b.sub)) return json(400, 'Ungültiges Push-Abo', headers);
    const next = {
      sub: b.sub || user.sub || null,
      apiKey: typeof b.apiKey === 'string' && b.apiKey ? b.apiKey.slice(0, 80) : (user.apiKey || ''),
      cfg: normCfg(b.cfg),
      games: Array.isArray(b.games) ? b.games.slice(0, 300) : [],
      ov: b.ov && typeof b.ov === 'object' ? b.ov : {},
      legs: Array.isArray(b.legs) ? b.legs.slice(0, 100).filter((l) => l && typeof l.mid === 'string').map((l) => ({ mid: l.mid.slice(0, 120), lkey: String(l.lkey || '').slice(0, 60), market: String(l.market || '').slice(0, 4), ko: +l.ko })) : [],
      quota: b.quota && typeof b.quota.remaining === 'number' ? { remaining: b.quota.remaining, used: b.quota.used, at: +b.quota.at || 0 } : (user.quota || null),
      op: b.op && typeof b.op === 'object' && typeof b.op.key === 'string' && b.op.key ? { key: b.op.key.slice(0, 100), book: String(b.op.book || 'bet365').slice(0, 30), tours: b.op.tours || {}, idx: b.op.idx || null,
        maxT: num(b.op.maxT, 1, 10, 3),
        calls: num(b.op.calls, 0, 20, 3), remaining: typeof b.op.remaining === 'number' ? b.op.remaining : null, seen: +b.op.seen || 0 } : null,
      auto: b.auto && typeof b.auto === 'object' ? b.auto : {},
      dg: b.dg && typeof b.dg === 'object' && JSON.stringify(b.dg).length < 4000 ? b.dg : null
    };
    if (JSON.stringify(next) !== JSON.stringify(user)) await env.VS.put('user', JSON.stringify(next));
    const st = (await env.VS.get('state', 'json')) || {};
    const snaps = (await env.VS.get('snaps', 'json')) || [];
    const since = +b.since || 0;
    return jsonData({ ok: true, ver: WORKER_VER, active: validSub(next.sub), snaps: snaps.filter((s) => s.at > since), quota: st.quota || null, opTotal: st.opTotal || 0, log: (st.log || []).slice(-10), spent: st.spent || null, now: nowMs }, headers);
  }
  if (path === '/push/test') {
    if (!validSub(user.sub)) return json(409, 'Kein Push-Abo gespeichert. Schalte Benachrichtigungen in der App ein.', headers);
    const r = await sendPush(env, user.sub, { title: 'Value Slip', body: 'Test: Benachrichtigungen funktionieren.', tag: 'test', url: './' }, nowMs, 600);
    if (r.status === 404 || r.status === 410) { user.sub = null; await env.VS.put('user', JSON.stringify(user)); }
    return jsonData({ status: r.status, body: r.body }, headers);
  }
  if (path === '/push/off') {
    if (user.sub) { user.sub = null; await env.VS.put('user', JSON.stringify(user)); }
    return jsonData({ ok: true }, headers);
  }
  if (path === '/push/run') {
    // Zum Pruefen: einen Durchlauf sofort ausfuehren (wie der 5-Minuten-Takt)
    return jsonData(await runCron(env, nowMs), headers);
  }
  return json(404, 'Not found', headers);
}

// ===================== Trade Check: Marktdaten, News-Warnung, Kurs-Alarme, Scanner, Trade-Betreuung =====================
const TL = (function () {
// Rechenkern von Trade Check: Indikatoren, Marktstruktur (SMC), Tageslevels, Sessions, News, COT, Positionsgroesse, Setup-Check.
// Reine Funktionen ohne Bildschirm, damit sie getestet und im Push-Dienst wiederverwendet werden koennen.

var INSTRUMENTS = [
  { k: 'EURUSD', name: 'EUR/USD', y: 'EURUSD=X', type: 'fx', ccy: ['EUR', 'USD'], quote: 'USD', cot: '099741', cotSign: 1, dec: 5, zone: 'eu' },
  { k: 'GBPUSD', name: 'GBP/USD', y: 'GBPUSD=X', type: 'fx', ccy: ['GBP', 'USD'], quote: 'USD', cot: '096742', cotSign: 1, dec: 5, zone: 'eu' },
  { k: 'USDJPY', name: 'USD/JPY', y: 'JPY=X', type: 'fx', ccy: ['USD', 'JPY'], quote: 'JPY', cot: '097741', cotSign: -1, dec: 3, zone: 'asia' },
  { k: 'XAUUSD', name: 'Gold', y: 'GC=F', type: 'cmd', ccy: ['USD'], quote: 'USD', cot: '088691', cotSign: 1, dec: 2, zone: 'us', basis: true },
  { k: 'XAGUSD', name: 'Silber', y: 'SI=F', type: 'cmd', ccy: ['USD'], quote: 'USD', cot: '084691', cotSign: 1, dec: 3, zone: 'us', basis: true },
  { k: 'WTI', name: 'Öl (WTI)', y: 'CL=F', type: 'cmd', ccy: ['USD'], quote: 'USD', cot: '067651', cotSign: 1, dec: 2, zone: 'us', basis: true, kw: /crude|oil|opec/i },
  { k: 'DAX', name: 'DAX', y: '^GDAXI', type: 'idx', ccy: ['EUR'], quote: 'EUR', cot: null, dec: 1, zone: 'eu' },
  { k: 'NDX', name: 'Nasdaq 100', y: '^NDX', type: 'idx', ccy: ['USD'], quote: 'USD', cot: '209742', cotSign: 1, dec: 1, zone: 'us' },
  { k: 'SPX', name: 'S&P 500', y: '^GSPC', type: 'idx', ccy: ['USD'], quote: 'USD', cot: '13874A', cotSign: 1, dec: 1, zone: 'us' },
  { k: 'DJI', name: 'Dow Jones', y: '^DJI', type: 'idx', ccy: ['USD'], quote: 'USD', cot: null, dec: 1, zone: 'us' },
  { k: 'AUDUSD', name: 'AUD/USD', y: 'AUDUSD=X', type: 'fx', ccy: ['AUD', 'USD'], quote: 'USD', cot: '232741', cotSign: 1, dec: 5, zone: 'eu' },
  { k: 'USDCAD', name: 'USD/CAD', y: 'CAD=X', type: 'fx', ccy: ['USD', 'CAD'], quote: 'CAD', cot: '090741', cotSign: -1, dec: 5, zone: 'us' },
  { k: 'USDCHF', name: 'USD/CHF', y: 'CHF=X', type: 'fx', ccy: ['USD', 'CHF'], quote: 'CHF', cot: '092741', cotSign: -1, dec: 5, zone: 'eu' },
  { k: 'NZDUSD', name: 'NZD/USD', y: 'NZDUSD=X', type: 'fx', ccy: ['NZD', 'USD'], quote: 'USD', cot: '112741', cotSign: 1, dec: 5, zone: 'eu' },
  { k: 'EURJPY', name: 'EUR/JPY', y: 'EURJPY=X', type: 'fx', ccy: ['EUR', 'JPY'], quote: 'JPY', cot: null, dec: 3, zone: 'eu' },
  { k: 'GBPJPY', name: 'GBP/JPY', y: 'GBPJPY=X', type: 'fx', ccy: ['GBP', 'JPY'], quote: 'JPY', cot: null, dec: 3, zone: 'eu' },
  { k: 'EURGBP', name: 'EUR/GBP', y: 'EURGBP=X', type: 'fx', ccy: ['EUR', 'GBP'], quote: 'GBP', cot: null, dec: 5, zone: 'eu' },
  { k: 'BRENT', name: 'Öl (Brent)', y: 'BZ=F', type: 'cmd', ccy: ['USD'], quote: 'USD', cot: null, dec: 2, zone: 'us', basis: true, kw: /crude|oil|opec/i },
  { k: 'COPPER', name: 'Kupfer', y: 'HG=F', type: 'cmd', ccy: ['USD'], quote: 'USD', cot: '085692', cotSign: 1, dec: 4, zone: 'us', basis: true }
];
// Liquide Aktien, die der Scanner zusaetzlich durchsucht (alle bei Trade Republic mit Knock-outs handelbar)
var SCAN_STOCKS = ['NVDA', 'TSLA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'AMD', 'SAP.DE', 'RHM.DE', 'SIE.DE', 'ALV.DE'];
// Liquide US-Aktien fuer den ORB "Stocks in Play" (Auswahl nach relativem Volumen am Morgen)
var PLAY_STOCKS = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'TSLA', 'AMD', 'NFLX', 'AVGO', 'JPM', 'BAC', 'XOM', 'CVX', 'WMT', 'COST', 'LLY', 'UNH', 'V', 'MA', 'INTC', 'MU', 'SMCI', 'PLTR', 'COIN', 'MSTR', 'UBER', 'SHOP', 'BA', 'DIS', 'NKE', 'PYPL', 'CRM', 'ORCL', 'ADBE', 'QCOM', 'SNOW', 'ABNB', 'RIVN', 'SOFI', 'HOOD', 'ARM', 'CRWD', 'PANW', 'MRVL'];
function scanUniverse(){ return INSTRUMENTS.concat(SCAN_STOCKS.map(stockInstrument)); }
// Eigene Aktie: Symbol wie bei Yahoo (AAPL, NVDA, SAP.DE, RHM.DE)
function stockInstrument(sym){
  var s = String(sym || '').trim().toUpperCase();
  if (!/^[A-Z0-9^.\-=]{1,15}$/.test(s)) return null;
  var de = /\.(DE|F)$/.test(s);
  return { k: 'S:' + s, name: s, y: s, type: 'stock', ccy: [de ? 'EUR' : 'USD'], quote: de ? 'EUR' : 'USD', cot: null, dec: 2, zone: de ? 'eu' : 'usstock', bench: de ? '^GDAXI' : '^GSPC' };
}
function instrumentByKey(k){
  for (var i = 0; i < INSTRUMENTS.length; i++) if (INSTRUMENTS[i].k === k) return INSTRUMENTS[i];
  return String(k || '').indexOf('S:') === 0 ? stockInstrument(k.slice(2)) : null;
}

// ---- Kursdaten
function parseYahoo(j){
  var r = j && j.chart && j.chart.result && j.chart.result[0];
  if (!r || !Array.isArray(r.timestamp)) return [];
  var q = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {}, out = [];
  for (var i = 0; i < r.timestamp.length; i++){
    var o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i], c = q.close && q.close[i];
    if ([o, h, l, c].every(function(x){ return typeof x === 'number' && isFinite(x); })) out.push({ t: r.timestamp[i] * 1000, o: o, h: Math.max(h, o, c), l: Math.min(l, o, c), c: c, v: (q.volume && q.volume[i]) || 0 });
  }
  return out;
}
function ema(vals, n){
  var k = 2 / (n + 1), out = [], e = null;
  for (var i = 0; i < vals.length; i++){
    if (e == null){ if (i === n - 1){ var s = 0; for (var j = 0; j < n; j++) s += vals[j]; e = s / n; out.push(e); } else out.push(null); }
    else { e = vals[i] * k + e * (1 - k); out.push(e); }
  }
  return out;
}
// ATR nach Wilder
function atr(c, n){
  n = n || 14;
  if (c.length < n + 1) return null;
  var tr = [];
  for (var i = 1; i < c.length; i++) tr.push(Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)));
  var a = 0; for (var j = 0; j < n; j++) a += tr[j]; a /= n;
  for (var k = n; k < tr.length; k++) a = (a * (n - 1) + tr[k]) / n;
  return a;
}
// Swing-Hochs/-Tiefs (Fraktal: hoeher/tiefer als k Kerzen links und rechts)
function swings(c, k){
  k = k || 2;
  var hi = [], lo = [];
  for (var i = k; i < c.length - k; i++){
    var isH = true, isL = true;
    for (var j = 1; j <= k; j++){
      if (!(c[i].h > c[i - j].h && c[i].h >= c[i + j].h)) isH = false;
      if (!(c[i].l < c[i - j].l && c[i].l <= c[i + j].l)) isL = false;
    }
    if (isH) hi.push({ i: i, p: c[i].h, t: c[i].t });
    if (isL) lo.push({ i: i, p: c[i].l, t: c[i].t });
  }
  return { hi: hi, lo: lo };
}
// Marktstruktur: Schlusskurs ueber dem letzten Swing-Hoch = Bruch nach oben (BOS in Trendrichtung, sonst CHoCH)
function structure(c, k){
  k = k || 2;
  var sw = swings(c, k), trend = null, last = null, events = [];
  var hiIdx = 0, loIdx = 0, refH = null, refL = null;
  for (var j = 0; j < c.length; j++){
    while (hiIdx < sw.hi.length && sw.hi[hiIdx].i + k <= j){ refH = sw.hi[hiIdx]; hiIdx++; }
    while (loIdx < sw.lo.length && sw.lo[loIdx].i + k <= j){ refL = sw.lo[loIdx]; loIdx++; }
    if (refH && c[j].c > refH.p){
      var ev = { dir: 1, kind: trend === 1 ? 'BOS' : 'CHoCH', level: refH.p, t: c[j].t, i: j };
      events.push(ev); last = ev; trend = 1; refH = null;
    } else if (refL && c[j].c < refL.p){
      var ev2 = { dir: -1, kind: trend === -1 ? 'BOS' : 'CHoCH', level: refL.p, t: c[j].t, i: j };
      events.push(ev2); last = ev2; trend = -1; refL = null;
    }
  }
  return { trend: trend, last: last, events: events, swings: sw };
}
// Fair Value Gaps (3-Kerzen-Luecke), nur noch offene
function fvgs(c, maxAge){
  var out = [], from = Math.max(2, c.length - (maxAge || 60));
  for (var i = from; i < c.length; i++){
    var a = c[i - 2], b = c[i];
    if (b.l > a.h) out.push({ dir: 1, lo: a.h, hi: b.l, i: i, t: b.t });
    else if (b.h < a.l) out.push({ dir: -1, lo: b.h, hi: a.l, i: i, t: b.t });
  }
  return out.filter(function(g){
    for (var j = g.i + 1; j < c.length; j++){
      if (g.dir === 1 && c[j].l <= g.lo) return false;
      if (g.dir === -1 && c[j].h >= g.hi) return false;
    }
    return true;
  });
}

// ---- Zeit (Berlin)
function berlinParts(ms){
  var f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  var p = {}; f.formatToParts(new Date(ms)).forEach(function(x){ p[x.type] = x.value; });
  return { key: p.year + '-' + p.month + '-' + p.day, hh: +p.hour, mm: +p.minute, wd: p.weekday, min: (+p.hour) * 60 + (+p.minute) };
}
// Vortag, heute, Asien-Range (00:00-08:00 Berlin) aus Intraday-Kerzen
function dayLevels(c, now){
  var today = berlinParts(now).key, days = {}, order = [];
  var wk = {};
  c.forEach(function(x){ var b = berlinParts(x.t), k = b.key; if (!days[k]){ days[k] = []; order.push(k); wk[k] = b.wd; } days[k].push(x); });
  // Vortag = letzter Handelstag (Wochenend-Reste wie die Freitag-23-Uhr-Kerze zaehlen nicht)
  var prevKey = order.filter(function(k){ return k < today && wk[k] !== 'Sat' && wk[k] !== 'Sun'; }).pop();
  var rng = function(arr){ return arr && arr.length ? { hi: Math.max.apply(null, arr.map(function(x){ return x.h; })), lo: Math.min.apply(null, arr.map(function(x){ return x.l; })) } : null; };
  var td = days[today] || [];
  var asia = td.filter(function(x){ return berlinParts(x.t).hh < 8; });
  return { prev: rng(days[prevKey]), today: rng(td), asia: rng(asia), prevKey: prevKey, todayKey: today };
}
// Handelszeiten fuer Daytrader (Berlin)
function sessionInfo(now, instr){
  var b = berlinParts(now), m = b.min, zone = (instr && instr.zone) || 'eu';
  if (b.wd === 'Sat' || (b.wd === 'Sun' && m < 23 * 60) || (b.wd === 'Fri' && m >= 23 * 60)) return { label: 'Wochenende', q: -2, text: 'Markt geschlossen' };
  var lon = m >= 8 * 60 && m < 11 * 60, ny = m >= 14 * 60 + 30 && m < 17 * 60, lunch = m >= 11 * 60 + 30 && m < 14 * 60;
  var label = m < 8 * 60 ? (m < 60 ? 'Nacht' : 'Asien') : (lon ? 'London-Eröffnung' : (ny ? 'New-York-Eröffnung' : (lunch ? 'Mittagspause' : (m >= 17 * 60 && m < 22 * 60 ? 'US-Nachmittag' : (m >= 22 * 60 ? 'Nacht' : 'Vormittag')))));
  var q = 0;
  if (zone === 'eu') q = lon || ny ? 1 : (lunch || m < 7 * 60 || m >= 22 * 60 ? -1 : 0);
  else if (zone === 'us') q = ny ? 1 : (lon ? 0 : (m < 8 * 60 || m >= 22 * 60 || lunch ? -1 : 0));
  else if (zone === 'usstock') q = m >= 15 * 60 + 30 && m < 17 * 60 + 30 ? 1 : (m < 15 * 60 + 30 || m >= 22 * 60 ? -1 : 0);
  else if (zone === 'asia') q = (m >= 1 * 60 && m < 4 * 60) || lon || ny ? 1 : (lunch ? -1 : 0);
  return { label: label, q: q, text: q > 0 ? 'Hauptzeit mit viel Bewegung und Liquidität' : (q < 0 ? 'Ruhige Zeit: Ausbrüche scheitern öfter, Spreads sind breiter' : 'Normale Handelszeit') };
}
// Wirtschaftskalender (Forex-Factory-Format): wichtige Termine fuer das Instrument
function newsFor(instr, events, now){
  var ccy = instr.ccy || [];
  var rel = (Array.isArray(events) ? events : []).filter(function(e){
    if (!e || !e.date) return false;
    if (instr.kw && instr.kw.test(e.title || '')) return true;
    return ccy.indexOf(e.country) >= 0 && (e.impact === 'High' || e.impact === 'Medium');
  }).map(function(e){ return { t: Date.parse(e.date), title: e.title, ccy: e.country, impact: e.impact, forecast: e.forecast, previous: e.previous }; })
    .filter(function(e){ return isFinite(e.t); }).sort(function(a, b){ return a.t - b.t; });
  var high = rel.filter(function(e){ return e.impact === 'High'; });
  var next = high.filter(function(e){ return e.t >= now - 5 * 60000; })[0] || null;
  var recent = high.filter(function(e){ return e.t < now && e.t >= now - 20 * 60000; }).pop() || null;
  var todayKey = berlinParts(now).key;
  return { next: next, recent: recent, today: rel.filter(function(e){ return berlinParts(e.t).key === todayKey; }), all: rel };
}
// COT-Index: Netto-Position der grossen Spekulanten im Vergleich zu den letzten 3 Jahren (0 = so short wie nie, 100 = so long wie nie)
function cotIndex(rows, sign){
  var r = (Array.isArray(rows) ? rows : []).map(function(x){
    return { d: x.report_date_as_yyyy_mm_dd, net: (+x.noncomm_positions_long_all) - (+x.noncomm_positions_short_all) };
  }).filter(function(x){ return isFinite(x.net) && x.d; }).sort(function(a, b){ return a.d < b.d ? 1 : -1; }).slice(0, 156);
  if (r.length < 26) return null;
  var nets = r.map(function(x){ return x.net * (sign || 1); });
  var mx = Math.max.apply(null, nets), mn = Math.min.apply(null, nets);
  var idx = mx > mn ? (nets[0] - mn) / (mx - mn) * 100 : 50;
  return { idx: idx, net: nets[0], chg: nets[0] - nets[1], date: r[0].d, weeks: r.length };
}
// Umrechnung: Wert von 1 Einheit Kurswaehrung in Euro
function eurPer(ccy, rates){
  if (ccy === 'EUR') return 1;
  if (!rates || !(rates.EURUSD > 0)) return null;
  if (ccy === 'USD') return 1 / rates.EURUSD;
  if (ccy === 'JPY') return rates.USDJPY > 0 ? 1 / (rates.EURUSD * rates.USDJPY) : null;
  if (ccy === 'GBP') return rates.GBPUSD > 0 ? rates.GBPUSD / rates.EURUSD : null;
  if (ccy === 'CAD') return rates.USDCAD > 0 ? 1 / (rates.EURUSD * rates.USDCAD) : null;
  if (ccy === 'CHF') return rates.USDCHF > 0 ? 1 / (rates.EURUSD * rates.USDCHF) : null;
  return null;
}
// Knock-out-Rechner: Preise des Scheins aus den Marken im Basiswert.
// Scheinpreis = (Basiswert - KO-Schwelle) x Bezugsverhaeltnis x Wechselkurs (Put: umgekehrt), plus Aufgeld.
// Das Aufgeld wird aus dem echten Kaufkurs geeicht, wenn er eingetragen ist (Kaufkurs minus innerer Wert beim aktuellen Basiswert).
function koCalc(p){
  var dir = p.dir > 0 ? 1 : -1, e = +p.entry, s = +p.stop, t = +p.target, ko = +p.ko, ratio = +p.ratio, conv = +p.conv;
  if (!(e > 0) || !(ko > 0) || !(ratio > 0) || !(conv > 0)) return { error: 'fehlt' };
  if ((e - ko) * dir <= 0) return { error: dir > 0 ? 'Bei Long muss die KO-Schwelle unter dem Einstieg liegen.' : 'Bei Short muss die KO-Schwelle über dem Einstieg liegen.' };
  var inner = function(lv){ return Math.max(0, (lv - ko) * dir) * ratio * conv; };
  var ask = +p.ask > 0 ? +p.ask : null, ref = +p.now > 0 ? +p.now : e, prem = ask != null && inner(ref) > 0 ? ask - inner(ref) : 0;
  var price = function(lv){ var x = inner(lv); return x > 0 ? Math.max(0, x + prem) : 0; };
  var pe = price(e), out = { dir: dir, prem: prem, premPct: pe > 0 ? prem / pe : 0, calibrated: ask != null, entry: { lv: e, cert: pe }, ko: { lv: ko, cert: 0 }, leverage: pe > 0 ? e * ratio * conv / pe : null, koDist: Math.abs(e - ko) / e, rows: [] };
  var row = function(key, lv){ if (!(lv > 0)) return null; var c = price(lv), d = c - pe; return { key: key, lv: lv, cert: c, diff: d, pct: pe > 0 ? d / pe : null }; };
  var risk = s > 0 ? (e - s) * dir : null;
  if (s > 0){ if (risk <= 0) return { error: dir > 0 ? 'Bei Long muss der Stop unter dem Einstieg liegen.' : 'Bei Short muss der Stop über dem Einstieg liegen.' };
    out.stop = row('stop', s); out.koBeforeStop = (s - ko) * dir <= 0; out.stopKoDist = Math.abs(s - ko) / Math.abs(e - s);
    out.tp1 = row('tp1', e + dir * risk); }
  if (t > 0 && (t - e) * dir > 0){ out.target = row('target', t); if (risk > 0) out.rr = (t - e) * dir / risk; }
  // Stueckzahl nach Risiko in Euro, Ergebnis je Ausgang (mit Ordergebuehren)
  var riskEur = +p.account > 0 && +p.riskPct > 0 ? p.account * p.riskPct : null, fee = +p.fee > 0 ? +p.fee : 0;
  if (out.stop && pe > 0){ var lossPer = pe - out.stop.cert;
    var qty = +p.qty > 0 ? Math.floor(+p.qty) : (riskEur != null && lossPer > 0 ? Math.floor(riskEur / lossPer) : null);
    if (qty != null && qty > 0){ var half = Math.floor(qty / 2), rest = qty - half;
      out.qty = qty; out.half = half; out.invest = qty * pe; out.riskEur = riskEur;
      out.atStop = -qty * lossPer - 2 * fee;
      // Gebuehren im Verhaeltnis zum Risiko: ab 20 % frisst die Ordergebuehr den Trade, darunter steht die Mindest-Stueckzahl fuer hoechstens 10 %
      out.fees = 2 * fee; out.feeShare = lossPer > 0 ? 2 * fee / (qty * lossPer) : null; out.qtyMin = lossPer > 0 && fee > 0 ? Math.ceil(2 * fee / (0.1 * lossPer)) : null;
      if (out.tp1) out.atTp1Half = half * out.tp1.diff - (half > 0 ? 2 : 1) * fee; // Haelfte bei TP1 verkauft, Rest auf Einstand ausgestoppt
      if (out.target){ out.atTarget = qty * out.target.diff - 2 * fee; if (out.tp1) out.atPlan = half * out.tp1.diff + rest * out.target.diff - (half > 0 ? 3 : 2) * fee; } } }
  return out;
}
// Positionsgroesse: Risiko in Euro geteilt durch Verlust je Einheit bis zum Stop; optional Knock-out mit Bezugsverhaeltnis
function positionSize(p){
  var dist = Math.abs(p.entry - p.stop), conv = p.conv;
  if (!(dist > 0) || !(conv > 0) || !(p.account > 0) || !(p.riskPct > 0)) return null;
  var riskEur = p.account * p.riskPct, perUnit = dist * conv, units = riskEur / perUnit;
  var out = { riskEur: riskEur, units: units, perUnitEur: perUnit, valueEur: units * p.entry * conv };
  if (p.ratio > 0){ out.certs = Math.floor(units / p.ratio); out.certRiskEur = out.certs * p.ratio * perUnit; }
  if (p.type === 'fx') out.lots = units / 100000;
  return out;
}

// ---- Setup-Check
var CHECKS = {
  trend_d: 'Tagestrend', struct_h1: 'Struktur 1 Std', struct_m15: 'Struktur 15 Min', pd: 'Premium/Discount', liq: 'Liquidität',
  fvg: 'Fair Value Gap', atr: 'Stop gegen Schwankung', rr: 'Chance-Risiko', news: 'News', session: 'Handelszeit', cot: 'COT (Großspekulanten)', rs: 'Relative Stärke', vol: 'Tagesbewegung', price: 'Einstieg', corr: 'Gebündeltes Risiko'
};
var W = { pro: 1, contra: -1, warn: -0.5, neutral: 0 };
function fmtP(x, dec){ return x == null || !isFinite(x) ? '–' : x.toFixed(dec == null ? 2 : dec).replace('.', ','); }
function scoreCheck(p){
  var instr = p.instr, dir = p.dir, items = [], wm = p.wmul || {}, add = function(key, verdict, weight, text, block){ items.push({ key: key, title: CHECKS[key], verdict: verdict, weight: weight * (wm[key] != null ? wm[key] : 1), text: text, block: !!block }); };
  var dec = instr.dec;
  var price = p.m15 && p.m15.length ? p.m15[p.m15.length - 1].c : (p.h1 && p.h1.length ? p.h1[p.h1.length - 1].c : null);
  // Einstieg auf unsere Kursreihe abbilden (bei Rohstoffen liefert die Quelle den Future, Trade Republic den Kassakurs)
  var off = 0;
  if (price && instr.basis && Math.abs(p.entry - price) / price < 0.02) off = p.entry - price;
  var e = p.entry - off, s = p.stop - off, tg = p.target - off;
  var risk = (e - s) * dir, reward = (tg - e) * dir;
  if (!(risk > 0) || !(reward > 0)) return { error: dir > 0 ? 'Bei Long muss der Stop unter und das Ziel über dem Einstieg liegen.' : 'Bei Short muss der Stop über und das Ziel unter dem Einstieg liegen.' };
  var rr = reward / risk;
  if (price && Math.abs(e - price) / price > 0.03) add('price', 'warn', 0.5, 'Einstieg liegt ' + fmtP(Math.abs(e - price) / price * 100, 1) + ' % vom aktuellen Kurs ' + fmtP(price, dec) + ' entfernt. Die Prüfung gilt für den aktuellen Markt.');
  // 1) Tagestrend
  if (p.d1 && p.d1.length >= 60){
    var cl = p.d1.map(function(x){ return x.c; }), last = cl[cl.length - 1];
    var e50 = ema(cl, 50).pop(), e200 = cl.length >= 200 ? ema(cl, 200).pop() : null;
    var lb = Math.min(cl.length - 1, 252), mom = last / cl[cl.length - 1 - lb] - 1;
    var votes = [last > e50 ? 1 : -1, e200 ? (last > e200 ? 1 : -1) : 0, mom > 0 ? 1 : -1].reduce(function(a, x){ return a + x; }, 0);
    var al = votes * dir;
    var txt = 'Kurs ' + (last > e50 ? 'über' : 'unter') + ' EMA 50' + (e200 ? ', ' + (last > e200 ? 'über' : 'unter') + ' EMA 200' : '') + ', ' + (lb >= 250 ? '12' : Math.round(lb / 21)) + '-Monats-Momentum ' + (mom >= 0 ? '+' : '−') + fmtP(Math.abs(mom) * 100, 1) + ' %.';
    if (al >= 2) add('trend_d', 'pro', 2, 'Trade mit dem Tagestrend. ' + txt);
    else if (al <= -2) add('trend_d', 'contra', 2, 'Trade gegen den Tagestrend. ' + txt);
    else add('trend_d', 'neutral', 0, 'Tagestrend gemischt. ' + txt);
  }
  // 2) Struktur 1 Std / 15 Min (BOS/CHoCH)
  [['struct_h1', p.h1, 2, '1 Std'], ['struct_m15', p.m15, 1, '15 Min']].forEach(function(z){
    if (!z[1] || z[1].length < 30) return;
    var st = structure(z[1], 2);
    if (!st.last) return add(z[0], 'neutral', 0, 'Noch kein klarer Strukturbruch.');
    var ago = Math.round((p.now - st.last.t) / 3600000 * 10) / 10;
    var t = st.last.kind + ' ' + (st.last.dir > 0 ? 'nach oben' : 'nach unten') + ' bei ' + fmtP(st.last.level, dec) + ' (vor ' + fmtP(ago, ago < 10 ? 1 : 0) + ' Std).';
    if (st.last.dir === dir) add(z[0], 'pro', z[2], 'Struktur in deine Richtung: ' + t);
    else add(z[0], 'contra', z[2], 'Struktur gegen dich: ' + t);
  });
  // 3) Premium/Discount in der Range (heute, sonst Vortag)
  var lv = p.m15 && p.m15.length ? dayLevels(p.m15, p.now) : null;
  var rg = lv && lv.today && lv.prev ? { hi: Math.max(lv.today.hi, lv.prev.hi), lo: Math.min(lv.today.lo, lv.prev.lo) } : (lv && (lv.today || lv.prev));
  if (rg && rg.hi > rg.lo){
    var pos = (e - rg.lo) / (rg.hi - rg.lo), pd = dir > 0 ? pos : 1 - pos;
    var where = pos <= 0.5 ? 'Discount (untere Hälfte)' : 'Premium (obere Hälfte)';
    var t2 = 'Einstieg bei ' + fmtP(pos * 100, 0) + ' % der Range Vortag/heute (' + fmtP(rg.lo, dec) + '–' + fmtP(rg.hi, dec) + '): ' + where + '.';
    if (pd <= 0.5) add('pd', 'pro', 1, t2 + (dir > 0 ? ' Günstig kaufen.' : ' Teuer verkaufen.'));
    else if (pd >= 0.75) add('pd', 'contra', 1, t2 + (dir > 0 ? ' Du kaufst teuer.' : ' Du verkaufst billig.'));
    else add('pd', 'neutral', 0, t2);
  }
  // 4) Liquiditaet: Sweep eines Levels in deine Richtung, Ziel hinter einem Level
  if (lv){
    var lvls = [];
    if (lv.prev){ lvls.push({ n: 'Vortageshoch', p: lv.prev.hi, side: 1 }, { n: 'Vortagestief', p: lv.prev.lo, side: -1 }); }
    if (lv.asia){ lvls.push({ n: 'Asien-Hoch', p: lv.asia.hi, side: 1 }, { n: 'Asien-Tief', p: lv.asia.lo, side: -1 }); }
    var recent = p.m15.slice(-8), lastC = p.m15[p.m15.length - 1].c, sweep = null;
    lvls.forEach(function(L){
      if (dir > 0 && L.side < 0 && recent.some(function(x){ return x.l < L.p; }) && lastC > L.p) sweep = L;
      if (dir < 0 && L.side > 0 && recent.some(function(x){ return x.h > L.p; }) && lastC < L.p) sweep = L;
    });
    var block = lvls.filter(function(L){ return L.side === dir && (L.p - e) * dir > 0 && (tg - L.p) * dir > 0; }).sort(function(a, b){ return (a.p - b.p) * dir; })[0];
    if (sweep) add('liq', 'pro', 1, 'Liquidity Sweep: ' + sweep.n + ' (' + fmtP(sweep.p, dec) + ') wurde kurz unterschritten bzw. überschritten und zurückerobert.' + (block ? ' Achtung: Ziel liegt hinter dem ' + block.n + '.' : ''));
    else if (block) add('liq', 'warn', 0.5, 'Dein Ziel liegt hinter dem ' + block.n + ' (' + fmtP(block.p, dec) + '). Dort sitzen viele Orders, der Kurs dreht dort oft. Teilgewinn davor überlegen.');
    else add('liq', 'neutral', 0, 'Kein Sweep, freie Bahn bis zum Ziel.');
  }
  // 5) Fair Value Gap nahe am Einstieg in deine Richtung
  var a15 = p.m15 ? atr(p.m15, 14) : null;
  if (p.m15 && a15){
    var gaps = fvgs(p.m15, 60).filter(function(g){ return g.dir === dir && e >= g.lo - a15 && e <= g.hi + a15; });
    if (gaps.length) add('fvg', 'pro', 1, 'Offenes ' + (dir > 0 ? 'bullisches' : 'bärisches') + ' FVG auf 15 Min bei ' + fmtP(gaps[gaps.length - 1].lo, dec) + '–' + fmtP(gaps[gaps.length - 1].hi, dec) + ' nahe deinem Einstieg.');
    else add('fvg', 'neutral', 0, 'Kein offenes FVG in deiner Richtung nahe am Einstieg.');
  }
  // 6) Stop gegen ATR
  var a60 = p.h1 ? atr(p.h1, 14) : null;
  if (a15){
    var sd = risk, x15 = sd / a15, x60 = a60 ? sd / a60 : null;
    var t3 = 'Stop ' + fmtP(sd, dec) + ' = ' + fmtP(x15, 1) + '× ATR 15 Min' + (x60 ? ', ' + fmtP(x60, 1) + '× ATR 1 Std' : '') + '.';
    if (x15 < 1) add('atr', 'contra', 1, t3 + ' Sehr eng: Normales Rauschen kann dich ausstoppen.');
    else if (x60 && x60 > 3) add('atr', 'warn', 0.5, t3 + ' Weiter Stop: Positionsgröße entsprechend klein halten.');
    else add('atr', 'pro', 1, t3 + ' Passend zur aktuellen Schwankung.');
  }
  // 7) Chance-Risiko
  if (rr >= 2) add('rr', 'pro', 1, 'CRV ' + fmtP(rr, 1) + ' : 1.');
  else if (rr >= 1.5) add('rr', 'neutral', 0, 'CRV ' + fmtP(rr, 1) + ' : 1, unter deinem Ziel von 2 : 1.');
  else add('rr', 'contra', 2, 'CRV nur ' + fmtP(rr, 1) + ' : 1. Auf Dauer braucht das eine sehr hohe Trefferquote.', true);
  // 8) News
  var nw = p.events ? newsFor(instr, p.events, p.now) : null;
  if (nw){
    var nx = nw.next, mins = nx ? Math.round((nx.t - p.now) / 60000) : null;
    var nm = nx ? nx.ccy + ' ' + nx.title : '';
    if (nx && mins <= 30) add('news', 'contra', 3, (mins <= 0 ? 'Gerade jetzt: ' : 'In ' + mins + ' Min: ') + nm + '. Kurz vor wichtigen Daten springt der Kurs, Stops werden mit Schlupf ausgeführt.', true);
    else if (nx && mins <= 90) add('news', 'warn', 0.5, 'In ' + mins + ' Min: ' + nm + '. Plane, ob du vorher schließt oder den Stop nachziehst.');
    else if (nw.recent) add('news', 'warn', 0.5, 'Vor ' + Math.round((p.now - nw.recent.t) / 60000) + ' Min: ' + nw.recent.ccy + ' ' + nw.recent.title + '. Der Markt kann noch unruhig sein.');
    else add('news', 'pro', 1, 'Keine wichtigen Termine in den nächsten 90 Min' + (nx ? ' (nächster: ' + nm + ')' : '') + '.');
  }
  // 9) Handelszeit
  var ss = sessionInfo(p.now, instr);
  if (ss.q <= -2) add('session', 'neutral', 0, 'Wochenende, der Markt ist zu. Prüf das Setup zur Eröffnung noch einmal, die Kurse vom Freitag sind dann schon alt.');
  else add('session', ss.q > 0 ? 'pro' : (ss.q < 0 ? 'contra' : 'neutral'), ss.q ? 1 : 0, ss.label + ': ' + ss.text + '.');
  // 10) COT (woechentlich, Hintergrund)
  if (p.cot){
    var ci = p.cot.idx, side = dir > 0 ? ci : 100 - ci;
    var t4 = 'Großspekulanten-Index ' + fmtP(ci, 0) + ' von 100 (Stand ' + p.cot.date.slice(0, 10).split('-').reverse().join('.') + ').';
    if (side >= 90) add('cot', 'warn', 0.5, t4 + ' Die Masse liegt schon extrem in deiner Richtung: Umkehrgefahr.');
    else if (side <= 15) add('cot', 'pro', 1, t4 + ' Die Großspekulanten liegen extrem gegen deine Richtung: Solche Extreme gehen oft Wenden voraus.');
    else add('cot', 'neutral', 0, t4 + ' Keine extreme Positionierung.');
  }
  // 11) Relative Staerke (Aktien gegen Index, heute)
  if (instr.type === 'stock' && p.bench && p.bench.length && p.d1 && p.d1.length > 1){
    var chg = function(d){ return d[d.length - 1].c / d[d.length - 2].c - 1; };
    var diff = (chg(p.d1) - chg(p.bench)) * dir;
    var t5 = 'Heute ' + (chg(p.d1) >= 0 ? '+' : '−') + fmtP(Math.abs(chg(p.d1)) * 100, 1) + ' % gegen Index ' + (chg(p.bench) >= 0 ? '+' : '−') + fmtP(Math.abs(chg(p.bench)) * 100, 1) + ' %.';
    if (diff >= 0.005) add('rs', 'pro', 1, t5 + ' Relative Stärke in deine Richtung.');
    else if (diff <= -0.005) add('rs', 'contra', 1, t5 + ' Relative Schwäche gegen dich.');
    else add('rs', 'neutral', 0, t5);
  }
  // 12) Wie weit ist der Tag schon gelaufen (Tagesrange gegen durchschnittliche Range)
  if (p.d1 && p.d1.length > 21 && lv && lv.today){
    var adr = p.d1.slice(-21, -1).reduce(function(a, x){ return a + (x.h - x.l); }, 0) / 20;
    var used = (lv.today.hi - lv.today.lo) / adr;
    if (used >= 1.2) add('vol', 'warn', 0.5, 'Heute schon ' + fmtP(used * 100, 0) + ' % der üblichen Tagesbewegung gelaufen. Weite Ziele werden unwahrscheinlicher.');
    else add('vol', 'neutral', 0, 'Heute ' + fmtP(used * 100, 0) + ' % der üblichen Tagesbewegung.');
  }
  // 13) Gebuendeltes Risiko mit offenen Trades (gleiche Waehrung in gleiche Richtung)
  if (p.openTrades && p.openTrades.length){
    var same = overlap(exposure(instr, dir), p.openTrades);
    if (same.length) add('corr', 'warn', 0.5, 'Zusammen mit ' + same.map(function(x){ return x.name; }).join(', ') + ' setzt du doppelt auf ' + same.map(function(x){ return x.what; }).filter(function(v, i, a){ return a.indexOf(v) === i; }).join(' und ') + '. Geht es schief, verlierst du beide. Risiko je Trade halbieren überlegen.');
  }
  var score = items.reduce(function(a, it){ return a + (it.verdict === 'pro' ? it.weight : (it.verdict === 'contra' ? -it.weight : (it.verdict === 'warn' ? -0.5 : 0))); }, 0);
  var blocked = items.some(function(it){ return it.block; });
  var maxPro = items.reduce(function(a, it){ return a + (it.weight || 0) * (it.verdict === 'pro' || it.verdict === 'contra' ? 1 : 0); }, 0);
  var ampel = blocked ? 'rot' : (score >= 4 ? 'gruen' : (score >= 1.5 ? 'gelb' : 'rot'));
  // Gegen Tages- UND Stundentrend: hoechstens gelb (Umkehr-Trades brauchen mehr als ein gutes Einstiegsbild)
  var v = function(k){ var it = items.filter(function(i){ return i.key === k; })[0]; return it && it.verdict; };
  var against = v('trend_d') === 'contra' && v('struct_h1') === 'contra';
  if (against && ampel === 'gruen') ampel = 'gelb';
  return { items: items, against: against, score: score, ampel: ampel, rr: rr, risk: risk, price: price, offset: off, blocked: blocked, pros: items.filter(function(i){ return i.verdict === 'pro'; }).length, cons: items.filter(function(i){ return i.verdict === 'contra'; }).length, maxPro: maxPro };
}

// ---- Tagebuch-Auswertung (in R: Gewinn geteilt durch das Anfangsrisiko)
function tradeR(t){
  if (t.status !== 'closed' || !(t.exit > 0)) return null;
  var risk = Math.abs(t.entry - t.stop);
  return risk > 0 ? (t.exit - t.entry) * t.dir / risk : null;
}
function rStats(rs){
  var n = rs.length; if (!n) return null;
  var sum = rs.reduce(function(a, x){ return a + x; }, 0), mean = sum / n;
  var sd = n > 1 ? Math.sqrt(rs.reduce(function(a, x){ return a + (x - mean) * (x - mean); }, 0) / (n - 1)) : 0;
  var wins = rs.filter(function(x){ return x > 0; });
  return { n: n, sum: sum, mean: mean, sd: sd, lo: n > 1 ? mean - 1.96 * sd / Math.sqrt(n) : null, hi: n > 1 ? mean + 1.96 * sd / Math.sqrt(n) : null, win: wins.length / n,
    avgWin: wins.length ? wins.reduce(function(a, x){ return a + x; }, 0) / wins.length : 0,
    avgLoss: n - wins.length ? rs.filter(function(x){ return x <= 0; }).reduce(function(a, x){ return a + x; }, 0) / (n - wins.length) : 0 };
}
function analyzeTrades(trades){
  var closed = (trades || []).filter(function(t){ return tradeR(t) != null; }).sort(function(a, b){ return (a.closedAt || a.at) - (b.closedAt || b.at); });
  var rs = closed.map(tradeR), curve = [0], eq = 0, peak = 0, dd = 0;
  rs.forEach(function(r){ eq += r; curve.push(eq); if (eq > peak) peak = eq; if (peak - eq > dd) dd = peak - eq; });
  var group = function(keyFn){
    var g = {};
    closed.forEach(function(t, i){ [].concat(keyFn(t)).filter(Boolean).forEach(function(k){ (g[k] = g[k] || []).push(rs[i]); }); });
    return Object.keys(g).map(function(k){ return Object.assign({ key: k }, rStats(g[k])); }).sort(function(a, b){ return b.n - a.n; });
  };
  // Je Bestaetigung: Trades, bei denen sie dafuer sprach, gegen alle anderen
  var checks = Object.keys(CHECKS).map(function(k){
    var yes = [], no = [];
    closed.forEach(function(t, i){ var v = t.checks && t.checks[k]; if (!v) return; (v === 'pro' ? yes : no).push(rs[i]); });
    return { key: k, title: CHECKS[k], yes: rStats(yes), no: rStats(no) };
  }).filter(function(x){ return x.yes || x.no; });
  return { all: rStats(rs), curve: curve, maxDD: dd, bySetup: group(function(t){ return t.setups && t.setups.length ? t.setups : ['ohne Setup']; }),
    byAmpel: group(function(t){ return t.ampel || 'ohne Check'; }), byInstr: group(function(t){ return t.name || t.instr; }), checks: checks, open: (trades || []).filter(function(t){ return t.status === 'open'; }).length };
}
// ---- Fibonacci / Elliott-Helfer: A = Start der Bewegung, B = Ende, C = Ende der Korrektur (optional)
function fibPlan(a, b, c){
  a = +a; b = +b;
  if (!(a > 0) || !(b > 0) || a === b) return null;
  var leg = b - a, dir = leg > 0 ? 1 : -1;
  var retr = [0.382, 0.5, 0.618, 0.705, 0.786].map(function(f){ return { f: f, p: b - leg * f }; });
  var out = { dir: dir, leg: Math.abs(leg), retr: retr, ote: [b - leg * 0.62, b - leg * 0.79] };
  if (c != null && c !== '' && +c > 0){
    c = +c;
    var r = (b - c) / leg;
    out.c = c; out.retrC = r;
    out.ext = [1, 1.272, 1.618, 2.618].map(function(f){ return { f: f, p: c + leg * f }; });
    out.valid = r > 0 && r < 1;
    out.note = !out.valid ? (r >= 1 ? 'C liegt hinter A: Als Welle 2 ungültig (Welle 2 darf nie unter den Start von Welle 1).' : 'C liegt hinter B: Das ist keine Korrektur.')
      : (r >= 0.5 && r <= 0.79 ? 'Korrektur ' + fmtP(r * 100, 1) + ' %: typischer Bereich für Welle 2 bzw. B (50–78,6 %).' : (r < 0.382 ? 'Flache Korrektur ' + fmtP(r * 100, 1) + ' %: eher Welle 4 oder ein starker Trend.' : 'Korrektur ' + fmtP(r * 100, 1) + ' %.'));
  }
  return out;
}
// ---- Wichtige Kursmarken fuer die Leiter (zum Antippen als Einstieg, Stop oder Ziel)
function keyLevels(m15, h1, now, dec){
  var out = [], add = function(name, p, kind){ if (p > 0 && isFinite(p)) out.push({ name: name, p: p, kind: kind }); };
  if (m15 && m15.length){
    var lv = dayLevels(m15, now);
    if (lv.prev){ add('Vortageshoch', lv.prev.hi, 'liq'); add('Vortagestief', lv.prev.lo, 'liq'); }
    if (lv.asia){ add('Asien-Hoch', lv.asia.hi, 'liq'); add('Asien-Tief', lv.asia.lo, 'liq'); }
    if (lv.today){ add('Tageshoch', lv.today.hi, 'day'); add('Tagestief', lv.today.lo, 'day'); }
    fvgs(m15, 60).slice(-3).forEach(function(g){ add('FVG 15 Min ' + (g.dir > 0 ? 'bullisch' : 'bärisch'), (g.lo + g.hi) / 2, g.dir > 0 ? 'fvgU' : 'fvgD'); out[out.length - 1].lo = g.lo; out[out.length - 1].hi = g.hi; });
  }
  if (h1 && h1.length > 10){
    var st = structure(h1, 2), sw = st.swings;
    if (sw.hi.length) add('Swing-Hoch 1 Std', sw.hi[sw.hi.length - 1].p, 'swing');
    if (sw.lo.length) add('Swing-Tief 1 Std', sw.lo[sw.lo.length - 1].p, 'swing');
    fvgs(h1, 48).slice(-2).forEach(function(g){ add('FVG 1 Std ' + (g.dir > 0 ? 'bullisch' : 'bärisch'), (g.lo + g.hi) / 2, g.dir > 0 ? 'fvgU' : 'fvgD'); out[out.length - 1].lo = g.lo; out[out.length - 1].hi = g.hi; });
  }
  // doppelte Marken (gleicher Preis) zusammenfassen
  out.sort(function(a, b){ return b.p - a.p; });
  var tol = Math.pow(10, -(dec == null ? 5 : dec)) * 0.5, res = [];
  out.forEach(function(x){ var y = res[res.length - 1]; if (y && Math.abs(y.p - x.p) <= tol){ y.name += ' · ' + x.name; } else res.push(x); });
  return res;
}
// ---- Gebuendeltes Risiko: worauf setzt ein Trade? (+1 = steigt, -1 = faellt)
var EXPO_NAMES = { USD: 'den Dollar', EUR: 'den Euro', GBP: 'das Pfund', JPY: 'den Yen', RISK: 'steigende Aktien', XAU: 'Edelmetalle', OIL: 'Öl' };
function exposure(instr, dir){
  var e = {};
  if (!instr) return e;
  if (instr.type === 'fx'){ e[instr.ccy[0]] = dir; e[instr.ccy[1]] = -dir; }
  else if (instr.type === 'cmd'){ e[instr.k === 'WTI' ? 'OIL' : 'XAU'] = dir; e.USD = -dir; }
  else e.RISK = dir;
  return e;
}
function overlap(exp, open){
  var out = [];
  (open || []).forEach(function(t){
    var ex = exposure(instrumentByKey(t.instr), t.dir);
    Object.keys(exp).forEach(function(k){ if (ex[k] && ex[k] === exp[k]) out.push({ name: t.name || t.instr, what: (exp[k] > 0 ? 'steigende' : 'fallende') + ' ' + ({ USD: 'Dollar', EUR: 'Euro', GBP: 'Pfund', JPY: 'Yen', RISK: 'Aktien', XAU: 'Edelmetalle', OIL: 'Ölpreise' }[k] || k), key: k }); });
  });
  return out;
}

// ---- Schnelle Berlin-Zeit fuer viele Kerzen (Sommerzeit: letzter Sonntag Maerz bis letzter Sonntag Oktober, 01:00 UTC)
function lastSunUTC(y, m){ var d = new Date(Date.UTC(y, m + 1, 0, 1)); d.setUTCDate(d.getUTCDate() - d.getUTCDay()); return d.getTime(); }
var _dstCache = {};
function berlinFast(ms){
  var y = new Date(ms).getUTCFullYear(), c = _dstCache[y] || (_dstCache[y] = [lastSunUTC(y, 2), lastSunUTC(y, 9)]);
  var off = ms >= c[0] && ms < c[1] ? 2 : 1, d = new Date(ms + off * 3600e3);
  var key = d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
  return { key: key, min: d.getUTCHours() * 60 + d.getUTCMinutes(), wd: d.getUTCDay() };
}
// Hauptzeiten je Markt (Minuten Berlin)
function killzones(instr){
  var z = (instr && instr.zone) || 'eu';
  if (z === 'usstock') return [[930, 1050]];
  if (instr && instr.type === 'stock') return [[540, 690], [870, 1020]];
  return [[480, 660], [870, 1020]];
}
// Tagestendenz aus Tageskerzen: Schluss ueber/unter EMA 50 (nur Tage vor dem Stichtag)
// Marktumfeld zum Handelstag (Schlusskurse des Vortags): VIX-Niveau und ob der Dollar-Index die Richtung stuetzt
function usdSign(instr){ if (!instr || instr.type === 'idx' || instr.type === 'stock') return 0; if (instr.ccy[0] === 'USD' && instr.ccy.length > 1) return 1; return instr.quote === 'USD' || (instr.ccy.length === 1 && instr.ccy[0] === 'USD') ? -1 : 0; }
function marketContext(dayKey, instr, dir, vix, dxy){
  var out = {}, last = function(d){ var v = null; if (!d) return v; for (var i = 0; i < d.length; i++){ if (berlinFast(d[i].t + 12 * 3600e3).key >= dayKey) break; v = d[i].c; } return v; };
  var v = last(vix); if (v != null){ out.vix = v; out.vixLo = v < 20; }
  var us = usdSign(instr);
  if (us && dxy){ var b = biasAt(dxy, dayKey); if (b) out.usdOk = b * us === dir; }
  return out;
}
function biasAt(d1, dayKey){
  if (!d1 || d1.length < 60) return 0;
  var cl = [], i;
  for (i = 0; i < d1.length; i++){ if (berlinFast(d1[i].t + 12 * 3600e3).key >= dayKey) break; cl.push(d1[i].c); }
  if (cl.length < 55) return 0;
  var e = ema(cl, 50); return cl[cl.length - 1] > e[e.length - 1] ? 1 : -1;
}
// Typische Kosten (Spread des Knock-outs) in Kurspunkten
function costOf(instr, px){
  var c = { EURUSD: 0.0001, GBPUSD: 0.00015, USDJPY: 0.015, XAUUSD: 0.5, XAGUSD: 0.03, WTI: 0.04, DAX: 3, NDX: 4, SPX: 1, DJI: 4, AUDUSD: 0.00012, USDCAD: 0.00015, USDCHF: 0.00015, NZDUSD: 0.00015, EURJPY: 0.02, GBPJPY: 0.03, EURGBP: 0.0001, BRENT: 0.04, COPPER: 0.002 }[instr.k];
  return c != null ? c : px * 0.0006;
}

// ---- Setup-Scanner: Liquidity Sweep (Asien/Vortag) in der Hauptzeit -> CHoCH auf 15 Min -> Einstieg im neuen FVG
// c = 15-Min-Kerzen, opt = { instr, d1, from (Index ab dem gesucht wird) }
function scanSetups(c, opt){
  opt = opt || {};
  var instr = opt.instr, kz = killzones(instr), out = [], n = c.length, bar = opt.bar || 15 * 60e3, win = Math.max(4, Math.round(3 * 3600e3 / bar));
  if (n < 40) return out;
  var bp = c.map(function(x){ return berlinFast(x.t); });
  // Tageswerte vorbereiten
  var days = {}, order = [];
  for (var i = 0; i < n; i++){
    var k = bp[i].key, d = days[k];
    if (!d){ d = days[k] = { hi: -Infinity, lo: Infinity, ahi: -Infinity, alo: Infinity, lhi: -Infinity, llo: Infinity, wd: bp[i].wd, first: i, wk: Math.floor((Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)) / 864e5 + 3) / 7) }; order.push(k); }
    if (c[i].h > d.hi) d.hi = c[i].h; if (c[i].l < d.lo) d.lo = c[i].l;
    if (bp[i].min < 480){ if (c[i].h > d.ahi) d.ahi = c[i].h; if (c[i].l < d.alo) d.alo = c[i].l; }
    if (bp[i].min >= 480 && bp[i].min < 720){ if (c[i].h > d.lhi) d.lhi = c[i].h; if (c[i].l < d.llo) d.llo = c[i].l; }
  }
  var prevOf = {}, last = null, weeks = {};
  order.forEach(function(k){ prevOf[k] = last; if (days[k].wd !== 0 && days[k].wd !== 6) last = k; var w = weeks[days[k].wk] || (weeks[days[k].wk] = { hi: -Infinity, lo: Infinity }); w.hi = Math.max(w.hi, days[k].hi); w.lo = Math.min(w.lo, days[k].lo); });
  var biasCache = {};
  var a14 = [], trs = 0;
  for (i = 0; i < n; i++){ var tr = i ? Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)) : c[i].h - c[i].l; trs = i < 14 ? trs + tr : trs; a14.push(i < 13 ? null : (i === 13 ? (trs) / 14 : (a14[i - 1] * 13 + tr) / 14)); }
  var inKz = function(m){ return kz.some(function(z){ return m >= z[0] && m < z[1]; }); };
  var swept = {}, pending = [];
  var from = Math.max(20, opt.from || 0);
  for (i = 20; i < n; i++){
    var b = bp[i], day = b.key, pk = prevOf[day], dd = days[day], pd = pk && days[pk];
    // offene Kandidaten weiterfuehren (CHoCH und FVG suchen)
    pending = pending.filter(function(s){
      if (i - s.i > win || bp[i].key !== s.day) return false;
      if (s.dir > 0 ? c[i].l < s.ext - (a14[i] || 0) * 0.05 && !s.broke : c[i].h > s.ext + (a14[i] || 0) * 0.05 && !s.broke){ s.ext = s.dir > 0 ? Math.min(s.ext, c[i].l) : Math.max(s.ext, c[i].h); if (Math.abs(c[i].c - s.level) > (a14[i] || 0) * 0.8 && (c[i].c - s.level) * s.dir < 0) return false; }
      if (!s.broke && (c[i].c - s.ref) * s.dir > 0){ s.broke = i; }
      if (s.broke){
        // FVG in Richtung zwischen Sweep und jetzt
        // groesstes FVG der Verdraengung (Mini-Luecken unter 0,3 ATR zaehlen nicht)
        var g = null, minG = (a14[i] || 0) * 0.3;
        for (var j = Math.max(s.i + 2, s.broke - 3); j <= i; j++){
          var cand = null;
          if (s.dir > 0 && c[j].l > c[j - 2].h) cand = { lo: c[j - 2].h, hi: c[j].l, j: j };
          if (s.dir < 0 && c[j].h < c[j - 2].l) cand = { lo: c[j].h, hi: c[j - 2].l, j: j };
          if (cand && cand.hi - cand.lo >= minG && (!g || cand.hi - cand.lo > g.hi - g.lo)) g = cand;
        }
        if (g){
          var a = a14[i] || (g.hi - g.lo);
          // Stop-Puffer hinter dem Sweep (Standard 0,1 ATR; der SMC-Leitfaden empfiehlt 1,5 bis 2 ATR) und Mindest-CRV zum Liquiditaetsziel
          var sb = opt.stopBuf != null ? opt.stopBuf : 0.1, entry = (g.lo + g.hi) / 2, stop = s.ext - s.dir * a * sb, risk = (entry - stop) * s.dir;
          if (risk > a * 0.3 && risk < a * (4 + sb) && i >= from){
            var cands = s.dir > 0 ? [dd.ahi, pd && pd.hi, s.dayHi] : [dd.alo, pd && pd.lo, s.dayLo];
            var tgt = null;
            cands.filter(function(x){ return x && isFinite(x); }).map(function(x){ return { p: x, rr: (x - entry) * s.dir / risk }; }).filter(function(x){ return x.rr >= (opt.minRR || 2) && x.rr <= 6; }).sort(function(x, y){ return x.rr - y.rr; }).slice(0, 1).forEach(function(x){ tgt = x; });
            var target = tgt ? tgt.p : entry + s.dir * risk * 2.5;
            if (!biasCache[day]) biasCache[day] = biasAt(opt.d1, day) || 'x';
            var bias = biasCache[day] === 'x' ? 0 : biasCache[day];
            if (!(opt.needLiq && !tgt)) out.push({ k: instr && instr.k, type: 'sweep', i: i, t: c[i].t + bar, day: day, dir: s.dir, entry: entry, stop: stop, target: target, rr: (target - entry) * s.dir / risk, risk: risk,
              sweep: s.name, level: s.level, liqTarget: !!tgt, bias: bias, withBias: bias === s.dir, fvg: [g.lo, g.hi], expires: c[i].t + bar + 3 * 3600e3,
              gapAtr: (g.hi - g.lo) / a, depthAtr: Math.abs(s.ext - s.level) / a, session: s.min < 720 ? 'London' : 'New York', prevDay: /Vortag/.test(s.name) });
          }
          return false;
        }
        return i - s.broke < 3;
      }
      return true;
    });
    if (!inKz(b.min) || b.wd === 0 || b.wd === 6) continue;
    var lv = [];
    if (dd && isFinite(dd.alo) && b.min >= 480){ lv.push({ n: 'Asien-Tief', p: dd.alo, dir: 1 }, { n: 'Asien-Hoch', p: dd.ahi, dir: -1 }); }
    if (pd){ lv.push({ n: 'Vortagestief', p: pd.lo, dir: 1 }, { n: 'Vortageshoch', p: pd.hi, dir: -1 }); }
    // in der New Yorker Zeit: Hoch/Tief der Londoner Sitzung; immer: Vorwochenhoch/-tief
    if (dd && b.min >= 870 && isFinite(dd.llo)){ lv.push({ n: 'London-Tief', p: dd.llo, dir: 1 }, { n: 'London-Hoch', p: dd.lhi, dir: -1 }); }
    var pw = weeks[dd.wk - 1];
    if (pw && isFinite(pw.lo)){ lv.push({ n: 'Vorwochentief', p: pw.lo, dir: 1 }, { n: 'Vorwochenhoch', p: pw.hi, dir: -1 }); }
    // Tageshoch/-tief bis vor dieser Kerze
    var dHi = -Infinity, dLo = Infinity;
    for (var q = dd.first; q < i; q++){ if (c[q].h > dHi) dHi = c[q].h; if (c[q].l < dLo) dLo = c[q].l; }
    lv.forEach(function(L){
      var key = day + L.n;
      if (swept[key]) return;
      var pierced = L.dir > 0 ? c[i].l < L.p : c[i].h > L.p;
      var back = L.dir > 0 ? c[i].c > L.p : c[i].c < L.p;
      var prevPierce = L.dir > 0 ? c[i - 1].c < L.p && c[i - 1].l < L.p : c[i - 1].c > L.p && c[i - 1].h > L.p;
      if (!(pierced && back) && !(prevPierce && back)) return;
      swept[key] = 1;
      var lo = Math.min(c[i].l, c[i - 1].l), hi = Math.max(c[i].h, c[i - 1].h);
      // Referenz fuer den Strukturbruch: Extrem der letzten Kerzen vor dem Sweep
      var ref = L.dir > 0 ? -Infinity : Infinity;
      for (var r = Math.max(0, i - 5); r < i; r++) ref = L.dir > 0 ? Math.max(ref, c[r].h) : Math.min(ref, c[r].l);
      pending.push({ min: b.min, i: i, day: day, dir: L.dir, name: L.n, level: L.p, ext: L.dir > 0 ? lo : hi, ref: ref, broke: 0, dayHi: dHi, dayLo: dLo });
    });
  }
  return out;
}
// ---- Setup 2: Trend-Pullback. In der Hauptzeit bricht der Kurs mit Verdraengung ein Swing-Hoch (Long) bzw. -Tief (Short)
// in Richtung Tagestrend (BOS). Einstieg per Limit im FVG der Verdraengung, Stop hinter dem letzten Gegen-Swing.
function scanPullbacks(c, opt){
  opt = opt || {};
  var instr = opt.instr, kz = killzones(instr), out = [], n = c.length, bar = opt.bar || 3600e3, from = Math.max(30, opt.from || 0);
  if (n < 60) return out;
  var bp = c.map(function(x){ return berlinFast(x.t); }), inKz = function(m){ return kz.some(function(z){ return m >= z[0] && m < z[1]; }); };
  var a14 = [], trs = 0;
  for (var i = 0; i < n; i++){ var tr = i ? Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)) : c[i].h - c[i].l; trs = i < 14 ? trs + tr : trs; a14.push(i < 13 ? null : (i === 13 ? trs / 14 : (a14[i - 1] * 13 + tr) / 14)); }
  // Tageswerte fuer Ziele (Vortageshoch/-tief)
  var days = {}, order = [];
  for (i = 0; i < n; i++){ var k = bp[i].key, d = days[k]; if (!d){ d = days[k] = { hi: -Infinity, lo: Infinity, wd: bp[i].wd }; order.push(k); } if (c[i].h > d.hi) d.hi = c[i].h; if (c[i].l < d.lo) d.lo = c[i].l; }
  var prevOf = {}, last = null; order.forEach(function(k){ prevOf[k] = last; if (days[k].wd !== 0 && days[k].wd !== 6) last = k; });
  var sw = swings(c, 2), hiIdx = 0, loIdx = 0, refH = null, refL = null, biasCache = {}, used = {};
  var lastHi = function(j){ var r = null; for (var q = 0; q < sw.hi.length && sw.hi[q].i + 2 <= j; q++) r = sw.hi[q]; return r; };
  var lastLo = function(j){ var r = null; for (var q = 0; q < sw.lo.length && sw.lo[q].i + 2 <= j; q++) r = sw.lo[q]; return r; };
  for (i = 2; i < n; i++){
    while (hiIdx < sw.hi.length && sw.hi[hiIdx].i + 2 <= i){ refH = sw.hi[hiIdx]; hiIdx++; }
    while (loIdx < sw.lo.length && sw.lo[loIdx].i + 2 <= i){ refL = sw.lo[loIdx]; loIdx++; }
    var dir = 0;
    if (refH && c[i].c > refH.p && !used['h' + refH.i]){ dir = 1; used['h' + refH.i] = 1; }
    else if (refL && c[i].c < refL.p && !used['l' + refL.i]){ dir = -1; used['l' + refL.i] = 1; }
    if (!dir || i < from) continue;
    var b = bp[i]; if (!inKz(b.min) || b.wd === 0 || b.wd === 6) continue;
    var day = b.key;
    if (!biasCache[day]) biasCache[day] = biasAt(opt.d1, day) || 'x';
    var bias = biasCache[day] === 'x' ? 0 : biasCache[day];
    if (bias !== dir && !opt.any) continue;
    var a = a14[i]; if (!a) continue;
    var g = null;
    for (var j = Math.max(2, i - 2); j <= i; j++){
      var cand = null;
      if (dir > 0 && c[j].l > c[j - 2].h) cand = { lo: c[j - 2].h, hi: c[j].l };
      if (dir < 0 && c[j].h < c[j - 2].l) cand = { lo: c[j].h, hi: c[j - 2].l };
      if (cand && cand.hi - cand.lo >= a * 0.3 && (!g || cand.hi - cand.lo > g.hi - g.lo)) g = cand;
    }
    if (!g) continue;
    var opp = dir > 0 ? lastLo(i) : lastHi(i); if (!opp) continue;
    var entry = (g.lo + g.hi) / 2, stop = opp.p - dir * a * 0.1, risk = (entry - stop) * dir;
    if (!(risk > a * 0.3 && risk < a * 4)) continue;
    var pd = prevOf[day] && days[prevOf[day]], cands = [];
    if (pd) cands.push(dir > 0 ? pd.hi : pd.lo);
    for (var q = sw.hi.length - 1, m = 0; dir > 0 && q >= 0 && m < 6; q--) if (sw.hi[q].i + 2 <= i && sw.hi[q].i > i - 120){ cands.push(sw.hi[q].p); m++; }
    for (q = sw.lo.length - 1, m = 0; dir < 0 && q >= 0 && m < 6; q--) if (sw.lo[q].i + 2 <= i && sw.lo[q].i > i - 120){ cands.push(sw.lo[q].p); m++; }
    var tgt = cands.map(function(x){ return { p: x, rr: (x - entry) * dir / risk }; }).filter(function(x){ return x.rr >= 2 && x.rr <= 6; }).sort(function(x, y){ return x.rr - y.rr; })[0];
    var target = tgt ? tgt.p : entry + dir * risk * 2.5;
    out.push({ k: instr && instr.k, type: 'pullback', i: i, t: c[i].t + bar, day: day, dir: dir, entry: entry, stop: stop, target: target, rr: (target - entry) * dir / risk, risk: risk,
      sweep: 'Trend-Pullback', level: dir > 0 ? refH.p : refL.p, liqTarget: !!tgt, bias: bias, withBias: bias === dir, fvg: [g.lo, g.hi], expires: c[i].t + bar + 4 * 3600e3,
      gapAtr: (g.hi - g.lo) / a, depthAtr: 0, session: b.min < 720 ? 'London' : 'New York', prevDay: false });
  }
  return out;
}
// ================= Klassische Profi-Strategien (alle auf 1-Std-Kerzen, Ausstieg spaetestens zum Tagesende) =================
function atrSeries(c){ var a = [], trs = 0; for (var i = 0; i < c.length; i++){ var tr = i ? Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)) : c[i].h - c[i].l; trs = i < 14 ? trs + tr : trs; a.push(i < 13 ? null : (i === 13 ? trs / 14 : (a[i - 1] * 13 + tr) / 14)); } return a; }
function rsiSeries(c, n){ var out = [], g = 0, l = 0; for (var i = 0; i < c.length; i++){ if (!i){ out.push(null); continue; } var d = c[i].c - c[i - 1].c, up = Math.max(d, 0), dn = Math.max(-d, 0); if (i <= n){ g += up / n; l += dn / n; out.push(i < n ? null : (l === 0 ? 100 : 100 - 100 / (1 + g / l))); } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out.push(l === 0 ? 100 : 100 - 100 / (1 + g / l)); } } return out; }
function sessionMarket(instr){ return instr && (instr.type === 'stock' || instr.type === 'idx'); }
// Gemeinsame Vorbereitung: Berlin-Zeit, ATR, Tage, Tagestendenz
function prep(c, opt){
  var bp = c.map(function(x){ return berlinFast(x.t); }), a = atrSeries(c), days = {}, order = [];
  for (var i = 0; i < c.length; i++){ var k = bp[i].key, d = days[k]; if (!d){ d = days[k] = { first: i, last: i, hi: -Infinity, lo: Infinity, ahi: -Infinity, alo: Infinity, wd: bp[i].wd }; order.push(k); } d.last = i; if (c[i].h > d.hi) d.hi = c[i].h; if (c[i].l < d.lo) d.lo = c[i].l; if (bp[i].min < 480){ if (c[i].h > d.ahi) d.ahi = c[i].h; if (c[i].l < d.alo) d.alo = c[i].l; } }
  var prevOf = {}, last = null; order.forEach(function(k){ prevOf[k] = last; if (days[k].wd !== 0 && days[k].wd !== 6) last = k; });
  var bc = {}; var bias = function(day){ if (!bc[day]) bc[day] = biasAt(opt.d1, day) || 'x'; return bc[day] === 'x' ? 0 : bc[day]; };
  return { bp: bp, a: a, days: days, order: order, prevOf: prevOf, bias: bias, bar: opt.bar || 3600e3, from: Math.max(20, opt.from || 0) };
}
function endOfDay(P, c, i){ var d = P.days[P.bp[i].key]; return c[d.last].t + P.bar; }
function mk(P, instr, c, i, type, name, dir, mode, entry, stop, target, extra){
  var risk = (entry - stop) * dir; if (!(risk > 0)) return null;
  var day = P.bp[i].key, b = P.bias(day);
  return Object.assign({ k: instr && instr.k, type: type, i: i, t: c[i].t + P.bar, day: day, dir: dir, mode: mode, entry: entry, stop: stop, target: target, rr: (target - entry) * dir / risk, risk: risk,
    sweep: name, level: entry, liqTarget: false, bias: b, withBias: b === dir, fvg: null, expires: endOfDay(P, c, i), gapAtr: 0, depthAtr: 0, session: P.bp[i].min < 720 ? 'London' : 'New York', prevDay: false }, extra || {});
}
// 1) Opening Range Breakout (Toby Crabel): Spanne der ersten Handelsstunde, Kauf-/Verkaufsstopp knapp darueber/darunter,
//    Stop auf der anderen Seite der Spanne, Ziel 2R. Fuer Indizes und Aktien (Daten nur zur Boersenzeit).
function scanORB(c, opt){
  opt = opt || {}; var instr = opt.instr, out = []; if (!sessionMarket(instr) || c.length < 40) return out;
  var P = prep(c, opt);
  P.order.forEach(function(k){
    var d = P.days[k], i = d.first; if (i < P.from || d.wd === 0 || d.wd === 6 || i + 1 > d.last) return;
    var a = P.a[i]; if (!a) return;
    var hi = c[i].h, lo = c[i].l, rng = hi - lo, buf = a * 0.05;
    if (rng < a * 0.4 || rng > a * 3) return;
    [1, -1].forEach(function(dir){
      var e = dir > 0 ? hi + buf : lo - buf, st = dir > 0 ? lo - buf : hi + buf, r = Math.abs(e - st);
      var s = mk(P, instr, c, i, 'orb', 'Eröffnungsspanne', dir, 'stop', e, st, e + dir * r * 2, { oco: k }); if (s) out.push(s);
    });
  });
  return out;
}
// 2) London-Breakout: Asien-Spanne (0–8 Uhr), Stopp-Orders an Hoch und Tief ab 8 Uhr, Stop in der Mitte der Spanne, Ziel 2R, bis 12 Uhr.
function scanLBO(c, opt){
  opt = opt || {}; var instr = opt.instr, out = []; if (sessionMarket(instr) || c.length < 40) return out;
  var P = prep(c, opt);
  for (var i = P.from; i < c.length; i++){
    var b = P.bp[i]; if (b.min !== 480 || b.wd === 0 || b.wd === 6) continue;
    var d = P.days[b.key], a = P.a[i - 1]; if (!a || !isFinite(d.alo)) continue;
    var hi = d.ahi, lo = d.alo, rng = hi - lo, mid = (hi + lo) / 2;
    if (rng < a * 1 || rng > a * 6) continue;
    var j = i - 1; // Signal mit Schluss der letzten Asien-Kerze
    [1, -1].forEach(function(dir){
      var e = dir > 0 ? hi + a * 0.05 : lo - a * 0.05, r = Math.abs(e - mid);
      var s = mk(P, instr, c, j, 'lbo', 'Asien-Spanne', dir, 'stop', e, mid, e + dir * r * 2, { oco: b.key, expires: c[i].t + 4 * 3600e3 }); if (s) out.push(s);
    });
  }
  return out;
}
// 3) Donchian/Turtle-Ausbruch: Schluss ueber dem 20-Std-Hoch (bzw. unter dem Tief) in der Hauptzeit, Stop 2 ATR, Ziel 3 ATR.
function scanDonchian(c, opt){
  opt = opt || {}; var instr = opt.instr, out = [], kz = killzones(instr); if (c.length < 40) return out;
  var P = prep(c, opt), done = {};
  for (var i = Math.max(21, P.from); i < c.length; i++){
    var b = P.bp[i]; if (b.wd === 0 || b.wd === 6 || !kz.some(function(z){ return b.min >= z[0] && b.min < z[1]; })) continue;
    var a = P.a[i]; if (!a) continue;
    var hh = -Infinity, ll = Infinity; for (var q = i - 20; q < i; q++){ hh = Math.max(hh, c[q].h); ll = Math.min(ll, c[q].l); }
    var dir = c[i].c > hh ? 1 : (c[i].c < ll ? -1 : 0); if (!dir || done[b.key + dir]) continue; done[b.key + dir] = 1;
    var s = mk(P, instr, c, i, 'donch', '20-Std-Ausbruch', dir, 'market', c[i].c, c[i].c - dir * 2 * a, c[i].c + dir * 3 * a); if (s) out.push(s);
  }
  return out;
}
// 4) RSI-2 nach Larry Connors: im Tagestrend nach kurzem Ruecksetzer (RSI(2) unter 10 bzw. ueber 90) kaufen/verkaufen,
//    Ausstieg, sobald der Kurs ueber/unter dem 5er-Schnitt schliesst; Notstop 2 ATR.
function scanRSI2(c, opt){
  opt = opt || {}; var instr = opt.instr, out = [], kz = killzones(instr); if (c.length < 40) return out;
  var P = prep(c, opt), rs = rsiSeries(c, 2), done = {};
  for (var i = P.from; i < c.length; i++){
    var b = P.bp[i]; if (b.wd === 0 || b.wd === 6 || !kz.some(function(z){ return b.min >= z[0] && b.min < z[1]; })) continue;
    var a = P.a[i], r = rs[i]; if (!a || r == null) continue;
    var dir = r < 10 ? 1 : (r > 90 ? -1 : 0); if (!dir || done[b.key + dir]) continue;
    var bias = P.bias(b.key); if (bias !== dir && !opt.any) continue; done[b.key + dir] = 1;
    var s = mk(P, instr, c, i, 'rsi2', 'RSI-2-Rücksetzer', dir, 'market', c[i].c, c[i].c - dir * 2 * a, c[i].c + dir * 4 * a, { exit: 'sma5' }); if (s) out.push(s);
  }
  return out;
}
// 5) Gap-Fade: Indizes/Aktien eroeffnen mit Luecke zum Vortagesschluss; bleibt die Luecke in der ersten Stunde offen,
//    Handel Richtung Vortagesschluss (Ziel), Stop hinter dem Extrem der ersten Stunde.
function scanGap(c, opt){
  opt = opt || {}; var instr = opt.instr, out = []; if (!sessionMarket(instr) || c.length < 40) return out;
  var P = prep(c, opt);
  P.order.forEach(function(k){
    var d = P.days[k], i = d.first, pk = P.prevOf[k]; if (!pk || i < P.from || d.wd === 0 || d.wd === 6) return;
    var prevClose = c[P.days[pk].last].c, a = P.a[i - 1] || P.a[i]; if (!a) return;
    var gap = c[i].o - prevClose, dir = gap > 0 ? -1 : 1;
    if (Math.abs(gap) < a * 1 || Math.abs(gap) > a * 5) return;
    if ((c[i].c - prevClose) * -dir <= 0) return; // Luecke in der ersten Stunde schon zu
    var st = dir < 0 ? c[i].h + a * 0.1 : c[i].l - a * 0.1;
    var s = mk(P, instr, c, i, 'gap', 'Eröffnungslücke', dir, 'market', c[i].c, st, prevClose); if (s && s.rr >= 1) out.push(s);
  });
  return out;
}
// 6) NR7-Ausbruch: Der Vortag hatte die kleinste Spanne der letzten 7 Tage; Stopp-Orders an seinem Hoch und Tief,
//    Stop auf der anderen Seite, Ziel 2R.
function scanNR7(c, opt){ return scanNR7raw(c, opt).map(function(s){ s.type = 'nr7'; return s; }); }
function scanNR7raw(c, opt){
  opt = opt || {}; var instr = opt.instr, out = []; if (c.length < 40) return out;
  var P = prep(c, opt), td = P.order.filter(function(k){ var w = P.days[k].wd; return w !== 0 && w !== 6; });
  for (var x = 7; x < td.length; x++){
    var k = td[x], y = P.days[td[x - 1]], d = P.days[k], i = d.first; if (i < P.from) continue;
    var r = y.hi - y.lo, nr = true;
    for (var q = 2; q <= 7; q++){ var z = P.days[td[x - q]]; if (z.hi - z.lo <= r){ nr = false; break; } }
    if (!nr) continue;
    var a = P.a[i]; if (!a || r < a * 1) continue;
    var j = Math.max(0, i - 1);
    [1, -1].forEach(function(dir){
      var e = dir > 0 ? y.hi : y.lo, st = dir > 0 ? y.lo : y.hi;
      var s = mk(P, instr, c, j, 'nr7', 'NR7-Ausbruch', dir, 'stop', e, st, e + dir * r * 2, { oco: k, day: k, expires: c[d.last].t + P.bar }); if (s) out.push(s);
    });
  }
  return out;
}
// Top-down-Analyse: Wochen-/Tagestrend (Schluss ueber 20-Tage-Schnitt, dieser ueber 50-Tage-Schnitt), letztes Tagesbein in Trendrichtung,
// Ruecksetzer in die OTE-Zone (61,8-78,6 %) dieses Beins, dann Bruch der kleinen Struktur (CHoCH) in Trendrichtung -> Einstieg,
// Stop hinter dem Extrem des Ruecksetzers, Ziel das Hoch/Tief des Tagesbeins (Liquiditaet), mind. 2R.
function scanTopDown(c, opt){
  opt = opt || {}; var instr = opt.instr, out = [], kz = killzones(instr), d1 = opt.d1; if (c.length < 60 || !d1 || d1.length < 60) return out;
  var P = prep(c, opt), sw = swings(c, 2), legCache = {}, done = {}, touch = {};
  var leg = function(day){
    if (legCache[day] !== undefined) return legCache[day];
    var arr = [], q; for (q = 0; q < d1.length; q++){ if (berlinFast(d1[q].t + 12 * 3600e3).key >= day) break; arr.push(d1[q]); }
    var r = null, n = arr.length;
    if (n >= 60){
      var s20 = 0, s50 = 0; for (q = n - 20; q < n; q++) s20 += arr[q].c; for (q = n - 50; q < n; q++) s50 += arr[q].c; s20 /= 20; s50 /= 50;
      var last = arr[n - 1].c, dir = last > s20 && s20 > s50 ? 1 : (last < s20 && s20 < s50 ? -1 : 0);
      if (dir){
        var hiI = n - 20, loI = n - 20; for (q = n - 20; q < n; q++){ if (arr[q].h > arr[hiI].h) hiI = q; if (arr[q].l < arr[loI].l) loI = q; }
        var hi = arr[hiI].h, lo = arr[loI].l, rng = hi - lo;
        if (rng > 0 && (dir > 0 ? loI < hiI : hiI < loI)) r = { dir: dir, hi: hi, lo: lo, z1: dir > 0 ? hi - rng * 0.786 : lo + rng * 0.618, z2: dir > 0 ? hi - rng * 0.618 : lo + rng * 0.786 };
      }
    }
    return (legCache[day] = r);
  };
  var hiIdx = 0, loIdx = 0, refH = null, refL = null;
  for (var i = 2; i < c.length; i++){
    while (hiIdx < sw.hi.length && sw.hi[hiIdx].i + 2 <= i){ refH = sw.hi[hiIdx]; hiIdx++; }
    while (loIdx < sw.lo.length && sw.lo[loIdx].i + 2 <= i){ refL = sw.lo[loIdx]; loIdx++; }
    var b = P.bp[i]; if (b.wd === 0 || b.wd === 6) continue;
    var L = leg(b.key); if (!L) continue;
    var x = c[i], T = touch[b.key], zw = L.z2 - L.z1;
    var inZone = L.dir > 0 ? (x.l <= L.z2 && x.l >= L.z1 - zw) : (x.h >= L.z1 && x.h <= L.z2 + zw);
    if (inZone && !T) T = touch[b.key] = { i: i, ext: L.dir > 0 ? x.l : x.h };
    if (!T) continue;
    T.ext = L.dir > 0 ? Math.min(T.ext, x.l) : Math.max(T.ext, x.h);
    if (i <= T.i || done[b.key] || i < P.from) continue;
    if (!kz.some(function(z){ return b.min >= z[0] && b.min < z[1]; })) continue;
    var ref = L.dir > 0 ? refH : refL; if (!ref || ref.i < T.i - 12) continue;
    if (!((x.c - ref.p) * L.dir > 0)) continue;
    var a = P.a[i]; if (!a) continue;
    var entry = x.c, stop = T.ext - L.dir * a * 0.1, risk = (entry - stop) * L.dir;
    if (!(risk > a * 0.2 && risk < a * 5)) continue;
    var tg = L.dir > 0 ? L.hi : L.lo, rr = (tg - entry) * L.dir / risk; if (rr < 2) continue;
    done[b.key] = 1;
    var s = mk(P, instr, c, i, 'topdown', 'Top-down: Tagestrend, OTE-Zone, Strukturbruch', L.dir, 'market', entry, stop, rr <= 6 ? tg : entry + L.dir * risk * 6, { liqTarget: rr <= 6, level: ref.p, ote: [L.z1, L.z2] });
    if (s) out.push(s);
  }
  return out;
}
// Elliott Welle 3 (Prechter/Frost + Fibonacci + RSI, hybrider Regel-Ansatz):
// 1) Welle 1 = abgeschlossener Impuls (grosser Zickzack-Schenkel, moeglichst 5-teilig: steigende Hochs und Tiefs im kleinen Zickzack)
// 2) Welle 2 korrigiert in 50-78,6 % von Welle 1, ohne den Start von Welle 1 zu unterschreiten
// 3) Ausloeser: Umkehrkerze (Schluss ueber dem Vorkerzen-Hoch) oder Bruch des letzten kleinen Hochs in Welle 2; RSI dreht aus Tiefzone als Zusatz
// 4) Stop knapp unter dem Start von Welle 1, Ziel 161,8 % von Welle 1 ab dem Tief von Welle 2. Keine eindeutige Zaehlung = kein Trade.
function causalZZ(c, a, mult){
  var piv = [], trend = 0, hi = { i: 0, p: c[0].h }, lo = { i: 0, p: c[0].l };
  for (var i = 1; i < c.length; i++){
    var th = (a[i] || (c[i].h - c[i].l)) * mult;
    if (trend >= 0 && c[i].h > hi.p) hi = { i: i, p: c[i].h };
    if (trend <= 0 && c[i].l < lo.p) lo = { i: i, p: c[i].l };
    if (trend >= 0 && hi.i < i && hi.p - c[i].l >= th){ piv.push({ i: hi.i, p: hi.p, type: 'H', ci: i }); trend = -1; lo = { i: i, p: c[i].l }; }
    else if (trend <= 0 && lo.i < i && c[i].h - lo.p >= th){ piv.push({ i: lo.i, p: lo.p, type: 'L', ci: i }); trend = 1; hi = { i: i, p: c[i].h }; }
  }
  return piv;
}
function scanWave3(c, opt){
  opt = opt || {}; var instr = opt.instr, out = [], kz = killzones(instr); if (c.length < 80) return out;
  var P = prep(c, opt), a = atrSeries(c), rs = rsiSeries(c, 14), big = causalZZ(c, a, 2.0), small = causalZZ(c, a, 0.8), used = {};
  for (var i = 30; i < c.length; i++){
    if (i < P.from) continue;
    var b = P.bp[i]; if (b.wd === 0 || b.wd === 6 || !kz.some(function(z){ return b.min >= z[0] && b.min < z[1]; })) continue;
    // letzte zwei bis Kerze i bestaetigte grosse Pivots: Start (S) und Ende (E) von Welle 1
    var k = -1; for (var q = big.length - 1; q >= 0; q--) if (big[q].ci <= i){ k = q; break; }
    if (k < 1) continue;
    var E = big[k], S = big[k - 1], dir = E.type === 'H' ? 1 : -1, len = (E.p - S.p) * dir; if (!(len > 0) || used[E.i]) continue;
    var at = a[i]; if (!at || len < 3 * at) continue;
    // Welle 2: Extrem seit dem Ende von Welle 1 bis jetzt
    var w2 = E.p, w2i = E.i; for (q = E.i + 1; q <= i; q++){ var v = dir > 0 ? c[q].l : c[q].h; if ((v - w2) * dir < 0){ w2 = v; w2i = q; } }
    var depth = (E.p - w2) * dir / len; if (depth < 0.5 || depth >= 1) continue;
    if (depth > 0.786){ used[E.i] = 1; continue; }                       // zu tief: Zaehlung unsicher, auslassen
    var now = (E.p - c[i].c) * dir / len; if (now < 0.3 || i === w2i) continue;   // schon zu weit gelaufen bzw. Tief noch in dieser Kerze
    // 5-teiliger Impuls? kleine Pivots zwischen S und E: steigende Hochs und Tiefs (Long)
    var sp = small.filter(function(x){ return x.i > S.i && x.i < E.i && x.ci <= i; }), hs = sp.filter(function(x){ return x.type === (dir > 0 ? 'H' : 'L'); }), ls = sp.filter(function(x){ return x.type === (dir > 0 ? 'L' : 'H'); });
    var mono = function(arr){ for (var z = 1; z < arr.length; z++) if ((arr[z].p - arr[z - 1].p) * dir <= 0) return false; return true; };
    var five = hs.length >= 2 && ls.length >= 2 && mono(hs) && mono(ls);
    // Ausloeser
    var candle = (c[i].c - c[i - 1][dir > 0 ? 'h' : 'l']) * dir > 0 && (c[i].c - c[i].o) * dir > 0;
    var minor = small.filter(function(x){ return x.i > E.i && x.i < i && x.ci <= i && x.type === (dir > 0 ? 'H' : 'L'); }).pop();
    var line = minor && (c[i].c - minor.p) * dir > 0 && (c[i - 1].c - minor.p) * dir <= 0;
    if (!candle && !line) continue;
    var rmin = null; for (q = E.i; q <= i; q++) if (rs[q] != null) rmin = rmin == null ? rs[q] : (dir > 0 ? Math.min(rmin, rs[q]) : Math.max(rmin, rs[q]));
    var rsiOk = rs[i] != null && rs[i - 1] != null && (rs[i] - rs[i - 1]) * dir > 0 && rmin != null && (dir > 0 ? rmin < 40 : rmin > 60);
    var entry = c[i].c, stop = S.p - dir * 0.1 * at, target = w2 + dir * 1.618 * len, risk = (entry - stop) * dir; if (!(risk > 0)) continue;
    var rr = (target - entry) * dir / risk; if (rr < 1.5) continue;
    used[E.i] = 1;
    var sg = mk(P, instr, c, i, 'wave3', 'Elliott Welle 3 (' + (five ? '5-teilige Welle 1, ' : '') + 'Welle 2 bei ' + String(Math.round(depth * 1000) / 10).replace('.', ',') + ' %' + (rsiOk ? ', RSI dreht' : '') + ')', dir, 'market', entry, stop, target,
      { liqTarget: false, level: E.p, w3: { s: S.p, e: E.p, w2: w2, depth: depth, five: five, rsiOk: rsiOk, trig: line ? 'Linie' : 'Kerze', t1: w2 + dir * len, t2: target } });
    if (sg) out.push(sg);
  }
  return out;
}
// Multi-Timeframe-SMC (Konfluenz-Modell): 4H-Struktur (letzter Break of Structure) gibt die Richtung vor ->
// Liquidity Sweep eines 4H-Swing-Tiefs/-Hochs oder des Vortagestiefs/-hochs (Docht durch, Schluss zurueck) ->
// CHoCH auf der kleinen Zeitebene (Schluss ueber dem letzten Zwischenhoch, innerhalb von 24 Kerzen) ->
// Limit-Einstieg im Ruecksetzer: Mitte der FVG des Impulses (sonst Order Block) in der Discount-Zone (unter 50 % des Impulses),
// Stop knapp hinter dem Sweep-Extrem, Ziel die naechste unberuehrte Liquiditaet (4H-Swing, Vortageshoch/-tief), CRV mind. 2.
function h4Of(src){
  var out = [], cur = null, ck = null;
  src.forEach(function(x){ var k = Math.floor(x.t / 14400e3); if (k !== ck){ if (cur) out.push(cur); cur = { t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, endT: (k + 1) * 14400e3 }; ck = k; } else { cur.h = Math.max(cur.h, x.h); cur.l = Math.min(cur.l, x.l); cur.c = x.c; } });
  if (cur) out.push(cur); return out;
}
// 4H-Struktur: Richtung nach dem letzten Bruch eines bestaetigten Swings (BOS), je abgeschlossener 4H-Kerze
function h4Structure(h4){
  var s4 = swings(h4, 2), dirAt = [], dir = 0, hiI = 0, loI = 0, refH = null, refL = null;
  for (var j = 0; j < h4.length; j++){
    while (hiI < s4.hi.length && s4.hi[hiI].i + 2 <= j){ refH = s4.hi[hiI]; hiI++; }
    while (loI < s4.lo.length && s4.lo[loI].i + 2 <= j){ refL = s4.lo[loI]; loI++; }
    if (refH && h4[j].c > refH.p) dir = 1; else if (refL && h4[j].c < refL.p) dir = -1;
    dirAt.push(dir);
  }
  return { dirAt: dirAt, sw: s4 };
}
function scanSMC(c, opt){
  opt = opt || {}; var instr = opt.instr, out = [], kz = killzones(instr); if (c.length < 200) return out;
  var P = prep(c, opt), a = P.a, bar = P.bar, sl = swings(c, 2);
  var h4 = h4Of(opt.h1 && opt.h1.length > 100 ? opt.h1 : c), H = h4Structure(h4), n4 = 0;
  var S = { 1: null, '-1': null }, swept = {}, hiI = 0, loI = 0, minorH = null, minorL = null;
  for (var i = 2; i < c.length; i++){
    var T = c[i].t + bar; while (n4 < h4.length && h4[n4].endT <= T) n4++;
    while (hiI < sl.hi.length && sl.hi[hiI].i + 2 <= i){ minorH = sl.hi[hiI]; hiI++; }
    while (loI < sl.lo.length && sl.lo[loI].i + 2 <= i){ minorL = sl.lo[loI]; loI++; }
    if (n4 < 10) continue;
    var dir = H.dirAt[n4 - 1]; if (!dir) continue;
    var b = P.bp[i], x = c[i], at = a[i]; if (!at || b.wd === 0 || b.wd === 6) continue;
    var pd = P.prevOf[b.key] && P.days[P.prevOf[b.key]];
    // Liquiditaet: bestaetigte 4H-Swings (letzte 6) und Vortageshoch/-tief
    var lv4 = (dir > 0 ? H.sw.lo : H.sw.hi).filter(function(p){ return p.i + 2 < n4; }).slice(-6).map(function(p){ return p.p; });
    if (pd) lv4.push(dir > 0 ? pd.lo : pd.hi);
    var st = S[dir];
    if (st && (i - st.i > 24 || st.done)) st = S[dir] = null;
    if (!st){
      var hit = lv4.filter(function(lv){ return dir > 0 ? (x.l < lv && x.c > lv) : (x.h > lv && x.c < lv); }).sort(function(p, q){ return (q - p) * dir; })[0];
      var mref = dir > 0 ? minorH : minorL;
      if (hit != null && mref && !swept[dir + ':' + hit] && i >= P.from){ swept[dir + ':' + hit] = 1; S[dir] = { i: i, lv: hit, ext: dir > 0 ? x.l : x.h, extI: i, mref: mref.p }; }
      continue;
    }
    if ((dir > 0 ? x.l < st.ext : x.h > st.ext)){ st.ext = dir > 0 ? x.l : x.h; st.extI = i; }
    if (!((x.c - st.mref) * dir > 0)) continue;                       // noch kein CHoCH
    st.done = true;
    if (!kz.some(function(z){ return b.min >= z[0] && b.min < z[1]; })) continue;
    var hi = -Infinity, lo = Infinity; for (var q = st.extI; q <= i; q++){ hi = Math.max(hi, c[q].h); lo = Math.min(lo, c[q].l); }
    var leg = hi - lo; if (!(leg > 0)) continue;
    var half = dir > 0 ? lo + leg * 0.5 : hi - leg * 0.5, zone = null, kind = null;
    for (q = i; q >= st.extI + 2 && !zone; q--){
      var g = dir > 0 ? (c[q].l > c[q - 2].h ? { lo: c[q - 2].h, hi: c[q].l } : null) : (c[q].h < c[q - 2].l ? { lo: c[q].h, hi: c[q - 2].l } : null);
      if (g && (g.lo + g.hi) / 2 * dir <= half * dir && g.hi - g.lo >= at * 0.1){ zone = g; kind = 'FVG'; }
    }
    // Order Block: letzte Gegenkerze am Sweep-Extrem bzw. direkt davor (Ursprung des Impulses)
    if (!zone){ for (q = st.extI; q >= Math.max(1, st.extI - 3); q--){ if ((c[q].c - c[q].o) * dir < 0){ var ob = { lo: Math.min(c[q].o, c[q].c), hi: Math.max(c[q].o, c[q].c) }; if ((dir > 0 ? ob.hi : ob.lo) * dir <= half * dir){ zone = ob; kind = 'Order Block'; } break; } } }
    if (!zone) continue;
    var entry = kind === 'FVG' ? (zone.lo + zone.hi) / 2 : (dir > 0 ? zone.hi : zone.lo), stop = st.ext - dir * at * 0.1, risk = (entry - stop) * dir;
    if (!(risk > at * 0.15 && risk < at * 6)) continue;
    var tl = (dir > 0 ? H.sw.hi : H.sw.lo).filter(function(p){ return p.i + 2 < n4; }).map(function(p){ return p.p; });
    if (pd) tl.push(dir > 0 ? pd.hi : pd.lo);
    var tg = tl.map(function(p){ return { p: p, rr: (p - entry) * dir / risk }; }).filter(function(o){ return o.rr >= 2 && o.rr <= 8; }).sort(function(o1, o2){ return o1.rr - o2.rr; })[0];
    if (!tg) continue;
    var sb = (b.min >= 540 && b.min < 600) || (b.min >= 960 && b.min < 1020) || (b.min >= 1200 && b.min < 1260);
    var sg = mk(P, instr, c, i, 'smcmtf', '4H-Trend, Sweep, CHoCH, Einstieg in ' + kind, dir, 'limit', entry, stop, tg.p,
      { liqTarget: true, level: st.lv, fvg: [zone.lo, zone.hi], expires: Math.min(endOfDay(P, c, i), c[i].t + bar + 4 * 3600e3), smc: { sweep: st.lv, ext: st.ext, kind: kind, sb: sb, depth: (dir > 0 ? hi - entry : entry - lo) / leg, h4: dir } });
    if (sg){ sg.withBias = true; out.push(sg); }
  }
  return out;
}
var SETUPS = {
  sweep: { name: 'Liquidity Sweep', fn: function(c, o){ return scanSetups(c, o); } },
  pullback: { name: 'Trend-Pullback', fn: function(c, o){ return scanPullbacks(c, o); } },
  topdown: { name: 'Top-down (Tag → OTE → Struktur)', fn: scanTopDown },
  smcmtf: { name: 'SMC 4H-Trend + Sweep + CHoCH + FVG/OB', fn: scanSMC },
  wave3: { name: 'Elliott Welle 3', fn: scanWave3 },
  wave3s: { name: 'Elliott Welle 3 (bis Ziel halten, max. 5 Tage)', fn: function(c, o){ return scanWave3(c, o).map(function(g){ g.type = 'wave3s'; g.days = 5; return g; }); } },
  orb: { name: 'Opening Range Breakout', fn: scanORB },
  lbo: { name: 'London-Breakout', fn: scanLBO },
  donch: { name: 'Donchian-Ausbruch', fn: scanDonchian },
  rsi2: { name: 'RSI-2 (Connors)', fn: scanRSI2 },
  bb: { name: 'Bollinger-Rücksetzer', fn: scanBB },
  gap: { name: 'Gap-Fade', fn: scanGap },
  nr7: { name: 'NR7-Ausbruch', fn: scanNR7 },
  nr7r1: { name: 'NR7-Ausbruch (Ziel 1 R)', fn: function(c, o){ return scanNR7(c, o).map(function(s){ s.type = 'nr7r1'; s.target = s.entry + s.dir * s.risk; s.rr = 1; return s; }); } }
};
function setupName(type){ return ({ orbplay: 'ORB Stocks in Play', rsi2d: 'RSI-2 Swing' })[type] || (SETUPS[type || 'sweep'] || {}).name || type; }
function scanAll(c, opt){ var out = []; Object.keys(SETUPS).forEach(function(k){ var o = Object.assign({}, opt, { any: true }); out = out.concat(SETUPS[k].fn(c, o).map(function(s){ s.type = s.type || 'sweep'; return s; })); }); return out; }
// ================= Strategien aus der Forschung =================
// Bollinger-Ruecksetzer (Mean Reversion intraday): im Tagestrend schliesst eine 1-Std-Kerze unter dem unteren Band (20, 2),
// Kauf zur naechsten Kerze, Ausstieg sobald ueber dem Mittelband (20er-Schnitt), Notstop 2 ATR, spaetestens Tagesende.
function scanBB(c, opt){
  opt = opt || {}; var instr = opt.instr, out = [], kz = killzones(instr); if (c.length < 40) return out;
  var P = prep(c, opt), done = {};
  for (var i = Math.max(20, P.from); i < c.length; i++){
    var b = P.bp[i]; if (b.wd === 0 || b.wd === 6 || !kz.some(function(z){ return b.min >= z[0] && b.min < z[1]; })) continue;
    var m = 0, v = 0, q; for (q = i - 19; q <= i; q++) m += c[q].c; m /= 20; for (q = i - 19; q <= i; q++) v += (c[q].c - m) * (c[q].c - m); var sd = Math.sqrt(v / 20), a = P.a[i];
    if (!a || !sd) continue;
    var dir = c[i].c < m - 2 * sd ? 1 : (c[i].c > m + 2 * sd ? -1 : 0); if (!dir || done[b.key + dir]) continue;
    if (P.bias(b.key) !== dir && !opt.any) continue; done[b.key + dir] = 1;
    var s = mk(P, instr, c, i, 'bb', 'Bollinger-Band', dir, 'market', c[i].c, c[i].c - dir * 2 * a, c[i].c + dir * 4 * a, { exit: 'sma20' }); if (s) out.push(s);
  }
  return out;
}
// ORB "Stocks in Play" (Zarattini/Aziz/Barbon): 5-Min-Eroeffnungskerze; Richtung = Farbe der Kerze; Stopp-Order am Hoch (bzw. Tief),
// Stop 10 % der 14-Tage-ATR, kein Ziel, Schluss zum Handelsende. Nur Aktien mit hohem relativem Volumen in der ersten Kerze.
function orbPlayDay(m5, d1, day, opt){
  opt = opt || {};
  var bars = m5.filter(function(x){ return berlinFast(x.t).key === day; }); if (bars.length < 3) return null;
  var f = bars[0], prev = {}, firsts = [];
  m5.forEach(function(x){ var k = berlinFast(x.t).key; if (k < day && !prev[k]){ prev[k] = 1; firsts.push(x.v); } });
  firsts = firsts.slice(-14); if (firsts.length < 5) return null;
  var avg = firsts.reduce(function(a, b){ return a + b; }, 0) / firsts.length; if (!(avg > 0)) return null;
  var dd = d1.filter(function(x){ return berlinFast(x.t + 12 * 3600e3).key < day; }).slice(-15); if (dd.length < 15) return null;
  var tr = 0; for (var k = 1; k < dd.length; k++) tr += Math.max(dd[k].h - dd[k].l, Math.abs(dd[k].h - dd[k - 1].c), Math.abs(dd[k].l - dd[k - 1].c)); var atrD = tr / 14;
  var dir = f.c > f.o ? 1 : (f.c < f.o ? -1 : 0); if (!dir || f.c < 5 || atrD < 0.5) return null;
  var e = dir > 0 ? f.h : f.l, st = e - dir * 0.1 * atrD;
  return { type: 'orbplay', i: m5.indexOf(f), t: f.t + 5 * 60e3, day: day, dir: dir, mode: 'stop', entry: e, stop: st, target: e + dir * 0.1 * atrD * 100, risk: 0.1 * atrD, rr: 0, rvol: f.v / avg, atrD: atrD,
    expires: bars[bars.length - 1].t + 5 * 60e3, sweep: 'Eröffnungskerze', liqTarget: false, withBias: false, session: 'New York' };
}
// Connors RSI-2 auf Tageskerzen: Kurs ueber dem 200-Tage-Schnitt und RSI(2) unter 10 -> Kauf zur Eroeffnung am naechsten Tag,
// Verkauf am Schluss des Tages, an dem der Kurs ueber dem 5-Tage-Schnitt schliesst. Short spiegelbildlich (unter SMA200, RSI(2) ueber 90).
// Notstop 3 Tages-ATR (fuer den Knock-out), hoechstens 10 Tage.
function rsi2DailySignals(d1, opt){
  opt = opt || {}; var out = [], rs = rsiSeries(d1, 2), a = atrSeries(d1);
  for (var i = 200; i < d1.length - 0; i++){
    var s200 = 0; for (var q = i - 199; q <= i; q++) s200 += d1[q].c; s200 /= 200;
    var dir = d1[i].c > s200 && rs[i] < 10 ? 1 : (d1[i].c < s200 && rs[i] > 90 ? -1 : 0);
    if (!dir || !a[i]) continue;
    out.push({ type: 'rsi2d', i: i, t: d1[i].t, day: berlinFast(d1[i].t + 12 * 3600e3).key, dir: dir, atr: a[i], close: d1[i].c, rsi: rs[i] });
  }
  return out;
}
function simDaily(sig, d1, cost){
  var i = sig.i + 1; if (i >= d1.length) return { filled: false, how: 'offen' };
  var e = d1[i].o, st = e - sig.dir * 3 * sig.atr, risk = 3 * sig.atr, r = null, how = '', mae = 0, mfe = 0;
  for (var k = i; k < d1.length && k <= i + 9; k++){
    var x = d1[k], adv = ((sig.dir > 0 ? x.l : x.h) - e) * sig.dir / risk, fav = ((sig.dir > 0 ? x.h : x.l) - e) * sig.dir / risk;
    mae = Math.min(mae, adv); mfe = Math.max(mfe, fav);
    if (adv <= -1){ r = -1; how = 'Stop'; break; }
    var s5 = 0; for (var q = k - 4; q <= k; q++) s5 += d1[q].c; s5 /= 5;
    if ((x.c - s5) * sig.dir > 0){ r = (x.c - e) * sig.dir / risk; how = '5-Tage-Schnitt'; break; }
    if (k === i + 9){ r = (x.c - e) * sig.dir / risk; how = '10 Tage'; break; }
  }
  if (r == null) return { filled: true, how: 'läuft', r: null, entry: e };
  return { filled: true, r: r - (cost || 0) * 2 / risk, how: how, entry: e, mae: Math.max(mae, -1), mfe: mfe, days: k - i + 1 };
}
// News-Fehlausbruch: Schockkerze (15 Min, Spanne ab 3 ATR) in der Handelszeit; kehrt der Kurs in den naechsten 2 Kerzen
// hinter den Eroeffnungskurs der Schockkerze zurueck (Fehlausbruch), Handel in Gegenrichtung zur Spitze; Stop hinter dem Extrem, Ziel 2R.
// Momentum-Variante: schliesst die naechste Kerze ueber dem Extrem der Spitze, Handel in Richtung der Spitze; Stop Mitte der Schockkerze, Ziel 2R.
function scanNews(c, opt){
  opt = opt || {}; var instr = opt.instr, out = []; if (c.length < 40) return out;
  var P = prep(c, Object.assign({}, opt, { bar: 15 * 60e3 })), done = {};
  for (var i = Math.max(20, P.from); i < c.length - 1; i++){
    var b = P.bp[i]; if (b.wd === 0 || b.wd === 6 || b.min < 480 || b.min > 20 * 60) continue;
    var a = P.a[i - 1]; if (!a) continue;
    var rg = c[i].h - c[i].l; if (rg < 3 * a) continue;
    if (opt.events && !opt.events.some(function(t){ return t >= c[i].t - 60e3 && t < c[i].t + 15 * 60e3; })) continue;
    if (done[b.key]) continue; done[b.key] = 1;
    var sDir = c[i].c >= c[i].o ? 1 : -1, ext = sDir > 0 ? c[i].h : c[i].l;
    for (var j = i + 1; j <= Math.min(i + 2, c.length - 1); j++){
      if ((c[j].c - c[i].o) * sDir < 0){ var sF = mk(P, instr, c, j, 'newsfade', 'Fehlausbruch nach News', -sDir, 'market', c[j].c, ext + sDir * 0.1 * a, 0, {}); if (sF){ sF.target = sF.entry - sDir * sF.risk * 2; sF.rr = 2; out.push(sF); } break; }
      if (j === i + 1 && (c[j].c - ext) * sDir > 0){ var mid = (c[i].h + c[i].l) / 2, sM = mk(P, instr, c, j, 'newsmom', 'Momentum nach News', sDir, 'market', c[j].c, mid, 0, {}); if (sM){ sM.target = sM.entry + sDir * sM.risk * 2; sM.rr = 2; out.push(sM); } break; }
    }
  }
  return out;
}
// ================= Smart Money, Elliott und Fibonacci automatisch =================
// Zickzack mit ATR-Schwelle: bestaetigte Wendepunkte + offener letzter Schenkel
function zigzag(c, mult){
  var a = atrSeries(c), piv = [], trend = 0, hi = { i: 0, p: c.length ? c[0].h : 0 }, lo = { i: 0, p: c.length ? c[0].l : 0 };
  for (var i = 1; i < c.length; i++){
    var th = (a[i] || (c[i].h - c[i].l)) * (mult || 2.5);
    if (trend >= 0 && c[i].h > hi.p) hi = { i: i, p: c[i].h };
    if (trend <= 0 && c[i].l < lo.p) lo = { i: i, p: c[i].l };
    if (trend >= 0 && hi.i < i && hi.p - c[i].l >= th){ piv.push({ i: hi.i, p: hi.p, type: 'H', t: c[hi.i].t }); trend = -1; lo = { i: i, p: c[i].l }; }
    else if (trend <= 0 && lo.i < i && c[i].h - lo.p >= th){ piv.push({ i: lo.i, p: lo.p, type: 'L', t: c[lo.i].t }); trend = 1; hi = { i: i, p: c[i].h }; }
  }
  var last = trend > 0 ? { i: hi.i, p: hi.p, type: 'H', open: true } : (trend < 0 ? { i: lo.i, p: lo.p, type: 'L', open: true } : null);
  if (last) last.t = c[last.i].t;
  return { piv: piv, last: last };
}
// Fibonacci des letzten abgeschlossenen Impulses (A -> B), Retracements, OTE und Ausdehnungen
function autoFib(c, zz){
  zz = zz || zigzag(c); var pv = zz.piv; if (pv.length < 1 || (pv.length < 2 && !zz.last)) return null;
  // Impuls = der letzte grosse Schenkel; ist der offene Schenkel nur ein Ruecksetzer (< 78,6 %), gilt der davor
  var A, B, prev = pv.length >= 2 ? Math.abs(pv[pv.length - 1].p - pv[pv.length - 2].p) : 0, open = zz.last ? Math.abs(zz.last.p - pv[pv.length - 1].p) : 0;
  if (zz.last && (pv.length < 2 || open >= prev * 0.786)){ A = pv[pv.length - 1]; B = zz.last; } else { A = pv[pv.length - 2]; B = pv[pv.length - 1]; }
  var leg = B.p - A.p, dir = leg > 0 ? 1 : -1;
  return { a: A, b: B, dir: dir, leg: Math.abs(leg),
    retr: [0.382, 0.5, 0.618, 0.705, 0.786].map(function(f){ return { f: f, p: B.p - leg * f }; }),
    ote: [Math.min(B.p - leg * 0.62, B.p - leg * 0.79), Math.max(B.p - leg * 0.62, B.p - leg * 0.79)],
    ext: [1.272, 1.618, 2].map(function(f){ return { f: f, p: A.p + leg * f }; }), eq: (A.p + B.p) / 2 };
}
// Elliott: laengste regelkonforme Zaehlung, die am juengsten Punkt endet (Welle 2 nie hinter Start, Welle 3 nie die kuerzeste, Welle 4 nicht im Bereich von Welle 1)
function autoElliott(c, zz){
  zz = zz || zigzag(c, 2); var pts = zz.piv.slice(-9); if (zz.last) pts.push(zz.last);
  var best = null;
  for (var s0 = 0; s0 < pts.length - 2; s0++){
    var P = pts.slice(s0), d = P[1].p > P[0].p ? 1 : -1, ok = 1;
    for (var k = 1; k < P.length && k <= 8; k++){
      var mv = (P[k].p - P[k - 1].p) * d, impulse = k <= 5 ? k % 2 === 1 : k === 7;
      if (impulse ? mv <= 0 : mv >= 0){ break; }
      if (k === 2 && (P[2].p - P[0].p) * d <= 0) break;
      if (k === 3){ var w1 = (P[1].p - P[0].p) * d, w3 = (P[3].p - P[2].p) * d; if ((P[3].p - P[1].p) * d <= 0) break; }
      if (k === 4 && (P[4].p - P[1].p) * d <= 0) break;
      if (k === 5){ var a1 = (P[1].p - P[0].p) * d, a3 = (P[3].p - P[2].p) * d, a5 = (P[5].p - P[4].p) * d; if (a3 < a1 && a3 < a5) break; }
      ok = k;
    }
    if (s0 + ok === pts.length - 1 && ok >= 2 && (!best || ok > best.n)) best = { start: s0, n: ok, d: d };
  }
  if (!best) return null;
  var P2 = pts.slice(best.start, best.start + best.n + 1), lastOpen = !!P2[P2.length - 1].open;
  var labels = P2.map(function(q, k){ return { i: q.i, p: q.p, t: q.t, l: k <= 5 ? String(k) : 'ABC'[k - 6], open: !!q.open }; }).slice(1);
  var n = best.n, phase, next;
  // n = Anzahl Wellen bis zum juengsten Punkt; ist der letzte Punkt offen, laeuft diese Welle noch
  var w = lastOpen ? n : n + 1;
  phase = w > 8 ? 'ABC-Korrektur abgeschlossen' : 'Welle ' + (w <= 5 ? w : 'ABC'[w - 6]) + (lastOpen ? ' läuft' : ' beginnt');
  next = w === 2 || w === 4 ? 'Korrektur. Danach ' + (w === 2 ? 'Welle 3, meist die stärkste' : 'Welle 5') + ' in Richtung ' + (best.d > 0 ? 'oben' : 'unten') + '.' : (w === 3 || w === 5 ? 'Impulswelle in Richtung ' + (best.d > 0 ? 'oben' : 'unten') + '.' : 'Nach fünf Wellen folgt meist eine ABC-Korrektur.');
  if (w === 6 || w === 8) next = 'Korrektur gegen den Impuls (Welle ' + (w === 6 ? 'A' : 'C') + ').'; if (w === 7) next = 'Gegenbewegung B, danach meist Welle C.'; if (w > 8) next = 'Nach der ABC-Korrektur beginnt oft ein neuer Impuls in Richtung ' + (best.d > 0 ? 'oben' : 'unten') + '.';
  return { dir: best.d, wave: w, phase: phase, next: next, labels: labels, impulseNow: (w === 3 || w === 5 || w === 7) ? best.d : ((w === 2 || w === 4 || w === 6 || w === 8) ? -best.d : (w > 8 ? best.d : 0)) };
}
// Order Blocks: letzte Gegenkerze vor einem Strukturbruch, noch nicht durchlaufen
function orderBlocks(c, maxN){
  var st = structure(c, 2), out = [];
  st.events.slice(-8).forEach(function(e){
    var d = e.dir, j;
    for (j = e.i - 1; j >= Math.max(0, e.i - 12); j--) if ((c[j].c - c[j].o) * d < 0) break;
    if (j < 0 || j < e.i - 12) return;
    var z = { i: j, lo: c[j].l, hi: c[j].h, dir: d, kind: e.kind, t: c[j].t }, broken = false;
    for (var q = e.i + 1; q < c.length; q++) if (d > 0 ? c[q].c < z.lo : c[q].c > z.hi){ broken = true; break; }
    if (!broken) out.push(z);
  });
  return out.slice(-(maxN || 3));
}
// Konfluenz eines Signals: Smart Money, Elliott und Fibonacci zusammen
function confluence(sig, c){
  if (!c || c.length < 40) return null;
  var a = atrSeries(c), at = a[c.length - 1] || (c[c.length - 1].h - c[c.length - 1].l);
  var zz = zigzag(c), fib = autoFib(c, zz), ew = autoElliott(c, zigzag(c, 2)), obs = orderBlocks(c, 4), d = sig.dir, e = sig.entry;
  var out = { items: [] }, add = function(k, ok, txt){ out[k] = !!ok; out.items.push({ k: k, ok: !!ok, txt: txt }); };
  var imp = fib && fib.dir === d ? fib : null;
  add('ote', imp && e >= imp.ote[0] - at * 0.1 && e <= imp.ote[1] + at * 0.1, imp ? 'Einstieg ' + (e >= imp.ote[0] - at * 0.1 && e <= imp.ote[1] + at * 0.1 ? 'in' : 'außerhalb') + ' der OTE-Zone (62–79 %)' : 'Kein passender Impuls für die OTE');
  add('pd', fib && (d > 0 ? e <= fib.eq : e >= fib.eq), d > 0 ? (fib && e <= fib.eq ? 'Kauf im Discount' : 'Kauf im Premium') : (fib && e >= fib.eq ? 'Verkauf im Premium' : 'Verkauf im Discount'));
  var ob = obs.filter(function(z){ return z.dir === d && e >= z.lo - at * 0.15 && e <= z.hi + at * 0.15; })[0];
  add('ob', !!ob, ob ? 'Einstieg am Order Block (' + ob.kind + ')' : 'Kein Order Block am Einstieg');
  add('fvgz', !!sig.fvg || !!(fvgs(c, 40).filter(function(g){ return g.dir === d && e >= g.lo && e <= g.hi; })[0]), 'Einstieg ' + (sig.fvg ? 'im' : 'ohne') + ' Fair Value Gap');
  var ext = fib ? fib.ext.concat([{ f: 1, p: fib.b.p }]) : [], hit = ext.filter(function(x){ return Math.abs(x.p - sig.target) <= Math.max(sig.risk * 0.3, at * 0.3) && (x.p - e) * d > 0; })[0];
  add('fib', !!hit, hit ? 'Ziel an Fibonacci ' + (hit.f === 1 ? 'Hoch/Tief B' : String(hit.f * 100).replace('.', ',') + ' %') : 'Ziel an keiner Fibonacci-Marke');
  var ewOk = ew && ((ew.impulseNow === d && (ew.wave === 3 || ew.wave === 5)) || (ew.dir === d && (ew.wave === 2 || ew.wave === 4) && !ew.labels[ew.labels.length - 1].open) || (ew.dir === d && (ew.wave === 3 || ew.wave === 5)));
  add('ew', ewOk, ew ? 'Elliott: ' + ew.phase + (ewOk ? ', passt zur Richtung' : ', passt nicht') : 'Keine eindeutige Elliott-Zählung');
  out.score = out.items.filter(function(x){ return x.ok; }).length; out.max = out.items.length;
  out.fib = fib; out.ew = ew; out.obs = obs;
  return out;
}
// ---- Qualitaetsstufen: feste Liste, die Auswahl trifft die Rueckrechnung (Jahr 1), geprueft wird auf Jahr 2
var GRADES = [
  { id: 'smc_sb', name: 'SMC: im Silver-Bullet-Fenster', fn: function(s){ return !!(s.smc && s.smc.sb); } },
  { id: 'smc_fvg', name: 'SMC: Einstieg in FVG', fn: function(s){ return !!(s.smc && s.smc.kind === 'FVG'); } },
  { id: 'smc_deep', name: 'SMC: Einstieg tief im Discount (ab 61,8 %)', fn: function(s){ return !!(s.smc && s.smc.depth >= 0.618); } },
  { id: 'smc_rr3', name: 'SMC: CRV ab 3', fn: function(s){ return !!(s.smc && s.rr >= 3); } },
  { id: 'w3_five', name: 'Welle 3: Welle 1 klar 5-teilig', fn: function(s){ return !!(s.w3 && s.w3.five); } },
  { id: 'w3_rsi', name: 'Welle 3: RSI dreht aus der Tiefzone', fn: function(s){ return !!(s.w3 && s.w3.rsiOk); } },
  { id: 'w3_golden', name: 'Welle 3: Welle 2 bei 50-61,8 %', fn: function(s){ return !!(s.w3 && s.w3.depth <= 0.618); } },
  { id: 'w3_five_rsi', name: 'Welle 3: 5-teilig + RSI', fn: function(s){ return !!(s.w3 && s.w3.five && s.w3.rsiOk); } },
  { id: 'w3_five_trend', name: 'Welle 3: 5-teilig + Tagestrend', fn: function(s){ return !!(s.w3 && s.w3.five && s.withBias); } },
  { id: 'alle', name: 'Alle Signale', fn: function(s, a){ return true; } },
  { id: 'trend', name: 'Mit Tagestrend', fn: function(s){ return s.withBias; } },
  { id: 'trend_liq', name: 'Trend + Ziel an Liquidität', fn: function(s){ return s.withBias && s.liqTarget; } },
  { id: 'trend_liq_rr', name: 'Trend + Liquiditätsziel + CRV ab 2,5', fn: function(s){ return s.withBias && s.liqTarget && s.rr >= 2.5; } },
  { id: 'trend_disp', name: 'Trend + starke Verdrängung', fn: function(s){ return s.withBias && s.gapAtr >= 0.6; } },
  { id: 'trend_green', name: 'Trend + Ampel grün', fn: function(s, a){ return s.withBias && a === 'gruen'; } },
  { id: 'trend_liq_green', name: 'Trend + Liquiditätsziel + Ampel grün', fn: function(s, a){ return s.withBias && s.liqTarget && a === 'gruen'; } },
  { id: 'trend_pd', name: 'Trend + Vortages-Sweep', fn: function(s){ return s.withBias && s.prevDay; } },
  { id: 'trend_lon', name: 'Trend + London', fn: function(s){ return s.withBias && s.session === 'London'; } },
  { id: 'trend_ny', name: 'Trend + New York', fn: function(s){ return s.withBias && s.session === 'New York'; } },
  { id: 'aplus', name: 'Trend + Liquiditätsziel + Verdrängung + Ampel grün', fn: function(s, a){ return s.withBias && s.liqTarget && s.gapAtr >= 0.6 && a === 'gruen'; } },
  // Marktumfeld wie bei Banken: Volatilitaets-Regime (VIX) und Dollar-Richtung (Dollar-Index) als Bestaetigung
  { id: 'trend_vix', name: 'Trend + ruhiger Markt (VIX unter 20)', fn: function(s){ return s.withBias && s.vixLo === true; } },
  { id: 'trend_liq_vix', name: 'Trend + Liquiditätsziel + VIX unter 20', fn: function(s){ return s.withBias && s.liqTarget && s.vixLo === true; } },
  { id: 'trend_liq_rr_vix', name: 'Trend + Liquiditätsziel + CRV ab 2,5 + VIX unter 20', fn: function(s){ return s.withBias && s.liqTarget && s.rr >= 2.5 && s.vixLo === true; } },
  { id: 'trend_usd', name: 'Trend + Dollar-Index bestätigt', fn: function(s){ return s.withBias && s.usdOk === true; } },
  { id: 'trend_liq_usd', name: 'Trend + Liquiditätsziel + Dollar-Index bestätigt', fn: function(s){ return s.withBias && s.liqTarget && s.usdOk === true; } },
  { id: 'trend_liq_rr_usd', name: 'Trend + Liquiditätsziel + CRV ab 2,5 + Dollar-Index bestätigt', fn: function(s){ return s.withBias && s.liqTarget && s.rr >= 2.5 && s.usdOk === true; } },
  { id: 'trend_vixhi', name: 'Trend + unruhiger Markt (VIX ab 20)', fn: function(s){ return s.withBias && s.vixLo === false; } },
  { id: 'trend_conf3', name: 'Trend + mind. 3 von 6 SMC/Elliott/Fib', fn: function(s){ return s.withBias && s.conf >= 3; } },
  { id: 'trend_conf4', name: 'Trend + mind. 4 von 6 SMC/Elliott/Fib', fn: function(s){ return s.withBias && s.conf >= 4; } },
  { id: 'trend_ote', name: 'Trend + Einstieg in der OTE', fn: function(s){ return s.withBias && s.cOte === true; } },
  { id: 'trend_ew', name: 'Trend + Elliott passt', fn: function(s){ return s.withBias && s.cEw === true; } },
  { id: 'trend_ob', name: 'Trend + Order Block', fn: function(s){ return s.withBias && s.cOb === true; } },
  { id: 'bgreen', name: 'Ampel grün + Premium/Discount + Liquiditätsziel + CRV ab 2', fn: function(s, a){ return a === 'gruen' && s.cPd === true && !!s.liqTarget && s.rr >= 2; } },
  { id: 'trend_vixhi_conf3', name: 'Trend + VIX ab 20 + mind. 3 SMC/Elliott/Fib', fn: function(s){ return s.withBias && s.vixLo === false && s.conf >= 3; } }
];
function gradeById(id){ return GRADES.filter(function(g){ return g.id === id; })[0] || null; }
// Stufe mit Setup-Typ, z. B. 'pullback:trend_liq' (ohne Typ: beide Setups)
function gradeMatch(id, sig, ampel){
  if (!id) return false;
  var p = String(id).split(':'), type = p.length > 1 ? p[0] : null, g = gradeById(p.length > 1 ? p[1] : p[0]);
  if (!g || (type && (sig.type || 'sweep') !== type)) return false;
  return !!g.fn(sig, ampel);
}
function gradeName(id){ var p = String(id || '').split(':'), g = gradeById(p.length > 1 ? p[1] : p[0]); return (p.length > 1 ? setupName(p[0]) + ': ' : '') + (g ? g.name : id); }
// Ein Signal auf den folgenden Kerzen durchspielen (konservativ: Stop und Ziel in derselben Kerze = Stop)
function simulate(sig, c, cost){
  var fill = -1, n = c.length, r = { filled: false, r: null, mae: 0, mfe: 0, how: 'offen' }, mode = sig.mode || 'limit';
  var start = sig.i + 1, entry = sig.entry, i;
  for (i = start; i < n && c[i].t < sig.expires; i++){
    if (mode === 'market'){ fill = i; entry = c[i].o; break; }
    if (mode === 'stop'){
      if (sig.dir > 0 ? c[i].h >= sig.entry : c[i].l <= sig.entry){ fill = i; entry = sig.dir > 0 ? Math.max(sig.entry, c[i].o) : Math.min(sig.entry, c[i].o); break; }
      continue;
    }
    if (sig.dir > 0 ? c[i].h >= sig.target : c[i].l <= sig.target){ r.how = 'verpasst'; return r; }
    if (sig.dir > 0 ? c[i].l <= sig.entry : c[i].h >= sig.entry){ fill = i; break; }
  }
  if (fill < 0){ if (i < n) r.how = 'nicht gefüllt'; return r; }
  var risk = (entry - sig.stop) * sig.dir;
  if (!(risk > 0)){ r.how = 'ungültig'; return r; }
  r.filled = true; r.fillT = c[fill].t; r.entry = entry;
  var day = berlinFast(c[fill].t).key, rr = (sig.target - entry) * sig.dir / risk, beOn = false, pt = 0, nd = 0;
  // Teilgewinn (sig.part): bei +1R die Haelfte schliessen, Rest mit Stop auf Einstand bis Ziel oder Tagesende
  var fin = function(v){ return pt ? 0.5 + 0.5 * v : v; };
  for (i = fill; i < n; i++){
    var x = c[i], bpx = berlinFast(x.t);
    var adv = ((sig.dir > 0 ? x.l : x.h) - entry) * sig.dir / risk, fav = ((sig.dir > 0 ? x.h : x.l) - entry) * sig.dir / risk;
    if (i === fill && mode === 'limit') fav = Math.max(0, ((x.c - entry) * sig.dir) / risk);
    // Stopp-Einstieg in der Fuellkerze: ueblicher Kursweg O-T-H-S bei gruener, O-H-T-S bei roter Kerze.
    // Laeuft die Kerze in Einstiegsrichtung (gruen bei Long), lag das Tief vor dem Einstieg und zaehlt nicht gegen den Trade.
    if (i === fill && mode === 'stop' && !sig.pess && (x.c - x.o) * sig.dir > 0) adv = (Math.min(entry * sig.dir, x.c * sig.dir) * sig.dir - entry) * sig.dir / risk;
    if (adv < r.mae) r.mae = adv;
    // Stop auf Einstand, sobald 1R erreicht war (gilt ab der Kerze danach)
    if (beOn && adv <= 0){ r.r = fin(0); r.how = 'Einstand'; r.exitT = x.t; break; }
    if (adv <= -1){ r.r = fin(-1); r.how = 'Stop'; r.exitT = x.t; break; }
    if (fav > r.mfe) r.mfe = fav;
    if ((i > fill || mode !== 'limit') && fav >= rr){ r.r = fin(rr); r.how = 'Ziel'; r.exitT = x.t; break; }
    if ((sig.be || sig.part) && fav >= 1 && !beOn && rr > 1){ beOn = true; if (sig.part){ pt = 1; r.partT = x.t; } }
    var mN = sig.exit === 'sma5' ? 5 : (sig.exit === 'sma20' ? 20 : 0);
    if (mN && i >= mN - 1 && i > fill){
      var sm = 0; for (var q2 = 0; q2 < mN; q2++) sm += c[i - q2].c; sm /= mN;
      if ((x.c - sm) * sig.dir > 0){ r.r = fin((x.c - entry) * sig.dir / risk); r.how = mN + 'er-Schnitt'; r.exitT = x.t; break; }
    }
    // Swing-Variante (sig.days): ueber Nacht halten bis Stop/Ziel, spaetestens nach sig.days Handelstagen
    if (sig.days){ if (bpx.key !== day){ day = bpx.key; nd = (nd || 0) + 1; } if (nd >= sig.days){ r.r = fin((x.o - entry) * sig.dir / risk); r.how = 'Zeit'; r.exitT = x.t; break; } }
    else if (bpx.key !== day || bpx.min >= 21 * 60 + 45){ r.r = fin(((i > fill ? x.o : x.c) - entry) * sig.dir / risk); r.how = 'Tagesende'; r.exitT = x.t; break; }
  }
  if (r.r == null){ r.filled = true; r.how = 'läuft'; return r; }
  r.mae = Math.max(r.mae, -1);
  r.part = !!pt;
  r.r -= (cost || 0) * (mode === 'limit' ? 1 : 1.5) / risk + (pt ? (cost || 0) * 0.25 / risk : 0); // Teilverkauf kostet eine zusaetzliche Ordergebuehr
  return r;
}
// Rueckrechnung fuer ein Instrument: Signale finden, durchspielen, Ampel zum Signalzeitpunkt bestimmen
function backtest(p){
  var bar = p.bar || 15 * 60e3, c = p.m15, res = [], o = { instr: p.instr, d1: p.d1, bar: bar, any: p.any, stopBuf: p.stopBuf, minRR: p.minRR, needLiq: p.needLiq };
  var sigs = p.setup === 'all' ? scanAll(c, o) : (SETUPS[p.setup || 'sweep'] || SETUPS.sweep).fn(c, o).map(function(s){ s.type = s.type || p.setup || 'sweep'; return s; });
  // Variante mit naeherem Ziel (z. B. 0,5 R): hohe Trefferquote, kleinere Gewinne
  if (p.conf) sigs.forEach(function(s){ var cf = confluence(s, c.slice(Math.max(0, s.i - 300), s.i + 1)); if (cf){ s.conf = cf.score; s.cOte = cf.ote; s.cEw = cf.ew; s.cOb = cf.ob; s.cFib = cf.fib; s.cPd = cf.pd; } });
  if (p.tgtR) sigs.forEach(function(s){ s.target = s.entry + s.dir * s.risk * p.tgtR; s.rr = p.tgtR; s.exit = null; });
  var cost = costOf(p.instr, c.length ? c[c.length - 1].c : 0), first = {};
  // OCO-Paare (Kauf- und Verkaufsstopp): nur die zuerst ausgeloeste Order zaehlt
  var sims = sigs.map(function(s){ var sim = simulate(s, c, cost); if (s.oco && sim.filled){ var k = s.type + s.oco; if (!first[k] || sim.fillT < first[k]) first[k] = sim.fillT; } return sim; });
  sigs.forEach(function(s, ix){
    var sim = sims[ix];
    if (!sim.filled || sim.r == null) return;
    if (s.oco && sim.fillT !== first[s.type + s.oco]) return;
    if (p.be){ var s2 = Object.assign({}, s, { be: true }), simBe = simulate(s2, c, cost); sim.rBe = simBe.r != null ? simBe.r : sim.r; }
    { var s3 = Object.assign({}, s, { part: true }), simP = simulate(s3, c, cost); sim.rPart = simP.r != null ? simP.r : sim.r; }
    // Haertetest: unguenstigste Annahme in der Einstiegskerze (ganzes Tief zaehlt gegen den Trade) und doppelte Kosten
    if (p.stress){ var s4 = Object.assign({}, s, { part: true, pess: true }), simQ = simulate(s4, c, cost * 2); sim.rStress = simQ.r != null ? simQ.r : (simQ.filled ? sim.rPart : sim.rPart); }
    var t = s.t, m15 = c.slice(Math.max(0, s.i - 400), s.i + 1);
    var h1 = p.h1 ? (p.h1 === p.m15 ? c.slice(Math.max(0, s.i - 300), s.i + 1) : p.h1.filter(function(x){ return x.t + 3600e3 <= t; }).slice(-300)) : null;
    var d1 = p.d1 && !p.noCheck ? p.d1.filter(function(x){ return berlinFast(x.t + 12 * 3600e3).key < s.day; }) : null;
    var chk = p.noCheck ? { ampel: null, score: null, items: [] } : scoreCheck({ instr: p.instr, dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, now: t, d1: d1, h1: h1, m15: m15, events: null, wmul: p.wmul });
    var checks = {}; (chk.items || []).forEach(function(it){ checks[it.key] = it.verdict; });
    res.push({ status: 'closed', instr: s.k, name: p.instr.name, dir: s.dir, entry: sim.entry || s.entry, stop: s.stop, target: s.target, exit: (sim.entry || s.entry) + s.dir * ((sim.entry || s.entry) - s.stop) * s.dir * sim.r,
      at: t, closedAt: sim.exitT, ampel: chk.ampel, score: chk.score, checks: checks, setups: [s.sweep, s.withBias ? 'mit Tagestrend' : 'gegen Tagestrend'], type: s.type, r: sim.r, rBe: sim.rBe, rPart: sim.rPart, rStress: sim.rStress, mae: sim.mae, mfe: sim.mfe, how: sim.how, sig: s });
  });
  return res;
}
// Gewichte aus Ergebnissen ableiten: hilft eine Bestaetigung (Ø R mit minus ohne), zaehlt sie mehr
function calibrate(trades, minN){
  minN = minN || 8;
  var a = analyzeTrades(trades), w = {}, info = [];
  a.checks.forEach(function(x){
    if (!x.yes || !x.no || x.yes.n < minN || x.no.n < minN) return;
    var d = x.yes.mean - x.no.mean, m = Math.max(0.25, Math.min(2, 1 + d));
    w[x.key] = Math.round(m * 100) / 100; info.push({ key: x.key, title: x.title, d: d, m: w[x.key], yes: x.yes.n, no: x.no.n });
  });
  return { wmul: w, info: info.sort(function(x, y){ return y.d - x.d; }), stats: a };
}
// Wie weit lief der Kurs waehrend eines Trades? (in R, aus 15-Min-Kerzen)
function excursion(t, c){
  var risk = Math.abs(t.entry - t.stop); if (!(risk > 0) || !c) return null;
  var off = t.off || 0, end = t.closedAt || Infinity, mae = 0, mfe = 0, any = false;
  c.forEach(function(x){
    if (x.t + 15 * 60e3 <= t.at || x.t > end) return;
    any = true;
    var adv = ((t.dir > 0 ? x.l : x.h) + off - t.entry) * t.dir / risk, fav = ((t.dir > 0 ? x.h : x.l) + off - t.entry) * t.dir / risk;
    if (adv < mae) mae = adv; if (fav > mfe) mfe = fav;
  });
  return any ? { mae: Math.max(mae, -1.5), mfe: mfe } : null;
}
// Hinweise aus MAE/MFE: Stops zu eng? Ziele zu kurz?
function excursionAdvice(trades){
  var t = trades.filter(function(x){ return x.mfe != null && tradeR(x) != null; });
  if (t.length < 8) return null;
  var losers = t.filter(function(x){ return tradeR(x) < 0; }), winners = t.filter(function(x){ return tradeR(x) > 0; });
  var med = function(a){ if (!a.length) return null; var s = a.slice().sort(function(x, y){ return x - y; }); return s[Math.floor(s.length / 2)]; };
  var out = { n: t.length, lossesWithProfit: losers.filter(function(x){ return x.mfe >= 1; }).length, losers: losers.length,
    winMaeMed: med(winners.map(function(x){ return x.mae; })), winMfeMed: med(winners.map(function(x){ return x.mfe; })), mfeMed: med(t.map(function(x){ return x.mfe; })), tips: [] };
  if (losers.length >= 3 && out.lossesWithProfit / losers.length >= 0.3) out.tips.push(out.lossesWithProfit + ' von ' + losers.length + ' Verlusttrades lagen vorher mindestens 1R im Plus. Ab 1R den Stop auf Einstand zu ziehen hätte sie gerettet.');
  if (out.winMaeMed != null && out.winMaeMed > -0.3) out.tips.push('Deine Gewinner liefen im Mittel nur ' + fmtP(-out.winMaeMed, 2) + 'R gegen dich. Dein Stop könnte enger sein, das vergrößert die Position bei gleichem Risiko.');
  if (out.winMfeMed != null && winners.length >= 4){
    var rrMed = med(winners.map(function(x){ return tradeR(x); }));
    if (out.winMfeMed > rrMed * 1.5) out.tips.push('Deine Gewinner liefen im Mittel bis ' + fmtP(out.winMfeMed, 1) + 'R, du nimmst ' + fmtP(rrMed, 1) + 'R mit. Ein Teil der Position mit weiterem Ziel lohnt sich.');
  }
  return out;
}
// ================= Weitere belegte Strategien (Studien, eigene Rueckrechnung) =================
// Handelstag einer Tageskerze (Yahoo stempelt US-Werte 14:30 UTC, Devisen 23:00 UTC des Vortags)
function dayOf(t){ return new Date(t + 3 * 3600e3).toISOString().slice(0, 10); }
function smaAt(d1, i, n){ if (i < n - 1) return null; var s = 0; for (var q = i - n + 1; q <= i; q++) s += d1[q].c; return s / n; }
// Allgemeiner Tages-Trade: Einstieg zum Schluss (entry 'close') oder zur naechsten Eroeffnung ('open'),
// Ausstieg zum Schluss, sobald exitFn(k) wahr ist, sonst nach maxDays; Notstop stopAtr x ATR. Ergebnis in Prozent nach Kosten.
function simDayTrade(sig, d1, opt){
  opt = opt || {}; var i0 = opt.entry === 'open' ? sig.i + 1 : sig.i; if (i0 >= d1.length) return { filled: false };
  var e = opt.entry === 'open' ? d1[i0].o : d1[i0].c, dir = sig.dir || 1, st = sig.atr ? e - dir * (opt.stopAtr || 3) * sig.atr : null, max = opt.maxDays || 10, cost = opt.costPct || 0;
  for (var k = opt.entry === 'open' ? i0 : i0 + 1, n = 0; k < d1.length; k++, n++){
    var x = d1[k];
    if (st != null && (dir > 0 ? x.l <= st : x.h >= st)){ var px = dir > 0 ? Math.min(st, x.o) : Math.max(st, x.o); return { filled: true, pct: (px / e - 1) * 100 * dir - cost, how: 'Stop', days: n + 1, exitI: k }; }
    if ((opt.exitFn && opt.exitFn(k, e)) || n + 1 >= max) return { filled: true, pct: (x.c / e - 1) * 100 * dir - cost, how: n + 1 >= max ? 'Zeit' : 'Regel', days: n + 1, exitI: k };
  }
  return { filled: true, pct: null, how: 'läuft' };
}
// IBS (Internal Bar Strength): Schluss nahe am Tagestief (IBS unter 0,2) im Aufwaertstrend -> Kauf zum Schluss, Verkauf wenn IBS ueber 0,8 (max. 5 Tage)
function ibs(x){ return x.h > x.l ? (x.c - x.l) / (x.h - x.l) : 0.5; }
function ibsSignals(d1, opt){
  opt = opt || {}; var out = [], a = atrSeries(d1), lim = opt.lim || 0.2;
  for (var i = 200; i < d1.length; i++){ var s = smaAt(d1, i, 200); if (d1[i].c > s && ibs(d1[i]) < lim && a[i]) out.push({ type: 'ibs', i: i, t: d1[i].t, day: dayOf(d1[i].t), dir: 1, atr: a[i], close: d1[i].c, ibs: ibs(d1[i]) }); }
  return out;
}
function ibsExit(d1){ return function(k){ return ibs(d1[k]) > 0.8; }; }
// Turn of the Month (Lakonishok/Smidt 1988, McConnell/Xu 2008): Kauf zum Schluss des vorletzten Handelstags, Verkauf zum Schluss des 3. Handelstags
function tomSignals(d1){
  var out = [], a = atrSeries(d1);
  for (var i = 1; i < d1.length - 1; i++){
    var m = dayOf(d1[i].t).slice(0, 7), m1 = dayOf(d1[i + 1].t).slice(0, 7), m2 = i + 2 < d1.length ? dayOf(d1[i + 2].t).slice(0, 7) : null;
    if (m1 === m && m2 && m2 !== m && a[i]) out.push({ type: 'tom', i: i, t: d1[i].t, day: dayOf(d1[i].t), dir: 1, atr: a[i], close: d1[i].c });
  }
  return out;
}
function tomExit(d1, sig){ var m0 = dayOf(d1[sig.i].t).slice(0, 7); return function(k){ var cnt = 0; for (var q = sig.i + 1; q <= k; q++) if (dayOf(d1[q].t).slice(0, 7) !== m0) cnt++; return cnt >= 3; }; }
// Restliche Wochentage im Monat nach dem Tag 'key' (fuer live: ist heute der vorletzte Handelstag?)
function weekdaysLeft(key){ var d = new Date(key + 'T12:00:00Z'), m = d.getUTCMonth(), n = 0; for (d.setUTCDate(d.getUTCDate() + 1); d.getUTCMonth() === m; d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDay() % 6) n++; return n; }
// Overnight (Cliff/Cooper/Gulen 2008): Kauf zum Schluss, Verkauf zur naechsten Eroeffnung
function overnightTrades(d1, opt){
  opt = opt || {}; var out = [];
  for (var i = 200; i < d1.length - 1; i++){ if (opt.trend && !(d1[i].c > smaAt(d1, i, 200))) continue; out.push({ type: 'overnight', i: i, t: d1[i].t, day: dayOf(d1[i].t), pct: (d1[i + 1].o / d1[i].c - 1) * 100 - (opt.costPct || 0) }); }
  return out;
}
// US-Handelstage aus 1-Std-Kerzen (Yahoo: 09:30, 10:30 ... 15:30 New York)
function usDays(h1){ var days = [], cur = null; h1.forEach(function(x){ var k = dayOf(x.t); if (!cur || cur.key !== k){ cur = { key: k, bars: [] }; days.push(cur); } cur.bars.push(x); }); return days.filter(function(d){ return d.bars.length >= 6; }); }
// Market Intraday Momentum (Gao/Han/Li/Zhou, JFE 2018): Rendite seit Vortagesschluss bis Ende der 1. Stunde bestimmt die Richtung der letzten halben Stunde
function imomTrades(h1, opt){
  opt = opt || {}; var ds = usDays(h1), out = [];
  for (var j = 1; j < ds.length; j++){
    var prev = ds[j - 1].bars[ds[j - 1].bars.length - 1].c, b = ds[j].bars, r1 = b[0].c / prev - 1, last = b[b.length - 1], pre = b[b.length - 2];
    var dir = r1 > 0 ? 1 : (r1 < 0 ? -1 : 0); if (!dir) continue;
    if (opt.confirm && (pre.c - pre.o) * dir <= 0) continue;
    if (opt.minMove && Math.abs(r1) < opt.minMove) continue;
    out.push({ type: 'imom', t: last.t, day: ds[j].key, dir: dir, r1: r1, pct: (last.c / last.o - 1) * 100 * dir - (opt.costPct || 0) });
  }
  return out;
}
// Noise Area (Zarattini/Aziz/Barbon 2024, "Beat the Market"): Grenzen = max/min(Eroeffnung, Vortagesschluss) x (1 +/- mittlere Bewegung
// bis zu dieser Uhrzeit ueber 14 Tage). Schluss einer Stunde ausserhalb -> Einstieg in Richtung; Ausstieg sobald zurueck hinter Grenze/VWAP, sonst zum Schluss.
function noiseTrades(h1, opt){
  opt = opt || {}; var ds = usDays(h1), out = [], lb = opt.lb || 14;
  for (var j = lb + 1; j < ds.length; j++){
    var b = ds[j].bars, o = b[0].o, pc = ds[j - 1].bars[ds[j - 1].bars.length - 1].c, pos = null, pv = 0, vv = 0;
    for (var k = 0; k < b.length; k++){
      var sg = 0, cnt = 0; for (var q = j - lb; q < j; q++){ var bq = ds[q].bars; if (bq[k]){ sg += Math.abs(bq[k].c / bq[0].o - 1); cnt++; } } if (!cnt) break; sg /= cnt;
      var up = Math.max(o, pc) * (1 + sg), dn = Math.min(o, pc) * (1 - sg), x = b[k], tp = (x.h + x.l + x.c) / 3; pv += tp * (x.v || 1); vv += (x.v || 1); var vw = pv / vv;
      if (pos){
        var stopLv = pos.dir > 0 ? Math.max(up, vw) : Math.min(dn, vw);
        if (k === b.length - 1 || (x.c - stopLv) * pos.dir < 0){ out.push({ type: 'noise', t: pos.t, day: ds[j].key, dir: pos.dir, pct: (x.c / pos.e - 1) * 100 * pos.dir - (opt.costPct || 0), bars: k - pos.k }); pos = null; if (!opt.multi) break; }
      } else if (k < b.length - 1){
        if (x.c > up && opt.dirs !== -1) pos = { dir: 1, e: x.c, t: x.t + 3600e3, k: k };
        else if (x.c < dn && opt.dirs !== 1) pos = { dir: -1, e: x.c, t: x.t + 3600e3, k: k };
      }
    }
  }
  return out;
}
// Depot-Strategien (Wochen bis Monate) auf Monatsschluessen
function monthEnds(d1){ var out = []; for (var i = 0; i < d1.length; i++){ if (i === d1.length - 1 || dayOf(d1[i + 1].t).slice(0, 7) !== dayOf(d1[i].t).slice(0, 7)) out.push({ i: i, m: dayOf(d1[i].t).slice(0, 7), c: d1[i].c, t: d1[i].t }); } return out; }
function seriesByMonth(d1){ var o = {}; monthEnds(d1).forEach(function(x){ o[x.m] = x.c; }); return o; }
// Monatsrenditen einer Regel: pickFn(monthIndex, months) -> Gewicht je Symbol (Summe <= 1), gehalten bis zum naechsten Monatsschluss
function allocBacktest(series, months, pickFn, costPct){
  var rets = [], hold = {}, picks = [];
  for (var k = 0; k < months.length - 1; k++){
    var w = pickFn(k) || {}, r = 0, turn = 0;
    Object.keys(w).forEach(function(s){ var a = series[s][months[k]], b = series[s][months[k + 1]]; if (a && b) r += w[s] * (b / a - 1); });
    Object.keys(Object.assign({}, w, hold)).forEach(function(s){ turn += Math.abs((w[s] || 0) - (hold[s] || 0)); });
    r -= turn * (costPct || 0) / 100; hold = w; rets.push({ m: months[k + 1], r: r }); picks.push({ m: months[k], w: w });
  }
  return { rets: rets, picks: picks };
}
function perf(rets){
  if (!rets.length) return { n: 0 };
  var eq = 1, peak = 1, dd = 0, s = 0, s2 = 0;
  rets.forEach(function(x){ eq *= 1 + x.r; peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak); s += x.r; s2 += x.r * x.r; });
  var n = rets.length, mu = s / n, sd = Math.sqrt(Math.max(0, s2 / n - mu * mu));
  return { n: n, cagr: Math.pow(eq, 12 / n) - 1, maxdd: dd, sharpe: sd ? mu / sd * Math.sqrt(12) : 0, total: eq - 1, from: rets[0].m, to: rets[n - 1].m };
}
function retOver(series, s, months, k, back){ var a = series[s][months[k - back]], b = series[s][months[k]]; return a && b ? b / a - 1 : null; }
// Namen fuer Depot-Bausteine (bei Trade Republic als UCITS-ETF oder Sparplan handelbar)
var DEPOT_NAMES = { '^GSPC': 'S&P 500', '^NDX': 'Nasdaq 100', '^GDAXI': 'DAX', 'GC=F': 'Gold', SPY: 'S&P 500', EFA: 'Industrieländer ohne USA (MSCI EAFE)', AGG: 'Anleihen (Aggregate)', XLK: 'US-Technologie', XLF: 'US-Finanzen', XLE: 'US-Energie', XLV: 'US-Gesundheit', XLY: 'US-Zyklischer Konsum', XLP: 'US-Basiskonsum', XLI: 'US-Industrie', XLB: 'US-Grundstoffe', XLU: 'US-Versorger' };
function depotText(w){ var ks = Object.keys(w || {}); if (!ks.length) return 'Cash (nicht investiert)'; return ks.map(function(k){ return (DEPOT_NAMES[k] || k) + (ks.length > 1 ? ' ' + Math.round(w[k] * 100) + ' %' : ''); }).join(', '); }
// Was man bei Trade Republic dafuer kauft: Knock-out auf den Basiswert oder ein UCITS-ETF mit (fast) gleichem Index.
// none = kein passendes Produkt, das Signal wird dann nicht gemeldet.
var TR_PRODUCT = {
  '^RUT': { ko: 'Russell 2000' }, IWM: { ko: 'Russell 2000' }, DIA: { ko: 'Dow Jones' }, '^MDAXI': { ko: 'MDAX' }, '^STOXX50E': { ko: 'Euro Stoxx 50' }, '^FTSE': { ko: 'FTSE 100' },
  '^FCHI': { ko: 'CAC 40' }, '^SSMI': { ko: 'SMI' }, '^AEX': { ko: 'AEX' }, '^IBEX': { ko: 'IBEX 35' }, 'FTSEMIB.MI': { ko: 'FTSE MIB' }, 'HG=F': { ko: 'Kupfer' },
  XLK: { etf: 'SPDR S&P U.S. Technology Select Sector UCITS ETF' }, XLF: { etf: 'SPDR S&P U.S. Financials Select Sector UCITS ETF' }, XLE: { etf: 'SPDR S&P U.S. Energy Select Sector UCITS ETF' },
  XLV: { etf: 'SPDR S&P U.S. Health Care Select Sector UCITS ETF' }, XLY: { etf: 'SPDR S&P U.S. Consumer Discretionary Select Sector UCITS ETF' }, XLP: { etf: 'SPDR S&P U.S. Consumer Staples Select Sector UCITS ETF' },
  XLI: { etf: 'SPDR S&P U.S. Industrials Select Sector UCITS ETF' }, XLB: { etf: 'SPDR S&P U.S. Materials Select Sector UCITS ETF' }, XLU: { etf: 'SPDR S&P U.S. Utilities Select Sector UCITS ETF' },
  SMH: { etf: 'VanEck Semiconductor UCITS ETF' }, XBI: { etf: 'iShares Nasdaq US Biotechnology UCITS ETF (ähnlicher Index)' }, EEM: { etf: 'iShares MSCI EM UCITS ETF' }, EWZ: { etf: 'iShares MSCI Brazil UCITS ETF' },
  TLT: { etf: 'iShares $ Treasury Bond 20+yr UCITS ETF' }, KRE: { none: true }, ITB: { none: true }, EWJ: { etf: 'iShares Core MSCI Japan IMI UCITS ETF' }, FXI: { etf: 'iShares China Large Cap UCITS ETF' },
  EFA: { none: true }, EWG: { ko: 'DAX' }, EWY: { etf: 'iShares MSCI Korea UCITS ETF' }, EWT: { etf: 'iShares MSCI Taiwan UCITS ETF' }, INDA: { etf: 'iShares MSCI India UCITS ETF' }, EWW: { etf: 'Xtrackers MSCI Mexico UCITS ETF' }
};
function trProduct(y){ return TR_PRODUCT[y] || { ko: null }; }
// ================= Konto-Risiko: Maerkte, die zusammen laufen, sind eine einzige Wette =================
// IBS am selben Abend auf S&P, Nasdaq, Dow und Russell sind vier Trades, aber fast dasselbe Risiko. Je Buendel hoechstens 1,5-faches Einzelrisiko,
// alle offenen Positionen zusammen hoechstens das Gesamtlimit (heat, % vom Konto).
var CLUSTER_NAMES = { us: 'US-Aktien', eu: 'Europa-Aktien', intl: 'Aktien Asien und Schwellenländer', metal: 'Edelmetalle', oil: 'Energie', bond: 'Anleihen', crypto: 'Krypto', usd: 'Dollar-Paare', jpy: 'Yen-Paare', fx: 'Devisen', copper: 'Kupfer' };
function riskCluster(y){
  y = String(y || '');
  var id = /^(\^GDAXI|\^MDAXI|\^STOXX50E|\^FCHI|\^FTSE|\^AEX|\^IBEX|\^SSMI|FTSEMIB\.MI|EWG|EZU|FEZ|DAX)$/.test(y) || /\.DE$/.test(y) ? 'eu'
    : /^(EEM|EWZ|EWJ|FXI|EWY|EWT|INDA|EWW|EFA|\^N225|\^HSI|\^AXJO)$/.test(y) ? 'intl'
    : /^(GC=F|SI=F|PL=F|GLD|SLV|GDX|XAUUSD|XAGUSD)$/.test(y) ? 'metal'
    : /^(CL=F|BZ=F|NG=F|USO|XLE|XOP|OIH|WTI|BRENT)$/.test(y) ? 'oil'
    : /^(TLT|IEF|\^TNX|ZB=F|ZN=F)$/.test(y) ? 'bond'
    : /^HG=F$|^COPPER$/.test(y) ? 'copper'
    : /-USD$/.test(y) ? 'crypto'
    : /^(EURUSD|GBPUSD|AUDUSD|NZDUSD)=X$|^(JPY|CAD|CHF)=X$/.test(y) ? 'usd'
    : /JPY=X$/.test(y) ? 'jpy'
    : /=X$/.test(y) ? 'fx' : 'us';
  return { id: id, name: CLUSTER_NAMES[id] };
}
// open: [{ y, risk }] mit risk in % vom Konto; cfg: { riskP, heat }
function riskBudget(open, y, cfg){
  var c = riskCluster(y), tot = 0, cl = 0, same = [], riskP = +cfg.riskP || 1, heat = +cfg.heat || 5, capC = riskP * 1.5;
  (open || []).forEach(function(p){ var r = p.risk != null ? +p.risk : riskP; tot += r; if (riskCluster(p.y).id === c.id){ cl += r; same.push(p); } });
  var room = Math.min(riskP, heat - tot, capC - cl), why = room === riskP ? '' : (heat - tot <= capC - cl ? 'heat' : 'cluster');
  return { cluster: c, risk: Math.max(0, Math.round(room * 100) / 100), full: room < riskP * 0.25, why: why, same: same, tot: Math.round(tot * 100) / 100, cl: Math.round(cl * 100) / 100, capC: capC, heat: heat, riskP: riskP };
}
// ================= Strategie-Gruppen fuer Schatten-Bot und Live-Pruefung =================
var GROUP_NAMES = { dtb: 'DAX-Trend-Ausbruch', dpm: 'DAX-Nachmittag', sw: 'Liquiditäts-Sweep', ibs: 'IBS (US)', laender: 'IBS Länder-ETFs', tt: 'Turnaround Tuesday', d3: 'Drei Verlusttage', rsi2: 'Swing RSI-2', creme: 'Crème (Intraday)', bplus: 'B+ (Intraday)', intra: 'Intraday', finder: 'Trade Finder', orb: 'ORB', auto: 'Neu entdeckt' };
function groupOf(x){
  if (x.g) return x.g;
  var c = String(x.cls || '');
  return c === 'DAX-Ausbruch' ? 'dtb' : c === 'DAX-Nachmittag' ? 'dpm' : c === 'Liquiditäts-Sweep' ? 'sw' : c === 'IBS' ? 'ibs' : c === 'Turnaround Tuesday' ? 'tt' : c === 'Drei Verlusttage' ? 'd3' : /^Swing/.test(c) ? 'rsi2' : c === 'Finder' ? 'finder' : c === 'ORB' ? 'orb' : /Crème|Creme/.test(c) ? 'creme' : c === 'B+' ? 'bplus' : 'intra';
}
function groupName(g, x){ return /^auto:/.test(g) ? 'Neu: ' + ((x && x.gn) || g.slice(5)) : (GROUP_NAMES[g] || g); }
function dailyGroup(g){ return /^(ibs|laender|tt|d3|rsi2)$/.test(g) || /^auto:/.test(g); }
function logSym(x){ if (x.y) return x.y; var i = instrumentByKey(x.k); return i ? i.y : String(x.k || '').replace(/^B:/, ''); }
// ================= Schatten-Bot: jedes gemeldete Signal virtuell bei Trade Republic gehandelt =================
// Groesse nach Risiko (Kapital x Risiko %), dieselben Buendel- und Gesamtlimits wie oben. Kosten: Ordergebuehr fuer Kauf und Verkauf,
// Spread (Knock-out eng, ETF weiter), Finanzierung der Knock-outs ueber Nacht (ca. 4,5 % p. a. auf den Gegenwert).
function shadowCost(y){ var p = trProduct(y), etf = !!p.etf; return { etf: etf, spread: etf ? (/^(EEM|EWZ|EWJ|FXI|EWY|EWT|INDA|EWW)$/.test(y) ? 0.0015 : 0.001) : 0.0003, fin: etf ? 0 : 0.045 }; }
function shadowRun(log, cfg){
  cfg = cfg || {}; var cap = +cfg.cap > 0 ? +cfg.cap : 1000, riskP = +cfg.riskP > 0 ? +cfg.riskP : 1, fee = cfg.fee != null && cfg.fee !== '' ? +cfg.fee : 1, heat = +cfg.heat > 0 ? +cfg.heat : 5;
  var L = (log || []).filter(function(x){ return x && x.r != null && isFinite(x.r) && x.t > 0; }).slice().sort(function(a, b){ return a.t - b.t || (a.id < b.id ? -1 : 1); });
  var out = [];
  L.forEach(function(x){
    var g = groupOf(x), y = logSym(x), xt = Math.max(x.x || x.t, x.t);
    var realized = cap, open = [];
    out.forEach(function(o){ if (o.skip) return; if (o.x <= x.t) realized += o.net; else open.push({ y: o.y, risk: o.risk }); });
    var b = riskBudget(open, y, { riskP: riskP, heat: heat });
    if (b.full || realized <= 0){ out.push({ id: x.id, g: g, name: x.name, y: y, t: x.t, x: xt, r: x.r, skip: true, why: realized <= 0 ? 'Konto leer' : (b.why === 'heat' ? 'Gesamtlimit voll' : 'Bündel ' + b.cluster.name + ' voll'), net: 0 }); return; }
    var sp = x.sp > 0 ? x.sp : (dailyGroup(g) ? 0.04 : 0.004), c = shadowCost(y), days = Math.max(0, (xt - x.t) / 864e5);
    var rEur = realized * b.risk / 100, N = rEur / sp, gross = rEur * x.r, f = 2 * fee, s = N * c.spread, fi = N * c.fin * days / 365;
    out.push({ id: x.id, g: g, gn: x.gn, name: x.name, y: y, t: x.t, x: xt, r: x.r, risk: b.risk, cut: b.risk < riskP, rEur: rEur, N: N, gross: gross, fee: f, spread: s, fin: fi, net: gross - f - s - fi });
  });
  var tr = out.filter(function(o){ return !o.skip; }), byX = tr.slice().sort(function(a, b){ return a.x - b.x; }), eq = cap, peak = cap, dd = 0, curve = [cap], gr = {};
  byX.forEach(function(o){ eq += o.net; curve.push(eq); peak = Math.max(peak, eq); dd = Math.max(dd, (peak - eq) / peak); });
  var sum = function(k){ return tr.reduce(function(a, o){ return a + o[k]; }, 0); };
  tr.forEach(function(o){ var q = gr[o.g] = gr[o.g] || { g: o.g, name: groupName(o.g, o), n: 0, w: 0, net: 0 }; q.n++; if (o.net > 0) q.w++; q.net += o.net; });
  return { cap: cap, eq: eq, ret: (eq / cap - 1) * 100, n: tr.length, skipped: out.length - tr.length, win: tr.length ? tr.filter(function(o){ return o.net > 0; }).length / tr.length : 0,
    gross: sum('gross'), fees: sum('fee'), spread: sum('spread'), fin: sum('fin'), net: sum('net'), maxDD: dd * 100, curve: curve, groups: Object.keys(gr).map(function(k){ return gr[k]; }).sort(function(a, b){ return b.net - a.net; }), trades: out };
}
// ================= Live gegen Rueckrechnung =================
// Jeder Trade traegt die Erwartung seiner Variante zum Zeitpunkt des Signals (ex: Trefferquote, Ø und Streuung je Trade).
// Trefferquote: Binomialtest mit je Trade eigener Wahrscheinlichkeit. Ø: Summe der Abweichungen gegen die Streuung der Rueckrechnung.
// Warnung erst bei deutlicher Abweichung (z unter -2,5, mind. 15 Trades), damit normale Pechstraehnen keinen Alarm ausloesen.
function liveCheck(log){
  var G = {};
  (log || []).forEach(function(x){
    if (!x || x.r == null || !isFinite(x.r)) return;
    var g = groupOf(x), q = G[g] = G[g] || { g: g, name: groupName(g, x), n: 0, w: 0, nt: 0, ep: 0, vp: 0, nm: 0, dm: 0, vm: 0, sv: 0, se: 0, unit: null }, e = x.ex, win = x.r > 0;
    q.n++; if (win) q.w++;
    if (!e || !(e.win > 0 && e.win < 1)) return;
    q.nt++; q.ep += e.win; q.vp += e.win * (1 - e.win);
    var v = e.unit === 'R' ? x.r : x.pct;
    if (e.mean != null && e.sd > 0 && v != null && isFinite(v)){ q.nm++; q.dm += v - e.mean; q.vm += e.sd * e.sd; q.sv += v; q.se += e.mean; q.unit = e.unit; }
  });
  return Object.keys(G).map(function(k){
    var q = G[k], zW = q.nt && q.vp > 0 ? (q.w - q.ep) / Math.sqrt(q.vp) : null, zM = q.nm >= 10 && q.vm > 0 ? q.dm / Math.sqrt(q.vm) : null;
    var z = zW == null ? zM : (zM == null ? zW : Math.min(zW, zM)), st = q.nt < 10 || z == null ? 'sammelt' : (z <= -2.5 && q.nt >= 15 ? 'warnung' : (z <= -1.65 ? 'beobachten' : 'ok'));
    return { g: q.g, name: q.name, n: q.n, nt: q.nt, win: q.n ? q.w / q.n : null, expWin: q.nt ? q.ep / q.nt : null, mean: q.nm ? q.sv / q.nm : null, expMean: q.nm ? q.se / q.nm : null, unit: q.unit,
      zW: zW == null ? null : Math.round(zW * 100) / 100, zM: zM == null ? null : Math.round(zM * 100) / 100, z: z == null ? null : Math.round(z * 100) / 100, status: st };
  }).sort(function(a, b){ return b.n - a.n; });
}
// Erwartung aus einer Rueckrechnungs-Zeile { n, win, mean, lo }: Streuung je Trade aus dem 95-%-Band (lo = Ø - 1,96 · sd / Wurzel n)
function expOf(st, unit){ if (!st || !(st.n > 0) || st.win == null) return null; var sd = st.lo != null && st.mean != null && st.mean > st.lo ? (st.mean - st.lo) * Math.sqrt(st.n) / 1.96 : null; return { win: st.win, mean: st.mean != null ? st.mean : null, sd: sd, unit: unit || '%', n: st.n }; }
// ================= Regel-Engine fuer die woechentliche Strategiesuche =================
// Eine Regel ist reine Daten: Einstiegsbedingungen (alle muessen gelten) und ein Ausstieg. Einstieg zum Schluss, Notstop 3 ATR, hoechstens max Tage.
// Dieselbe Funktion rechnet in der Rueckrechnung und live im Dienst. Jede Bedingung nutzt nur Kerzen bis einschliesslich Tag i.
function ruleSeries(d1){ return { atr: atrSeries(d1), rsi2: rsiSeries(d1, 2), sm: {} }; }
function smaSeries(d1, S, n){ S.sm = S.sm || {}; if (!S.sm[n]){ var a = [], s = 0; for (var i = 0; i < d1.length; i++){ s += d1[i].c; if (i >= n) s -= d1[i - n].c; a.push(i >= n - 1 ? s / n : null); } S.sm[n] = a; } return S.sm[n]; }
// Zusatz-Reihen fuer Strategien aus dem Netz (einmal je Kursreihe berechnet, im Cache S)
function crsiSeries(d1, S){
  if (S.crsi) return S.crsi; var st = [], k, i, out = [];
  for (i = 0; i < d1.length; i++){ var pv = i ? st[i - 1] : 0, ch = i ? d1[i].c - d1[i - 1].c : 0; st.push(ch > 0 ? (pv > 0 ? pv + 1 : 1) : ch < 0 ? (pv < 0 ? pv - 1 : -1) : 0); }
  var r3 = rsiSeries(d1, 3), rs = rsiSeries(st.map(function(v){ return { c: v }; }), 2);
  for (i = 0; i < d1.length; i++){
    if (i < 101 || r3[i] == null || rs[i] == null){ out.push(null); continue; }
    var roc = d1[i].c / d1[i - 1].c - 1, cnt = 0; for (k = i - 100; k < i; k++) if (d1[k].c / d1[k - 1].c - 1 < roc) cnt++;
    out.push((r3[i] + rs[i] + cnt) / 3);
  }
  return (S.crsi = out);
}
function bbPct(d1, i, n, m){ if (i < n - 1) return null; var a = smaAt(d1, i, n), v = 0; for (var k = i - n + 1; k <= i; k++) v += (d1[k].c - a) * (d1[k].c - a); var sd = Math.sqrt(v / n); return sd > 0 ? (d1[i].c - (a - m * sd)) / (2 * m * sd) : 0.5; }
function wrAt(d1, i, n){ if (i < n - 1) return null; var h = -Infinity, l = Infinity; for (var k = i - n + 1; k <= i; k++){ h = Math.max(h, d1[k].h); l = Math.min(l, d1[k].l); } return h > l ? (h - d1[i].c) / (h - l) * -100 : -50; }
function ruleCond(d1, i, c, S){
  var x = d1[i], p = d1[i - 1], k, n;
  switch (c[0]){
    case 'trend': n = c[1] || 200; var sm = smaSeries(d1, S, n); return sm[i] != null && x.c > sm[i];
    case 'ibs': return ibs(x) < c[1];
    case 'rsi2': return S.rsi2[i] != null && S.rsi2[i] < c[1];
    case 'down': n = c[1]; if (i < n) return false; for (k = 0; k < n; k++) if (!(d1[i - k].c < d1[i - k - 1].c)) return false; return true;
    case 'low': n = c[1]; if (i < n) return false; for (k = 1; k < n; k++) if (d1[i - k].c <= x.c) return false; return true;
    case 'ret': n = c[1]; return i >= n && (x.c / d1[i - n].c - 1) * 100 < c[2];
    case 'gap': return !!p && (x.o / p.c - 1) * 100 < c[1];
    case 'wide': return S.atr[i - 1] != null && (x.h - x.l) > c[1] * S.atr[i - 1];
    case 'nr': n = c[1]; if (i < n) return false; for (k = 1; k < n; k++) if ((d1[i - k].h - d1[i - k].l) <= (x.h - x.l)) return false; return true;
    case 'bb': n = c[1] || 20; if (i < n) return false; var m = smaAt(d1, i, n), v = 0; for (k = i - n + 1; k <= i; k++) v += (d1[k].c - m) * (d1[k].c - m); return x.c < m - (c[2] || 2) * Math.sqrt(v / n);
    case 'wd': return new Date(x.t + 3 * 3600e3).getUTCDay() === c[1];
    case 'insideDn': return !!p && x.h < p.h && x.l > p.l && x.c < x.o;
    case 'below': var sb = smaSeries(d1, S, c[1] || 5); return sb[i] != null && x.c < sb[i];
    case 'crsi': var cr = crsiSeries(d1, S); return cr[i] != null && cr[i] < c[1];
    case 'cum': n = c[1] || 2; if (i < n) return false; var cs = 0; for (k = 0; k < n; k++){ if (S.rsi2[i - k] == null) return false; cs += S.rsi2[i - k]; } return cs < c[2];
    case 'rsiN': n = c[1]; for (k = 0; k < n; k++) if (!(S.rsi2[i - k] != null && S.rsi2[i - k] < c[2])) return false; return true;
    case 'r3': if (i < 3 || S.rsi2[i - 2] == null) return false; return S.rsi2[i - 2] < c[1] && S.rsi2[i - 1] < S.rsi2[i - 2] && S.rsi2[i] < S.rsi2[i - 1] && S.rsi2[i] < c[2];
    case 'pb': n = c[1]; for (k = 0; k < n; k++){ var q = bbPct(d1, i - k, 20, 2); if (!(q != null && q < c[2])) return false; } return true;
    case 'mdd': n = c[2] || 5; if (i < n) return false; var dn = 0; for (k = 0; k < n; k++) if (d1[i - k].c < d1[i - k - 1].c) dn++; return dn >= c[1];
    case 'wr': var w = wrAt(d1, i, c[1]); return w != null && w < c[2];
    case 'hl': n = c[1]; if (i < n) return false; for (k = 0; k < n; k++) if (!(d1[i - k].h < d1[i - k - 1].h && d1[i - k].l < d1[i - k - 1].l)) return false; return true;
    case 'stoch': var st0 = wrAt(d1, i, c[1]); return st0 != null && st0 + 100 < c[2];
  }
  return false;
}
function ruleHit(d1, i, rule, S){ if (i < 201 || !S.atr[i]) return false; for (var j = 0; j < rule.c.length; j++) if (!ruleCond(d1, i, rule.c[j], S)) return false; return true; }
// Ausstieg am Tag k (Schluss), Einstieg am Tag i0
function ruleExit(d1, k, rule, S){
  var e = rule.x || ['sma', 5], x = d1[k];
  switch (e[0]){
    case 'sma': var s5 = smaSeries(d1, S, e[1] || 5); return s5[k] != null && x.c > s5[k];
    case 'ibs': return ibs(x) > (e[1] || 0.8);
    case 'ph': return x.c > d1[k - 1].h;
    case 'rsi2': return S.rsi2[k] != null && S.rsi2[k] > (e[1] || 70);
    case 'up': return x.c > d1[k - 1].c;
    case 'days': return false;
    case 'hi': var nh = e[1] || 7; if (k < nh) return false; for (var j = 1; j < nh; j++) if (d1[k - j].c >= x.c) return false; return true;
    case 'crsi': var cr = crsiSeries(d1, S); return cr[k] != null && cr[k] > (e[1] || 70);
    case 'pb': var q = bbPct(d1, k, 20, 2); return q != null && q > (e[1] || 0.8);
    case 'wr': var w = wrAt(d1, k, e[1] || 2); return w != null && w > (e[2] || -20);
  }
  return false;
}
var COND_NAMES = { trend: function(c){ return 'über dem ' + (c[1] || 200) + '-Tage-Schnitt'; }, ibs: function(c){ return 'IBS unter ' + String(c[1]).replace('.', ','); }, rsi2: function(c){ return 'RSI-2 unter ' + c[1]; },
  down: function(c){ return c[1] + ' Verlusttage in Folge'; }, low: function(c){ return 'tiefster Schluss seit ' + c[1] + ' Tagen'; }, ret: function(c){ return String(c[2]).replace('.', ',') + ' % in ' + c[1] + ' Tagen'; },
  gap: function(c){ return 'Eröffnung ' + String(c[1]).replace('.', ',') + ' % unter Vortag'; }, wide: function(c){ return 'Spanne über ' + String(c[1]).replace('.', ',') + ' ATR'; }, nr: function(c){ return 'engste Spanne seit ' + c[1] + ' Tagen'; },
  bb: function(c){ return 'unter dem unteren Bollinger-Band'; }, wd: function(c){ return ['', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag'][c[1]]; }, insideDn: function(){ return 'Innenstab mit rotem Schluss'; },
  below: function(c){ return 'Schluss unter dem ' + (c[1] || 5) + '-Tage-Schnitt'; }, crsi: function(c){ return 'ConnorsRSI unter ' + c[1]; }, cum: function(c){ return 'RSI-2 der letzten ' + c[1] + ' Tage zusammen unter ' + c[2]; },
  rsiN: function(c){ return 'RSI-2 ' + c[1] + ' Tage in Folge unter ' + c[2]; }, r3: function(c){ return 'RSI-2 drei Tage fallend, zuletzt unter ' + c[2]; }, pb: function(c){ return 'Bollinger-%b ' + c[1] + ' Tage unter ' + String(c[2]).replace('.', ','); },
  mdd: function(c){ return c[1] + ' von ' + (c[2] || 5) + ' Tagen im Minus'; }, wr: function(c){ return 'Williams %R(' + c[1] + ') unter ' + c[2]; }, hl: function(c){ return c[1] + ' Tage tiefere Hochs und Tiefs'; }, stoch: function(c){ return 'Stochastik(' + c[1] + ') unter ' + c[2]; } };
var EXIT_NAMES = { sma: function(e){ return 'Schluss über dem ' + (e[1] || 5) + '-Tage-Schnitt'; }, ibs: function(e){ return 'IBS über ' + String(e[1] || 0.8).replace('.', ','); }, ph: function(){ return 'Schluss über dem Vortageshoch'; }, rsi2: function(e){ return 'RSI-2 über ' + (e[1] || 70); }, up: function(){ return 'erster Tag im Plus'; }, days: function(){ return 'nur Zeit'; }, hi: function(e){ return 'höchster Schluss seit ' + (e[1] || 7) + ' Tagen'; }, crsi: function(e){ return 'ConnorsRSI über ' + (e[1] || 70); }, pb: function(e){ return 'Bollinger-%b über ' + String(e[1] || 0.8).replace('.', ','); }, wr: function(e){ return 'Williams %R über ' + (e[2] || -20); } };
function ruleText(rule){ return 'Kauf zum Schluss bei ' + rule.c.filter(function(c){ return c[0] !== 'trend'; }).map(function(c){ return COND_NAMES[c[0]] ? COND_NAMES[c[0]](c) : c[0]; }).join(' und ') + (rule.c.some(function(c){ return c[0] === 'trend'; }) ? ' im Aufwärtstrend' : '') + '. Verkauf bei ' + EXIT_NAMES[(rule.x || ['sma'])[0]](rule.x || ['sma', 5]) + ', spätestens nach ' + (rule.max || 10) + ' Tagen. Notstop 3 ATR.'; }
function ruleId(rule){ return rule.c.map(function(c){ return c.join('_'); }).join('+') + '>' + (rule.x || ['sma', 5]).join('_') + '@' + (rule.max || 10); }
// ================= Termin-Ergebnisse: Ist gegen Prognose und die typische Marktreaktion =================
// Quelle der Ist-Werte: Wirtschaftskalender von TradingView (actual, forecast, previous, importance, currency, unit, scale).
// Einschaetzung nach der ueblichen Lehrbuch-Reaktion: Zahl besser als erwartet -> Waehrung staerker; Inflation und Zinsen hoeher -> Aktien und Gold
// eher schwaecher; Wachstum besser -> Aktien eher staerker. Ob das stimmt, prueft der Dienst 30 Minuten spaeter (Trefferbilanz).
var NEWS_DE = [[/Core Inflation Rate MoM|Core CPI MM/i, 'Kerninflation (Monat)'], [/Core Inflation Rate YoY|Core CPI YY/i, 'Kerninflation (Jahr)'], [/^Inflation Rate MoM|CPI MM/i, 'Inflation (Monat)'], [/^Inflation Rate YoY|CPI YY/i, 'Inflation (Jahr)'],
  [/Core PCE Price Index MoM/i, 'PCE-Kerninflation (Monat)'], [/Core PCE Price Index YoY/i, 'PCE-Kerninflation (Jahr)'], [/PPI MoM/i, 'Erzeugerpreise (Monat)'], [/PPI YoY/i, 'Erzeugerpreise (Jahr)'],
  [/Non Farm Payrolls/i, 'US-Arbeitsmarkt (NFP)'], [/Unemployment Rate/i, 'Arbeitslosenquote'], [/Initial Jobless Claims/i, 'Erstanträge Arbeitslosenhilfe'], [/ADP Employment Change/i, 'ADP-Beschäftigung'],
  [/Average Hourly Earnings MoM/i, 'Stundenlöhne (Monat)'], [/GDP Growth Rate QoQ Adv|GDP Growth Rate QoQ Flash/i, 'BIP (Quartal, erste Schätzung)'], [/GDP Growth Rate QoQ/i, 'BIP (Quartal)'], [/GDP Growth Rate YoY/i, 'BIP (Jahr)'],
  [/Retail Sales MoM/i, 'Einzelhandel (Monat)'], [/Retail Sales YoY/i, 'Einzelhandel (Jahr)'], [/ISM Manufacturing PMI/i, 'ISM Industrie'], [/ISM Services PMI|ISM Non-Manufacturing/i, 'ISM Dienstleister'],
  [/Manufacturing PMI/i, 'Einkaufsmanager Industrie'], [/Services PMI/i, 'Einkaufsmanager Dienstleister'], [/Composite PMI/i, 'Einkaufsmanager gesamt'], [/Fed Interest Rate Decision/i, 'Fed-Zinsentscheid'],
  [/ECB Interest Rate Decision|Main Refinancing Rate/i, 'EZB-Zinsentscheid'], [/Deposit Facility Rate/i, 'EZB-Einlagenzins'], [/BoE Interest Rate Decision/i, 'BoE-Zinsentscheid'], [/BoJ Interest Rate Decision/i, 'BoJ-Zinsentscheid'],
  [/Interest Rate Decision/i, 'Zinsentscheid'], [/ZEW Economic Sentiment/i, 'ZEW-Konjunkturerwartung'], [/Ifo Business Climate/i, 'Ifo-Geschäftsklima'], [/Michigan Consumer Sentiment/i, 'Uni Michigan Verbrauchervertrauen'],
  [/CB Consumer Confidence/i, 'Verbrauchervertrauen (Conference Board)'], [/Durable Goods Orders MoM/i, 'Auftragseingang langlebige Güter'], [/Industrial Production MoM/i, 'Industrieproduktion (Monat)'], [/JOLTs Job Openings/i, 'Offene Stellen (JOLTS)'],
  [/Building Permits/i, 'Baugenehmigungen'], [/Housing Starts/i, 'Baubeginne'], [/Existing Home Sales/i, 'Hausverkäufe (bestehend)'], [/New Home Sales/i, 'Hausverkäufe (neu)'], [/Balance of Trade/i, 'Handelsbilanz'], [/Employment Change/i, 'Beschäftigung']];
function newsName(title){ for (var i = 0; i < NEWS_DE.length; i++) if (NEWS_DE[i][0].test(title || '')) return NEWS_DE[i][1]; return title || ''; }
// Art der Zahl: Inflation, Zinsentscheid, Arbeitsmarkt (umgekehrt: Arbeitslosigkeit), Wachstum
function newsKind(ev){
  var t = String(ev.title || '') + ' ' + String(ev.indicator || ''), c = ev.category || '';
  if (/Interest Rate Decision|Refinancing Rate|Deposit Facility|Cash Rate|Rate Decision/i.test(t)) return 'zins';
  if (c === 'prce' || /Inflation|CPI|PPI|PCE|Price Index|Hourly Earnings|Wage/i.test(t)) return 'infl';
  if (/Unemployment|Jobless|Claims|Claimant/i.test(t)) return 'alq';
  if (c === 'lbr' || /Payrolls|Employment|Job Openings/i.test(t)) return 'job';
  return 'wachs';
}
// Ueberraschung: Ist gegen Prognose (ohne Prognose gegen den Vorwert). Groesse: Prozentzahlen in Punkten, sonst relativ.
function newsSurprise(ev){
  var a = +ev.actual, f = ev.forecast != null && ev.forecast !== '' && isFinite(+ev.forecast) ? +ev.forecast : null, p = ev.previous != null && ev.previous !== '' && isFinite(+ev.previous) ? +ev.previous : null;
  if (!isFinite(a)) return null;
  var base = f != null ? f : p, vs = f != null ? 'Prognose' : 'Vorwert'; if (base == null) return { diff: null, sign: 0, size: 0, vs: vs };
  var d = a - base, pct = ev.unit === '%', k = newsKind(ev);
  var rel = pct ? Math.abs(d) : (Math.abs(base) > 1e-9 ? Math.abs(d) / Math.abs(base) * 100 : Math.abs(d) > 0 ? 100 : 0);
  // Schwellen: Inflation/Zinsen reagieren schon auf 0,1 Punkte, Wachstum und Arbeitsmarkt eher auf groessere Abweichungen
  var s1 = pct ? (k === 'infl' || k === 'zins' ? 0.05 : 0.1) : 2, s2 = pct ? (k === 'infl' || k === 'zins' ? 0.15 : 0.3) : 8;
  var size = rel < 1e-9 ? 0 : rel < s1 ? 1 : rel < s2 ? 2 : 3;
  return { diff: d, sign: d > 1e-12 ? 1 : d < -1e-12 ? -1 : 0, size: size, vs: vs, base: base };
}
// Maerkte, auf die diese Zahl wirkt, mit der ueblichen Richtung. good = +1: gut fuer die Waehrung (staerker / falkenhaft)
function newsCalls(ev, sign){
  var k = newsKind(ev), good = sign * (k === 'alq' ? -1 : 1), cur = ev.currency || '', hawk = k === 'infl' || k === 'zins', out = [];
  if (!good) return out;
  var add = function(nm, y, dir, weak){ out.push({ nm: nm, y: y, dir: dir, weak: !!weak }); };
  if (cur === 'USD'){ add('EUR/USD', 'EURUSD=X', -good); add('Gold', 'GC=F', -good, !hawk); add('Nasdaq-Future', 'NQ=F', hawk ? -good : good, !hawk); }
  else if (cur === 'EUR'){ add('EUR/USD', 'EURUSD=X', good); add('DAX', '^GDAXI', hawk ? -good : good, true); }
  else if (cur === 'GBP') add('GBP/USD', 'GBPUSD=X', good);
  else if (cur === 'JPY') add('USD/JPY', 'JPY=X', -good);
  else if (cur === 'CAD') add('USD/CAD', 'CAD=X', -good);
  else if (cur === 'CHF') add('USD/CHF', 'CHF=X', -good);
  else if (cur === 'AUD') add('AUD/USD', 'AUDUSD=X', good);
  else if (cur === 'NZD') add('NZD/USD', 'NZDUSD=X', good);
  else if (cur === 'CNY'){ if (!hawk) { add('AUD/USD', 'AUDUSD=X', good, true); add('Kupfer', 'HG=F', good, true); } }
  return out;
}
function newsNum(v, ev){ if (v == null || v === '' || !isFinite(+v)) return '–'; var x = +v, d = Math.abs(x) >= 100 ? 0 : Math.abs(x) >= 10 ? 1 : (ev.unit === '%' ? 1 : 2); if (ev.unit === '%' && Math.abs(x) < 10 && Math.round(x * 10) !== x * 10) d = 2;
  return (x < 0 ? '−' : '') + Math.abs(x).toFixed(d).replace('.', ',') + (ev.unit === '%' ? ' %' : (ev.scale ? ' ' + ({ K: 'Tsd.', M: 'Mio.', B: 'Mrd.', T: 'Bio.' }[ev.scale] || ev.scale) : '')); }
// Text der Einschaetzung
function newsText(ev, su){
  var k = newsKind(ev), cur = ev.currency || '', nm = newsName(ev.title);
  if (!su || su.diff == null) return { head: nm + ': ' + newsNum(ev.actual, ev), why: 'Keine Prognose zum Vergleich.', calls: [] };
  var dirTxt = su.sign === 0 ? 'genau wie erwartet' : (su.sign > 0 ? 'höher' : 'niedriger') + ' als ' + (su.vs === 'Prognose' ? 'erwartet' : 'im Vormonat');
  var sz = ['', 'leicht', 'deutlich', 'stark'][su.size] || '';
  var good = su.sign * (k === 'alq' ? -1 : 1);
  var why = su.sign === 0 ? 'Keine Überraschung: Der Markt achtet jetzt eher auf Details und andere Daten, ein klarer Impuls ist nicht zu erwarten.'
    : (k === 'infl' ? (su.sign > 0 ? 'Mehr Inflation als erwartet: Zinssenkungen werden unwahrscheinlicher, das stützt ' + cur + ' und belastet Aktien und Gold.' : 'Weniger Inflation als erwartet: Zinssenkungen werden wahrscheinlicher, das schwächt ' + cur + ' und stützt Aktien und Gold.')
      : k === 'zins' ? (su.sign > 0 ? 'Zinsen höher als erwartet: stützt ' + cur + ', belastet Aktien und Gold.' : 'Zinsen tiefer als erwartet: schwächt ' + cur + ', stützt Aktien und Gold.')
      : (good > 0 ? 'Wirtschaft stärker als erwartet: stützt ' + cur + ' und eher die Aktien.' : 'Wirtschaft schwächer als erwartet: belastet ' + cur + ' und eher die Aktien.'));
  var calls = su.size >= 1 ? newsCalls(ev, su.sign) : []; if (su.size === 1) calls.forEach(function(c){ c.weak = true; });
  return { head: nm + ' ' + dirTxt + (sz && su.sign ? ' (' + sz + ')' : ''), why: why + (su.size === 1 ? ' Kleine Abweichung, eher schwacher Impuls.' : ''), calls: calls };
}
// ================= Trade-Republic-Abrechnungen (PDF) lesen =================
// Eingabe: Textzeilen des PDFs (pdf.js). Erkennt Kauf/Verkauf, Ordertyp, Zeit, Wertpapier (Name, ISIN), Stueck, Kurs, Betrag,
// Gebuehren, Steuern und beim Verkauf den Bruttogewinn/-verlust aus dem Steuerteil (Ergebnis nach Gebuehren, vor Steuern).
function deNum(s){ if (s == null) return null; var x = String(s).replace(/\s/g, '').replace(/\./g, '').replace(',', '.'); return x === '' || isNaN(+x) ? null : +x; }
function berlinToMs(y, mo, d, h, mi){ var guess = Date.UTC(y, mo - 1, d, h, mi) - 3600e3; for (var k = 0; k < 3; k++){ var b = berlinFast(guess), diff = (h * 60 + mi) - b.min + (b.key === (y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + d).slice(-2)) ? 0 : (b.key < (y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + d).slice(-2)) ? 1440 : -1440)); if (!diff) return guess; guess += diff * 60e3; } return guess; }
function parseTrPdf(lines){
  var tx = (lines || []).join('\n'), one = tx.replace(/\s+/g, ' ');
  if (!/TRADE REPUBLIC/i.test(one) || !/WERTPAPIERABRECHNUNG/i.test(one)) return { err: 'Keine Wertpapierabrechnung von Trade Republic.' };
  var m = one.match(/((?:Market|Limit|Stop[- ]Market|Stop[- ]Limit)-Order|Sparplanausführung|Sparplan)?\s*(Kauf|Verkauf) am (\d{2})\.(\d{2})\.(\d{4}),? um (\d{2}):(\d{2}) Uhr/);
  if (!m) return { err: 'Kauf oder Verkauf mit Datum nicht gefunden.' };
  var side = m[2] === 'Kauf' ? 'buy' : 'sell', at = berlinToMs(+m[5], +m[4], +m[3], +m[6], +m[7]);
  var isin = (one.match(/ISIN:?\s*([A-Z]{2}[A-Z0-9]{9}\d)/) || [])[1] || null;
  var q = one.match(/([\d.]+(?:,\d+)?)\s*Stk\.\s+([\d.]+,\d+)\s*EUR\s+(-?[\d.]+,\d+)\s*EUR/);
  if (!q) return { err: 'Stückzahl und Kurs nicht gefunden.' };
  var hdr = one.indexOf('POSITION ANZAHL PREIS BETRAG'), name = '';
  if (hdr >= 0){ var rest = one.slice(hdr + 'POSITION ANZAHL PREIS BETRAG'.length), cut = rest.search(/ISIN:|[\d.]+(?:,\d+)?\s*Stk\./); name = rest.slice(0, cut >= 0 ? cut : 60).trim(); }
  var feeRe = /(Fremdkostenzuschlag|Abwicklungspauschale|Fremde Spesen|Transaktionsgebühr|Ordergebühr)\s+(-?[\d.]+,\d+)\s*EUR/g, fee = 0, f;
  var abr = one.split(/STEUERLICHE BEHANDLUNG/)[0];
  while ((f = feeRe.exec(abr))) fee += Math.abs(deNum(f[2]));
  var tax = 0; ['Kapitalertragsteuer', 'Solidaritätszuschlag', 'Kirchensteuer'].forEach(function(k){ var r = abr.match(new RegExp(k + '\\s+(-?[\\d.]+,\\d+)\\s*EUR')); if (r) tax += Math.abs(deNum(r[1])); });
  var tot = (abr.match(/(?:^|\s)ABRECHNUNG\s+POSITION\s+BETRAG[\s\S]*?GESAMT\s+(-?[\d.]+,\d+)\s*EUR/) || [])[1];
  var bg = one.match(/Brutto(gewinn|verlust)\s+(-?[\d.]+,\d+)\s*EUR/), gross = bg ? (bg[1] === 'verlust' ? -Math.abs(deNum(bg[2])) : deNum(bg[2])) : null;
  var ko = name.match(/^(Long|Short)\s+([\d.]+(?:,\d+)?)/), ex = (one.match(/AUSFÜHRUNG\s+([0-9a-f]{4}-[0-9a-f]{4})/i) || [])[1] || null, ord = (one.match(/AUFTRAG\s+([0-9a-f]{4}-[0-9a-f]{4})/i) || [])[1] || null;
  var emi = (one.match(/ mit der ([A-Za-zÄÖÜäöüß&. ]+?), die zugleich/) || [])[1] || null;
  return { side: side, type: m[1] || '', at: at, isin: isin, name: name, qty: deNum(q[1]), price: deNum(q[2]), amount: Math.abs(deNum(q[3])), fee: Math.round(fee * 100) / 100, tax: Math.round(tax * 100) / 100,
    total: tot != null ? Math.abs(deNum(tot)) : null, gross: gross, dir: ko ? (ko[1] === 'Long' ? 1 : -1) : 1, ko: ko ? deNum(ko[2]) : null, prod: ko ? 'ko' : 'etf', exec: ex, order: ord, emittent: emi };
}
// Kauf und Verkauf je ISIN nach Zeit paaren (zuerst gekauft, zuerst verkauft). Ein Verkauf ohne Kauf nutzt den Bruttogewinn der Abrechnung.
function pairTrFills(fills){
  var by = {}, out = [];
  (fills || []).slice().sort(function(a, b){ return a.at - b.at; }).forEach(function(x){ (by[x.isin || x.name] = by[x.isin || x.name] || []).push(x); });
  Object.keys(by).forEach(function(k){ var open = [];
    by[k].forEach(function(x){
      if (x.side === 'buy'){ open.push({ f: x, left: x.qty }); return; }
      var need = x.qty, cost = 0, buyFee = 0, got = 0, first = null;
      while (need > 1e-9 && open.length){ var o = open[0], take = Math.min(need, o.left); cost += take * o.f.price; buyFee += o.f.fee * take / o.f.qty; got += take; need -= take; o.left -= take; if (!first) first = o.f; if (o.left <= 1e-9) open.shift(); }
      var full = got >= x.qty - 1e-9;
      out.push({ isin: x.isin, name: x.name, dir: x.dir, ko: x.ko, prod: x.prod, qty: x.qty, sellAt: x.at, buyAt: first ? first.at : null, sell: x.price, buy: full ? cost / got : null,
        fee: Math.round((x.fee + (full ? buyFee : 0)) * 100) / 100, tax: x.tax, eur: full ? Math.round(((x.price - cost / got) * x.qty - x.fee - buyFee) * 100) / 100 : x.gross, gross: x.gross, exec: x.exec, closed: true, hasBuy: full });
    });
    open.forEach(function(o){ out.push({ isin: o.f.isin, name: o.f.name, dir: o.f.dir, ko: o.f.ko, prod: o.f.prod, qty: o.left, buyAt: o.f.at, buy: o.f.price, fee: o.f.fee, exec: o.f.exec, closed: false }); });
  });
  return out.sort(function(a, b){ return (a.sellAt || a.buyAt) - (b.sellAt || b.buyAt); });
}
// ================= Rueckgang-Schutz: echtes Konto mehr als 10 % unter dem Hoch -> Risiko halbieren, zurueck erst unter 5 % =================
// start: Kontogroesse am Anfang, pnl: Ergebnisse in Euro in zeitlicher Reihenfolge
function ddGuard(start, pnl, cfg){
  cfg = cfg || {}; var lim = cfg.lim > 0 ? cfg.lim : 0.10, back = cfg.back > 0 ? cfg.back : 0.05, eq = +start || 0, peak = eq, on = false, since = null, maxDd = 0, k = 0;
  if (!(eq > 0)) return { on: false, dd: 0, eq: eq, peak: peak, maxDd: 0, since: null, factor: 1 };
  (pnl || []).forEach(function(x){ var v = typeof x === 'number' ? x : +(x && x.eur) || 0, t = x && x.t; k++; eq += v; if (eq > peak) peak = eq;
    var dd = peak > 0 ? 1 - eq / peak : 0; if (dd > maxDd) maxDd = dd;
    if (!on && dd >= lim - 1e-12){ on = true; since = t || k; } else if (on && dd < back){ on = false; since = null; } });
  var dd = peak > 0 ? Math.max(0, 1 - eq / peak) : 0;
  return { on: on, dd: Math.round(dd * 10000) / 10000, eq: Math.round(eq * 100) / 100, peak: Math.round(peak * 100) / 100, maxDd: Math.round(maxDd * 10000) / 10000, since: since, factor: on ? 0.5 : 1, lim: lim, back: back,
    toBack: on ? Math.round((peak * (1 - back) - eq) * 100) / 100 : 0 };
}
// ================= Fehler-Coach: wo Disziplin Geld kostet =================
// items: je gemeldetem Signal { t, g, gn, r (R der Rueckrechnung), dec: 'ja'|'nein'|null, eur (echt), entryR, exitR (Kosten in R, positiv = schlechter), pz (pausiert), full (Limit voll) }
// own: eigene Trades ausserhalb der Signale [{ t, eur }]; re: Risiko in Euro je Trade; cost: Gebuehren je Trade
function coachStats(items, own, re, cost){
  var de = function(v, d){ return String(Math.round(v * Math.pow(10, d)) / Math.pow(10, d)).replace('.', ','); };
  re = +re || 0; cost = +cost || 0; items = items || []; own = own || [];
  var done = items.filter(function(x){ return x.r != null; }), yes = done.filter(function(x){ return x.dec === 'ja'; }), no = done.filter(function(x){ return x.dec === 'nein'; }), open = done.filter(function(x){ return !x.dec; });
  var sum = function(a, f){ return a.reduce(function(s, x){ return s + (f(x) || 0); }, 0); }, eurOf = function(x){ return x.r * re - cost; };
  var noW = no.filter(function(x){ return x.r > 0; }), yesW = yes.filter(function(x){ return x.r > 0; });
  var skipR = sum(no, function(x){ return x.r; }), skipEur = sum(no, eurOf);
  var en = yes.filter(function(x){ return x.entryR != null; }), ex = yes.filter(function(x){ return x.exitR != null; });
  var entryR = en.length ? sum(en, function(x){ return x.entryR; }) / en.length : null, exitR = ex.length ? sum(ex, function(x){ return x.exitR; }) / ex.length : null;
  var pz = yes.filter(function(x){ return x.pz; }), full = yes.filter(function(x){ return x.full; }), real = function(x){ return x.eur != null ? x.eur : eurOf(x); };
  var byG = {}; no.forEach(function(x){ var k = x.gn || x.g || 'andere'; byG[k] = byG[k] || { n: 0, r: 0 }; byG[k].n++; byG[k].r += x.r; });
  var topG = Object.keys(byG).map(function(k){ return { name: k, n: byG[k].n, r: Math.round(byG[k].r * 100) / 100 }; }).sort(function(a, b){ return b.r - a.r; })[0] || null;
  var out = { n: done.length, yes: yes.length, no: no.length, open: open.length, skipR: Math.round(skipR * 100) / 100, skipEur: Math.round(skipEur), skipWin: no.length ? noW.length / no.length : null, yesWin: yes.length ? yesW.length / yes.length : null,
    entryR: entryR != null ? Math.round(entryR * 100) / 100 : null, nEntry: en.length, exitR: exitR != null ? Math.round(exitR * 100) / 100 : null, nExit: ex.length,
    pz: pz.length, pzEur: Math.round(sum(pz, real)), full: full.length, fullEur: Math.round(sum(full, real)), own: own.length, ownEur: Math.round(sum(own, function(x){ return +x.eur; })), topSkip: topG, tips: [] };
  var tip = function(eur, title, text){ out.tips.push({ eur: Math.round(eur), title: title, text: text }); };
  if (no.length >= 3 && skipEur > 0) tip(skipEur, 'Ausgelassene Signale', 'Die ' + no.length + ' ausgelassenen Signale hätten zusammen ' + de(skipR, 1) + ' R gebracht' + (out.skipWin != null && out.yesWin != null && out.skipWin > out.yesWin + 0.1 ? ', und unter ihnen waren mehr Gewinner als unter deinen gehandelten' : '') + '.' + (topG && topG.r > 0 ? ' Am meisten verpasst: ' + topG.name + ' (' + topG.n + '×).' : '') + ' Wenn du nicht handeln kannst, ist das okay. Aber nicht nach Gefühl aussortieren: entweder eine Strategie ganz abschalten oder jedes Signal nehmen.');
  if (en.length >= 3 && entryR > 0.15) tip(entryR * re * en.length, 'Später Einstieg', 'Dein Einstieg liegt im Schnitt ' + de(entryR, 2) + ' R schlechter als der Signalkurs (Spread, Aufgeld, Zögern). Gleich nach der Mitteilung kaufen und eine Limit-Order knapp über dem Briefkurs setzen, nicht dem Kurs hinterherlaufen.');
  if (ex.length >= 3 && exitR > 0.15) tip(exitR * re * ex.length, 'Ausstieg weicht vom Plan ab', 'Beim Verkauf verlierst du im Schnitt ' + de(exitR, 2) + ' R gegenüber dem geplanten Ausstieg. Meist heißt das: zu früh raus oder den Stop nicht als Order gelegt. Stop und Ziel direkt nach dem Kauf als Order bei Trade Republic eintragen.');
  var pzE = sum(pz, real); if (pz.length >= 1 && pzE < 0) tip(-pzE, 'Trotz Pause gehandelt', pz.length + (pz.length === 1 ? ' Trade' : ' Trades') + ' aus pausierten Strategien: ' + Math.round(pzE) + ' €. Pausiert heißt: Die Strategie liegt live deutlich unter der Rückrechnung. Nur beobachten, bis die Pause aufgehoben ist.');
  var fuE = sum(full, real); if (full.length >= 1 && fuE < 0) tip(-fuE, 'Über dem Risiko-Limit', full.length + (full.length === 1 ? ' Trade' : ' Trades') + ' bei vollem Konto-Risiko: ' + Math.round(fuE) + ' €. Wenn ⚠️ in der Mitteilung steht, steckt schon genug in derselben Wette.');
  var oE = sum(own, function(x){ return +x.eur; }); if (own.length >= 3 && oE < 0) tip(-oE, 'Eigene Trades ohne Signal', own.length + ' eigene Trades außerhalb der Signale: ' + Math.round(oE) + ' €. Die belegten Strategien bringen mehr als Bauchgefühl. Eigene Ideen erst im Check prüfen oder im Schatten laufen lassen.');
  out.tips.sort(function(a, b){ return b.eur - a.eur; });
  return out;
}
// ================= Homescreen-Widget fuer Scriptable (iPhone) =================
function widgetScript(url, key, origin, app){
  var q = function(s){ return JSON.stringify(String(s)); };
  return [
    '// Trade Check Widget (Scriptable). Klein oder mittel auf den Home-Bildschirm legen, Script: Trade Check.',
    '// Der Schlüssel zeigt nur diese Übersicht, er kann nichts ändern. Neuer Schlüssel in Trade Check unter Mehr → Widget macht ihn ungültig.',
    'const URL_ = ' + q(String(url).replace(/\/+$/, '') + '/trade/widget') + ', KEY = ' + q(key) + ', ORIGIN = ' + q(origin) + ', APP = ' + q(app || String(origin) + '/') + ';',
    'const C = { bg: new Color("#0e1116"), fg: new Color("#e8edf3"), mut: new Color("#8a96a6"), good: new Color("#34c38f"), bad: new Color("#f06b6b"), warn: new Color("#f2b84b") };',
    'const hm = (ms) => { const d = new Date(ms); return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2); };',
    'const px = (v) => v == null ? "" : Number(v).toLocaleString("de-DE", { maximumFractionDigits: Math.abs(v) >= 100 ? 2 : 4 });',
    'async function load() {',
    '  const fm = FileManager.local(), cache = fm.joinPath(fm.documentsDirectory(), "tradecheck-widget.json");',
    '  try { const r = new Request(URL_); r.headers = { Origin: ORIGIN, "X-Widget-Key": KEY }; r.timeoutInterval = 12; const j = await r.loadJSON();',
    '    if (r.response && r.response.statusCode === 200 && j && j.now) { fm.writeString(cache, JSON.stringify(j)); return j; } return { err: (j && j.message) || "Fehler " + (r.response ? r.response.statusCode : "") };',
    '  } catch (e) { if (fm.fileExists(cache)) { const j = JSON.parse(fm.readString(cache)); j.stale = true; return j; } return { err: "Keine Verbindung" }; }',
    '}',
    'function line(w, txt, color, size, bold) { const t = w.addText(txt); t.textColor = color || C.fg; t.font = bold ? Font.semiboldSystemFont(size || 12) : Font.systemFont(size || 12); t.lineLimit = 1; t.minimumScaleFactor = 0.7; return t; }',
    'async function build(d, fam) {',
    '  const w = new ListWidget(); w.backgroundColor = C.bg; w.url = APP; w.setPadding(12, 12, 12, 12); w.refreshAfterDate = new Date(Date.now() + 10 * 60e3);',
    '  const big = fam !== "small", head = w.addStack(); head.centerAlignContent(); const ti = head.addText("Trade Check"); ti.font = Font.boldSystemFont(13); ti.textColor = C.fg; head.addSpacer();',
    '  if (d.err) { const s = head.addText("●"); s.textColor = C.bad; s.font = Font.systemFont(11); w.addSpacer(6); line(w, d.err, C.bad, 12); return w; }',
    '  const st = head.addText(d.stale ? "alt" : d.ok ? "●" : "⚠︎"); st.font = Font.systemFont(11); st.textColor = d.stale ? C.mut : d.ok ? C.good : C.warn;',
    '  w.addSpacer(4);',
    '  if (!d.ok) line(w, d.age == null ? "Dienst meldet sich nicht" : "Dienst seit " + d.age + " Min. still", C.warn, 11);',
    '  if (d.dd > 0) line(w, "Risiko halbiert: Konto " + Math.round(d.dd * 100) + " % unter Hoch", C.warn, 11);',
    '  const open = d.open || [], wait = d.wait || [], max = big ? 3 : 2;',
    '  line(w, open.length ? open.length + (open.length === 1 ? " Position offen" : " Positionen offen") : "Keine offene Position", open.length ? C.fg : C.mut, 12, true);',
    '  open.slice(0, max).forEach((p) => line(w, (p.d > 0 ? "▲ " : "▼ ") + p.n + (p.q ? " (?)" : "") + (big && p.s ? "  Stop " + px(p.s) : ""), p.d > 0 ? C.good : C.bad, 11));',
    '  if (open.some((p) => p.q)) line(w, "(?) = in der App noch bestätigen", C.mut, 9);',
    '  if (wait.length) { w.addSpacer(3); wait.slice(0, big ? 2 : 1).forEach((p) => line(w, "⏳ " + p.n + " " + (p.d > 0 ? "Kauf über " : "Verkauf unter ") + px(p.e) + (p.until ? " bis " + hm(p.until) : ""), C.warn, 11)); }',
    '  w.addSpacer();',
    '  if (d.next) line(w, "📅 " + hm(d.next.at) + " " + d.next.c + " " + d.next.t, C.mut, 10);',
    '  if (big && d.last && d.last[0]) line(w, "✉︎ " + hm(d.last[0].at) + " " + d.last[0].title, C.mut, 10);',
    '  if (d.paused && d.paused.length) line(w, "⏸ " + d.paused.join(", "), C.mut, 10);',
    '  line(w, "Stand " + hm(d.now), C.mut, 9);',
    '  return w;',
    '}',
    'const data = await load(), fam = config.widgetFamily || "medium", widget = await build(data, fam);',
    'if (config.runsInWidget) Script.setWidget(widget); else await (fam === "small" ? widget.presentSmall() : widget.presentMedium());',
    'Script.complete();'
  ].join('\n');
}
// ================= Genommen oder nicht: nur echte Positionen zaehlen =================
// take: { id: { v: 1|0, at } } aus der App. Unbeantwortete Signale zaehlen 3 Stunden lang vorsichtshalber mit, danach nicht mehr.
var TAKE_GRACE = 3 * 3600e3;
function takeState(take, p, now){
  var x = take && p && take[p.id]; if (x && (x.v === 1 || x.v === 0)) return x.v === 1 ? 'ja' : 'nein';
  if (p && p.skip) return 'nein';
  return now - ((p && (p.fillAt || p.at)) || 0) < TAKE_GRACE ? 'offen' : 'alt';
}
function takeCounts(take, p, now){ var s = takeState(take, p, now); return s === 'ja' || s === 'offen'; }
// ================= Welche Termine bekommen ein Ergebnis per Push =================
// Jede Zahl mit Prognose in deinen Waehrungen: hoch und mittel immer, bei "niedrig" nur die marktbewegenden Klassiker
var NEWS_KEY = /Empire State|Philly Fed|Unemployment Claims|Retail Sales|PPI|CPI|ISM|PMI|Durable Goods|GDP|PCE|Non-Farm|NFP|JOLTS|Consumer Confidence|UoM|Industrial Production|ZEW|Ifo|Flash|Housing Starts|Building Permits|Pending Home|Existing Home|New Home|Employment Change|Unemployment Rate|Average Hourly|Trade Balance|Factory Orders|Chicago PMI/i;
function newsWanted(e, ccys){
  if (!e || !(ccys || []).length || (ccys || []).indexOf(e.country) < 0) return false;
  if (/Speaks|Testifies|Minutes|Auction|Report$|Statement|Conference|Holiday|Bank Holiday/i.test(e.title || '')) return false;
  if (e.forecast === '' || e.forecast == null) return e.impact === 'High' && /Rate|Decision/i.test(e.title || '');
  return e.impact === 'High' || e.impact === 'Medium' || NEWS_KEY.test(e.title || '');
}
// Titel aus zwei Kalendern zusammenbringen (Forex Factory gegen TradingView)
function newsMatch(a, b){
  var w = function(s){ return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(function(x){ return x.length > 2 && !/^(the|and|index|rate|change|final|prelim|flash|mom|yoy)$/.test(x); }); };
  var A = w(a), B = w(b); if (!A.length || !B.length) return 0; var n = A.filter(function(x){ return B.indexOf(x) >= 0; }).length; return n / Math.min(A.length, B.length);
}
// ================= Zufallszahlen mit festem Startwert (gleiche Eingabe = gleiches Ergebnis) =================
function rng32(seed){ var s = seed >>> 0 || 1; return function(){ s = (s + 0x6D2B79F5) | 0; var x = Math.imul(s ^ (s >>> 15), 1 | s); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }
// ================= Million-Pfad: Monte-Carlo aus deinen echten Ergebnissen (oder der Rueckrechnung) =================
// o: { start, save (Euro je Monat), years, tpm (Trades je Monat), risk (% je Trade), R: [Ergebnisse je Trade in R] oder { mean, sd },
//      fee (Euro je Trade), tax (Satz, 0.26375), free (Freibetrag), target, sims, seed, dd (Rueckgang-Schutz an) }
function millionPath(o){
  var sims = o.sims || 800, months = Math.round((o.years || 10) * 12), rnd = rng32(o.seed || 7), R = o.R, tpm = Math.max(0, o.tpm || 0), target = o.target || 1e6;
  var draw = Array.isArray(R) && R.length ? function(){ return R[Math.floor(rnd() * R.length)]; } : function(){ var u = rnd() || 1e-9, v = rnd(); return (R.mean || 0) + (R.sd || 1) * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  var yrs = Math.ceil(months / 12), at = []; for (var y = 0; y <= yrs; y++) at.push([]);
  var hit = 0, hitM = [], ruin = 0, tax = o.tax != null ? o.tax : 0.26375, free = o.free != null ? o.free : 1000;
  for (var s = 0; s < sims; s++){
    var eq = o.start || 0, peak = eq, yGain = 0, reached = -1, low = eq, ddOn = false; at[0].push(eq);
    for (var m = 1; m <= months; m++){
      var n = Math.floor(tpm) + (rnd() < tpm - Math.floor(tpm) ? 1 : 0);
      for (var k = 0; k < n && eq > 0; k++){
        var rp = (o.risk || 1) / 100 * (o.dd !== false && ddOn ? 0.5 : 1), g = eq * rp * draw() - (o.fee || 0) * 2;
        eq += g; yGain += g; if (eq > peak) peak = eq; var d = peak > 0 ? 1 - eq / peak : 0;
        if (!ddOn && d >= 0.10) ddOn = true; else if (ddOn && d < 0.05) ddOn = false;
      }
      eq += o.save || 0; if (eq < low) low = eq;
      if (m % 12 === 0){ if (yGain > free) eq -= (yGain - free) * tax; yGain = 0; at[m / 12].push(Math.max(0, eq)); }
      if (reached < 0 && eq >= target) reached = m;
      if (eq <= 0){ eq = 0; }
    }
    if (months % 12) at[yrs].push(Math.max(0, eq));
    if (reached >= 0){ hit++; hitM.push(reached); }
    if (low < (o.start || 0) * 0.5) ruin++;
  }
  var q = function(a, p){ if (!a.length) return null; var b = a.slice().sort(function(x, y){ return x - y; }); return b[Math.min(b.length - 1, Math.floor(p * b.length))]; };
  hitM.sort(function(a, b){ return a - b; });
  return { years: at.map(function(a, i){ return { y: i, p10: Math.round(q(a, 0.10)), p50: Math.round(q(a, 0.50)), p90: Math.round(q(a, 0.90)) }; }),
    pHit: hit / sims, medMonths: hitM.length > Math.floor(sims / 2) ? hitM[Math.floor(sims / 2)] : null, pRuin: ruin / sims, sims: sims };
}
// Groesster Hebel: gleiche Rechnung mit je einer Aenderung, Median nach N Jahren (mehr Risiko ist bewusst kein Hebel: das zeigt die Ruin-Tabelle)
function millionLevers(o, yrs){
  var base = Object.assign({}, o, { years: yrs }), med = function(x){ var r = millionPath(x); return r.years[r.years.length - 1].p50; }, b0 = med(base);
  var L = [
    { k: 'save', name: '+100 € Sparrate im Monat', v: med(Object.assign({}, base, { save: (o.save || 0) + 100 })) },
    { k: 'fee', name: 'Ordergebühren halbiert', v: med(Object.assign({}, base, { fee: (o.fee || 0) / 2 })) },
    { k: 'exec', name: 'Bessere Ausführung (+0,05 R je Trade)', v: med(Object.assign({}, base, { R: Array.isArray(o.R) ? o.R.map(function(x){ return x + 0.05; }) : { mean: (o.R.mean || 0) + 0.05, sd: o.R.sd } })) }
  ];
  L.forEach(function(x){ x.gain = x.v - b0; });
  return { base: b0, levers: L.sort(function(a, b){ return b.gain - a.gain; }) };
}
// Bei welchem Risiko je Trade wird es gefaehrlich? (Wahrscheinlichkeit, irgendwann unter 50 % des Starts zu fallen)
function ruinRisk(o, levels){ return (levels || [0.5, 1, 2, 3, 5]).map(function(r){ var x = millionPath(Object.assign({}, o, { risk: r, sims: Math.min(o.sims || 400, 400) })); return { risk: r, pRuin: x.pRuin, p50: x.years[x.years.length - 1].p50 }; }); }
// ================= Kapital nach Leistung: Risiko-Faktor je Strategie aus der Live-Pruefung =================
// Nur kleine, begrenzte Schritte: belegt UND live mindestens so gut wie erwartet -> 1,25; beobachten -> 0,75; Warnung -> 0,5 (pausiert ohnehin)
function allocMult(lc){
  var o = {}; (lc || []).forEach(function(q){ var m = 1;
    if (q.status === 'warnung') m = 0.5; else if (q.status === 'beobachten') m = 0.75;
    else if (q.status === 'ok' && q.nt >= 20 && q.mean != null && q.expMean != null && q.mean >= q.expMean && (q.z == null || q.z >= 0)) m = 1.25;
    if (m !== 1) o[q.g] = m; });
  return o;
}
// ================= Verlustgrenzen wie am Desk: Woche, Monat, Verlustserie =================
// rows: echte Ergebnisse [{ t, eur }], re: Risiko in Euro je Trade, cfg: { wk (R), mo (R), streak }, now
function lossLocks(rows, re, cfg, now){
  cfg = cfg || {}; var wk = cfg.wk > 0 ? cfg.wk : 4, mo = cfg.mo > 0 ? cfg.mo : 8, st = cfg.streak > 0 ? cfg.streak : 3;
  if (!(re > 0)) return { lock: false, wkR: 0, moR: 0, streak: 0 };
  var bp = function(ms){ var p = {}; new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(new Date(ms)).forEach(function(x){ p[x.type] = x.value; }); return p; };
  var n = bp(now), dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(n.weekday), dayStart = function(ms){ var p = bp(ms); return Date.parse(p.year + '-' + p.month + '-' + p.day + 'T00:00:00Z'); };
  var today0 = Date.parse(n.year + '-' + n.month + '-' + n.day + 'T00:00:00Z'), wk0 = today0 - dow * 864e5, mo0 = Date.parse(n.year + '-' + n.month + '-01T00:00:00Z');
  var R = (rows || []).filter(function(x){ return x && x.t && x.eur != null; }).slice().sort(function(a, b){ return a.t - b.t; });
  var wkR = R.filter(function(x){ return dayStart(x.t) >= wk0; }).reduce(function(s, x){ return s + x.eur / re; }, 0);
  var moR = R.filter(function(x){ return dayStart(x.t) >= mo0; }).reduce(function(s, x){ return s + x.eur / re; }, 0);
  var k = 0; for (var i = R.length - 1; i >= 0 && R[i].eur < 0; i--) k++;
  var lastLoss = R.length ? R[R.length - 1].t : 0, out = { lock: false, wkR: Math.round(wkR * 100) / 100, moR: Math.round(moR * 100) / 100, streak: k };
  var nextMon = wk0 + 7 * 864e5, y = +n.year, mm = +n.month, nextMo = Date.UTC(mm === 12 ? y + 1 : y, mm === 12 ? 0 : mm, 1);
  if (moR <= -mo) { out.lock = true; out.kind = 'monat'; out.until = nextMo - 3600e3; out.why = 'Monatsverlust von ' + Math.abs(Math.round(moR * 10) / 10) + ' R erreicht (Grenze ' + mo + ' R). Neue Trades erst im nächsten Monat.'; }
  else if (wkR <= -wk) { out.lock = true; out.kind = 'woche'; out.until = nextMon - 3600e3; out.why = 'Wochenverlust von ' + Math.abs(Math.round(wkR * 10) / 10) + ' R erreicht (Grenze ' + wk + ' R). Neue Trades erst ab Montag.'; }
  else if (k >= st && now - lastLoss < 24 * 3600e3) { out.lock = true; out.kind = 'serie'; out.until = lastLoss + 24 * 3600e3; out.why = k + ' Verluste in Folge. 24 Stunden Pause, dann mit klarem Kopf weiter.'; }
  return out;
}
// ================= Kostenbericht: Einstieg und Ausstieg gegen die Signalkurse, nach Uhrzeit und Produkt =================
// items: [{ t (Signal/Einstieg), prod: 'ko'|'etf', entryR, exitR }] -> Gruppen mit Ø-Kosten in R, Regeln ab 3 Faellen
function costReport(items){
  var hourOf = function(ms){ var p = {}; new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).forEach(function(x){ p[x.type] = x.value; }); return +p.hour * 60 + +p.minute; };
  var slot = function(m){ return m < 540 ? 'vor 9:00' : m < 570 ? '9:00–9:30 (Eröffnung)' : m < 900 ? '9:30–15:00' : m < 960 ? '15:00–16:00 (US-Eröffnung)' : m < 1050 ? '16:00–17:30' : 'ab 17:30 (Abend)'; };
  var G = {}, add = function(k, x){ var g = G[k] = G[k] || { k: k, n: 0, e: 0, ne: 0, x: 0, nx: 0 }; g.n++; if (x.entryR != null){ g.e += x.entryR; g.ne++; } if (x.exitR != null){ g.x += x.exitR; g.nx++; } };
  (items || []).forEach(function(x){ if (!x || (x.entryR == null && x.exitR == null)) return; add('Zeit: ' + slot(hourOf(x.t)), x); add('Produkt: ' + (x.prod === 'ko' ? 'Knock-out' : 'ETF / ohne Hebel'), x); });
  var rows = Object.keys(G).map(function(k){ var g = G[k]; return { k: k, n: g.n, entry: g.ne ? Math.round(g.e / g.ne * 1000) / 1000 : null, exit: g.nx ? Math.round(g.x / g.nx * 1000) / 1000 : null, tot: (g.ne ? g.e / g.ne : 0) + (g.nx ? g.x / g.nx : 0) }; }).sort(function(a, b){ return b.tot - a.tot; });
  var all = (items || []).filter(function(x){ return x && x.entryR != null; }), avg = all.length ? all.reduce(function(s, x){ return s + x.entryR + (x.exitR || 0); }, 0) / all.length : null;
  var rules = rows.filter(function(r){ return r.n >= 3 && avg != null && r.tot > Math.max(0.15, avg * 1.5) && /^Zeit/.test(r.k); }).map(function(r){ return 'Meide ' + r.k.replace('Zeit: ', '') + ': dort kostet dich die Ausführung im Schnitt ' + String(Math.round(r.tot * 100) / 100).replace('.', ',') + ' R je Trade.'; });
  return { rows: rows, avg: avg != null ? Math.round(avg * 1000) / 1000 : null, n: all.length, rules: rules };
}
// ================= Stresstest: offene Positionen im Corona-Crash (März 2020) =================
// Schlimmster Tag damals (gerundet): US-Indizes ca. −12 %, DAX ca. −12 %, Öl ca. −25 %, Gold ca. −5 %, Devisen ca. −2 %, Einzelaktien ca. −15 %.
var STRESS = { idx: 0.12, oil: 0.25, gold: 0.05, fx: 0.02, stock: 0.15 };
function stressClass(y){ y = String(y || ''); return /CL=F|BZ=F|USO|WTI|BRENT|Öl/i.test(y) ? 'oil' : /GC=F|SI=F|XAU|XAG|GLD|Gold|Silber/i.test(y) ? 'gold' : /=X$|USD|EUR|GBP|JPY/.test(y) && !/\^/.test(y) ? 'fx' : /^\^|=F$|SPY|QQQ|DIA|IWM|XL[A-Z]|EW[A-Z]|Index|DAX|Nasdaq|S&P|Dow/i.test(y) ? 'idx' : 'stock'; }
// pos: [{ name, y, dir, entry, stop, risk (Euro), ko (true = Knock-out mit Schwelle am Stop), stake (Euro, fuer ETF) }]
function stressTest(pos){
  var L = (pos || []).map(function(p){ var c = stressClass(p.y || p.name), mv = STRESS[c], stopPct = p.entry > 0 && p.stop > 0 ? Math.abs(p.entry - p.stop) / p.entry : null, risk = +p.risk || 0, loss;
    if (p.dir < 0) mv = mv * 0.6; // Shorts gewinnen im Crash meist; vorsichtig trotzdem eine Gegenbewegung gleicher Groessenordnung annehmen
    if (p.ko) loss = stopPct && mv >= stopPct ? risk * 1.05 : risk * (stopPct ? mv / stopPct : 1); // Knock-out: mehr als der Einsatz geht nicht
    else { var stake = p.stake > 0 ? p.stake : (stopPct ? risk / stopPct : risk); loss = stake * mv; }  // ohne Hebel: der Stop kann ueberrannt werden
    return { name: p.name, cls: c, move: mv, loss: Math.round(loss), plan: Math.round(risk), extra: Math.round(loss - risk) }; });
  var tot = L.reduce(function(s, x){ return s + x.loss; }, 0), plan = L.reduce(function(s, x){ return s + x.plan; }, 0);
  return { rows: L, loss: Math.round(tot), plan: Math.round(plan), extra: Math.round(tot - plan) };
}
// ================= Desk-Bericht: Ergebnis zerlegt in Erwartung, Glueck/Pech, Ausfuehrung, Disziplin =================
// items: gehandelte Signale [{ r (Signal in R), exp (erwartetes R aus der Rueckrechnung), eur (echt) }], re: Euro je R, cost: Gebuehren je Trade, skipEur (Coach), own (eigene Trades Euro)
function deskReport(items, re, cost, skipEur, ownEur){
  var I = (items || []).filter(function(x){ return x && x.r != null; }), sum = function(f){ return I.reduce(function(s, x){ return s + (f(x) || 0); }, 0); };
  var exp = sum(function(x){ return (x.exp || 0) * re; }), luck = sum(function(x){ return (x.r - (x.exp || 0)) * re; }), real = sum(function(x){ return x.eur != null ? x.eur : x.r * re - cost; }), exec = real - sum(function(x){ return x.r * re; });
  var r = function(v){ return Math.round(v); };
  return { n: I.length, erwartung: r(exp), glueck: r(luck), ausfuehrung: r(exec), signale: r(real), ausgelassen: r(-(skipEur || 0)), eigene: r(ownEur || 0), gesamt: r(real + (ownEur || 0)) };
}
// ================= Steuer-Schaetzung (Abgeltungsteuer wie bei Trade Republic) =================
// gains: realisierte Ergebnisse des Jahres in Euro; free: Freibetrag (1.000 €, zusammen veranlagt 2.000 €); kist: Kirchensteuer 8 oder 9 % (0 = keine)
function taxEst(gains, free, kist){
  var net = (gains || []).reduce(function(s, x){ return s + (+x || 0); }, 0), f = free != null ? free : 1000, base = Math.max(0, net - f);
  var k = kist > 0 ? kist / 100 : 0, rate = k ? 0.25 / (1 + 0.25 * k) : 0.25, ab = base * rate, soli = ab * 0.055, ki = ab * k;
  return { net: Math.round(net * 100) / 100, freeLeft: Math.max(0, Math.round((f - Math.max(0, net)) * 100) / 100), base: Math.round(base * 100) / 100, tax: Math.round((ab + soli + ki) * 100) / 100, after: Math.round((net - ab - soli - ki) * 100) / 100, rate: (ab + soli + ki) / (base || 1) };
}
// ================= Knock-out ueber Nacht: wie oft waere die Schwelle in der Haltezeit gerissen? =================
// d1: Tageskerzen [{ o,h,l,c }], ent: Indizes der Einstiegstage, hold: max. Tage, dist: Abstand der Schwelle in ATR, atr: ATR je Index (Array)
function koHitRate(d1, ent, hold, dist, atr){
  var n = 0, hit = 0, gap = 0;
  (ent || []).forEach(function(i){ var a = atr[i]; if (!(a > 0) || i + 1 >= d1.length) return; var bar = d1[i].c - dist * a; n++;
    for (var j = i + 1; j <= Math.min(d1.length - 1, i + hold); j++){ if (d1[j].l <= bar){ hit++; if (d1[j].o <= bar) gap++; break; } } });
  return { n: n, hit: hit, gap: gap, rate: n ? hit / n : null };
}
// ================= Gefahr gegen Ertrag =================
// Je Signal: Erwartung aus der Rueckrechnung (in R) minus Ordergebuehren (in R) minus deine Ausfuehrungskosten ueber der Annahme.
// ex: { mean, unit: 'R'|'%' }, stopPct: Abstand Stop in % (fuer %-Strategien), eur: Risiko in Euro, fee: Euro je Order, execX: zusaetzliche Ausfuehrungskosten in R
function edgeCheck(ex, stopPct, eur, fee, execX){
  if (!ex || ex.mean == null) return null;
  var expR = ex.unit === 'R' ? ex.mean : (stopPct > 0 ? ex.mean / stopPct : null); if (expR == null) return null;
  var feeR = eur > 0 ? 2 * (fee != null ? fee : 1) / eur : 0, exR = Math.max(0, execX || 0), net = expR - feeR - exR;
  return { expR: Math.round(expR * 1000) / 1000, feeR: Math.round(feeR * 1000) / 1000, execR: Math.round(exR * 1000) / 1000, net: Math.round(net * 1000) / 1000, ok: net > 0, thin: net > 0 && net < 0.03,
    minEur: expR - exR - 0.03 > 0 ? Math.ceil(2 * (fee != null ? fee : 1) / (expR - exR - 0.03)) : null };
}
// Gesamtlage: Wann ueberwiegt die Gefahr den Ertrag? Nur Gruende, die belegt Geld kosten (keine Tagesprognose, die gibt es nicht).
// o: { lock, ddOn, dd, warn (Strategien mit Warnung), watch (beobachten), feeR (Gebuehren je Trade in R), edgeR (typischer Vorteil in R), execR (deine Ausfuehrung in R), stressPct (Crash-Test in % vom Konto), nOpen }
function dangerState(o){
  o = o || {}; var red = [], yel = [], pc = function(v){ return String(Math.round(v * 10) / 10).replace('.', ','); };
  if (o.lock) red.push(o.lock);
  if (o.feeR != null && o.edgeR != null && o.feeR >= o.edgeR) red.push('Die Ordergebühren (' + pc(o.feeR * 100) + ' % von R je Trade) sind so hoch wie der ganze Vorteil der Strategien. Bei deinem Risiko je Trade verdient nur Trade Republic.');
  else if (o.feeR != null && o.edgeR != null && o.feeR >= 0.5 * o.edgeR) yel.push('Die Ordergebühren fressen mehr als die Hälfte des Vorteils. Mehr Konto oder weniger, dafür größere Trades helfen.');
  if ((o.warn || 0) >= 2) red.push(o.warn + ' Strategien laufen live deutlich schlechter als in der Rückrechnung.');
  else if ((o.warn || 0) === 1) yel.push('Eine Strategie läuft live deutlich schlechter als in der Rückrechnung (pausiert).');
  if (o.execR != null && o.execR >= 0.3) red.push('Deine Ausführung kostet im Schnitt ' + pc(o.execR) + ' R je Trade, mehr als die Strategien bringen. Erst Einstieg und Ausstieg verbessern.');
  else if (o.execR != null && o.execR >= 0.15) yel.push('Deine Ausführung kostet im Schnitt ' + pc(o.execR) + ' R je Trade. Das frisst einen großen Teil des Vorteils.');
  if (o.stressPct != null && o.stressPct >= 15) red.push('Ein Crash-Tag wie im März 2020 würde dich mit den offenen Positionen ' + pc(o.stressPct) + ' % vom Konto kosten.');
  else if (o.stressPct != null && o.stressPct >= 8) yel.push('Crash-Test: ' + pc(o.stressPct) + ' % vom Konto an einem schlimmen Tag.');
  if (o.ddOn) yel.push('Das Konto liegt ' + pc((o.dd || 0) * 100) + ' % unter dem Hoch, Risiko ist halbiert.');
  if ((o.watch || 0) >= 2) yel.push(o.watch + ' Strategien stehen unter Beobachtung.');
  return { level: red.length ? 'rot' : yel.length ? 'gelb' : 'gruen', red: red, yellow: yel };
}
// Zahl wie man sie in Deutschland tippt: "23.810,5", "23810,5", "23.810" (Tausenderpunkt) oder "4.18"
function parseDe(v){
  var t = String(v == null ? '' : v).replace(/[\s€$%]/g, ''); if (!t) return null;
  if (t.indexOf(',') >= 0) t = t.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
  var n = parseFloat(t); return isFinite(n) ? n : null;
}
// ================= KO-Rechner fuer Stop-Loss und Take-Profit =================
// Rechnet zwischen Basiswert und Schein hin und her, so wie Trade Republic die Werte zeigt.
// p: dir (1 Long/Call, -1 Short/Put), under (Basiswert jetzt), ko (KO-Schwelle), ratio (Bezugsverhaeltnis, optional wenn ask da ist),
//    ask (Schein-Kaufkurs jetzt), bid (Schein-Verkaufskurs jetzt, optional, fuer den Spread), conv (Euro je Einheit der Basiswert-Waehrung),
//    sl, tp (Marken), mode: 'basis' (sl/tp im Basiswert) oder 'schein' (sl/tp als Verkaufskurs des Scheins), riskEur, qty, fee (Euro je Order)
// Stop-Orders bei Trade Republic loesen auf den Verkaufskurs (Geld) des Scheins aus, deshalb sind Order-Kurse Geldkurse.
function koPlan(p){
  var dir = p.dir < 0 ? -1 : 1, u = +p.under, ko = +p.ko, conv = +p.conv > 0 ? +p.conv : 1, ask = +p.ask > 0 ? +p.ask : null, bid = +p.bid > 0 ? +p.bid : null, ratio = +p.ratio > 0 ? +p.ratio : null;
  if (!(u > 0) || !(ko > 0)) return { error: 'fehlt' };
  if ((u - ko) * dir <= 0) return { error: dir > 0 ? 'Bei Long (Call) liegt die KO-Schwelle unter dem Kurs des Basiswerts.' : 'Bei Short (Put) liegt die KO-Schwelle über dem Kurs des Basiswerts.' };
  var derived = false;
  if (!ratio){ if (!ask) return { error: 'Trag das Bezugsverhältnis oder den Kaufkurs des Scheins ein.' }; ratio = ask / ((u - ko) * dir * conv); derived = true; }
  var inner = function(lv){ return Math.max(0, (lv - ko) * dir) * ratio * conv; };
  var prem = ask && !derived ? ask - inner(u) : 0, spread = ask && bid && ask > bid ? ask - bid : 0;
  if (ask && !derived && Math.abs(prem) > 0.5 * ask) return { error: 'Kaufkurs, KO-Schwelle und Bezugsverhältnis passen nicht zusammen. Prüf das Bezugsverhältnis (z. B. 0,01 oder 0,1) und die Währung.' };
  var askAt = function(lv){ var x = inner(lv); return x > 0 ? Math.max(0, x + prem) : 0; }, bidAt = function(lv){ var x = inner(lv); return x > 0 ? Math.max(0, x + prem - spread) : 0; };
  var lvOfBid = function(b){ return ko + dir * (b + spread - prem) / (ratio * conv); };
  var pe = ask || askAt(u), r2 = function(v){ return Math.round(v * 100) / 100; }, slB = null, tpB = null, slLv = null, tpLv = null, sl = +p.sl, tp = +p.tp;
  if (p.mode === 'schein'){ if (sl > 0){ slB = sl; slLv = lvOfBid(sl); } if (tp > 0){ tpB = tp; tpLv = lvOfBid(tp); } }
  else { if (sl > 0){ slLv = sl; slB = bidAt(sl); } if (tp > 0){ tpLv = tp; tpB = bidAt(tp); } }
  var out = { dir: dir, ratio: ratio, ratioDerived: derived, prem: prem, spread: spread, entry: { lv: u, ask: r2(pe), bid: r2(bid || bidAt(u)) }, leverage: pe > 0 ? u * ratio * conv / pe : null, koDist: Math.abs(u - ko) / u, ko: ko, warn: [] };
  if (slLv != null){
    if ((u - slLv) * dir <= 0) return { error: dir > 0 ? 'Der Stop muss unter dem aktuellen Kurs liegen (Long).' : 'Der Stop muss über dem aktuellen Kurs liegen (Short).' };
    out.sl = { lv: slLv, bid: r2(Math.max(0, slB)), pct: pe > 0 ? slB / pe - 1 : null, beyondKo: (slLv - ko) * dir <= 0, gapKo: Math.abs(slLv - ko) / Math.abs(u - slLv) };
    if (out.sl.beyondKo) out.warn.push({ bad: true, t: 'Der Stop liegt hinter der KO-Schwelle. Der Schein ist vorher wertlos, der Stop greift nie. Nimm einen Schein mit weiter entfernter Schwelle oder einen engeren Stop.' });
    else if (out.sl.gapKo < 0.3) out.warn.push({ t: 'Die KO-Schwelle liegt sehr nah hinter dem Stop. Bei einer Kurslücke kann der Schein ausknocken, bevor die Stop-Order ausgeführt ist.' });
    if (!out.sl.beyondKo && out.sl.bid < 0.01) out.warn.push({ bad: true, t: 'Am Stop wäre der Schein fast nichts mehr wert. Stop-Kurs unter 0,01 € geht als Order nicht.' }); }
  if (tpLv != null){
    if ((tpLv - u) * dir <= 0) return { error: dir > 0 ? 'Das Ziel muss über dem aktuellen Kurs liegen (Long).' : 'Das Ziel muss unter dem aktuellen Kurs liegen (Short).' };
    out.tp = { lv: tpLv, bid: r2(tpB), pct: pe > 0 ? tpB / pe - 1 : null }; }
  var fee = +p.fee >= 0 ? +p.fee : 1, lossPer = out.sl && !out.sl.beyondKo ? pe - out.sl.bid : (out.sl ? pe : null), gainPer = out.tp ? out.tp.bid - pe : null;
  if (out.sl && out.tp && lossPer > 0) out.rr = gainPer / lossPer;
  var q = +p.qty > 0 ? Math.floor(+p.qty) : (+p.riskEur > 0 && lossPer > 0 ? Math.floor(Math.max(0, +p.riskEur - 2 * fee) / lossPer) : null);
  if (q != null && q > 0){
    out.qty = q; out.invest = q * pe; out.fees = 2 * fee;
    if (lossPer != null) out.atSl = -q * lossPer - 2 * fee;
    if (gainPer != null) out.atTp = q * gainPer - 2 * fee;
    if (lossPer > 0 && fee > 0 && 2 * fee > 0.2 * q * lossPer) out.warn.push({ bad: 2 * fee >= q * lossPer * 0.5, t: 'Die Ordergebühren (' + (2 * fee).toFixed(0) + ' € für Kauf und Verkauf) sind ' + Math.round(2 * fee / (q * lossPer) * 100) + ' % deines Risikos bis zum Stop. Damit es höchstens 10 % sind, brauchst du mindestens ' + Math.ceil(2 * fee / (0.1 * lossPer)) + ' Stück.' });
  } else if (q === 0 && lossPer > 0) out.warn.push({ bad: true, t: 'Mit deinem Risiko geht sich nicht einmal 1 Stück aus. Ein Stück verliert bis zum Stop ' + lossPer.toFixed(2).replace('.', ',') + ' €.' });
  return out;
}
  return { edgeCheck, dangerState, koHitRate, lossLocks, allocMult, takeState, takeCounts, newsWanted, newsMatch, newsName, newsKind, newsSurprise, newsCalls, newsNum, newsText, riskCluster, riskBudget, groupOf, groupName, dailyGroup, logSym, shadowRun, shadowCost, liveCheck, expOf, ruleSeries, ruleHit, ruleExit, ruleText, ruleId, smaAt, ibs, trProduct, depotText, DEPOT_NAMES, rsi2DailySignals, rsiSeries, atrSeries, PLAY_STOCKS, stockInstrument, confluence, marketContext, scanSetups, scanPullbacks, scanAll, setupName, scanUniverse, gradeMatch, gradeName, parseYahoo, instrumentByKey, biasAt, killzones, berlinFast, simulate, scoreCheck, gradeById, GRADES, INSTRUMENTS };
})();
const MKT_INTERVALS = ['5m', '15m', '30m', '60m', '1h', '1d', '1wk'];
const MKT_RANGES = ['1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y'];
const FF_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
// Ist-Werte der Termine: Wirtschaftskalender von TradingView (die Forex-Factory-Daten haben keine Ist-Werte)
const TV_CAL = 'https://economic-calendar.tradingview.com/events';
const NEWS_CC = { USD: 'US', EUR: 'EU,DE,FR,IT', GBP: 'GB', JPY: 'JP', CAD: 'CA', AUD: 'AU', NZD: 'NZ', CHF: 'CH', CNY: 'CN' };
async function tvCalendar(env, nowMs, ccys) {
  const cc = [...new Set((ccys || []).map((c) => NEWS_CC[c]).filter(Boolean).join(',').split(','))].filter(Boolean).sort().join(',');
  return cachedKV(env, 'mkt:tv:' + cc, 90e3, nowMs, async () => {
    const from = new Date(nowMs - 3 * 3600e3).toISOString(), to = new Date(nowMs + 3600e3).toISOString();
    const r = await fetch(TV_CAL + '?from=' + from + '&to=' + to + '&countries=' + cc, { headers: { Origin: 'https://www.tradingview.com', 'User-Agent': UA['User-Agent'] } });
    if (!r.ok) throw new Error('TV ' + r.status);
    const j = await r.json();
    return (j.result || []).filter((e) => e && e.importance >= -1).map((e) => ({ id: String(e.id), imp: e.importance, title: String(e.title || '').slice(0, 80), indicator: String(e.indicator || '').slice(0, 80), currency: e.currency, country: e.country, category: e.category,
      actual: e.actual, forecast: e.forecast, previous: e.previous, unit: e.unit, scale: e.scale, date: e.date, period: e.period }));
  });
}
const COT_URL = 'https://publicreporting.cftc.gov/resource/6dca-aqww.json';
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; TradeCheck/1.0)', Accept: 'application/json' };
const symOk = (s) => typeof s === 'string' && /^[A-Za-z0-9^=.\-]{1,20}$/.test(s);
async function yahooChart(sym, interval, range) {
  const u = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym) + '?interval=' + interval + '&range=' + range + '&includePrePost=false';
  let r = await fetch(u, { headers: UA, cf: { cacheTtl: interval === '1d' || interval === '1wk' ? 900 : 60, cacheEverything: true } });
  if (r.status === 429 || r.status >= 500) r = await fetch(u.replace('query1.', 'query2.'), { headers: UA });
  return r;
}
async function cachedKV(env, key, maxAgeMs, nowMs, load) {
  const c = env.VS ? await env.VS.get(key, 'json') : null;
  if (c && nowMs - c.at < maxAgeMs) return { data: c.data, at: c.at, cached: true };
  try {
    const data = await load();
    if (env.VS) await env.VS.put(key, JSON.stringify({ at: nowMs, data }));
    return { data, at: nowMs, cached: false };
  } catch (e) {
    if (c) return { data: c.data, at: c.at, cached: true, stale: true };
    throw e;
  }
}
async function getCalendar(env, nowMs) {
  return cachedKV(env, 'mkt:cal', 30 * 60e3, nowMs, async () => {
    // Forex Factory sperrt geteilte Cloudflare-Adressen oft (429); dann die Kopie nehmen, die GitHub alle paar Stunden ablegt
    let j = null, why = '';
    try { const r = await fetch(FF_URL, { headers: UA }); if (r.ok) j = await r.json(); else why = 'FF ' + r.status; } catch (e) { why = 'FF ' + (e && e.message); }
    if (!Array.isArray(j) && env.PAGES_URL) {
      try { const r = await fetch(env.PAGES_URL + 'dienst/calendar.json?t=' + Math.floor(nowMs / 600e3), { headers: UA }); if (r.ok) j = await r.json(); else why += ', Kopie ' + r.status; } catch (e) { why += ', Kopie ' + (e && e.message); }
    }
    if (!Array.isArray(j)) throw new Error('Kalender ' + why);
    return j.filter((e) => e && (e.impact === 'High' || e.impact === 'Medium' || e.impact === 'Low')).slice(0, 400)
      .map((e) => ({ title: String(e.title || '').slice(0, 80), country: String(e.country || '').slice(0, 4), date: e.date, impact: e.impact, forecast: e.forecast || '', previous: e.previous || '' }));
  });
}
async function mkt(request, headers, env, nowMs) {
  if (request.method !== 'GET') return json(405, 'Method not allowed', headers);
  const url = new URL(request.url), q = url.searchParams;
  try {
    if (url.pathname === '/mkt/chart') {
      const sym = q.get('sym'), iv = q.get('interval') || '15m', rg = q.get('range') || '5d';
      if (!symOk(sym) || !MKT_INTERVALS.includes(iv) || !MKT_RANGES.includes(rg)) return json(400, 'Ungültige Abfrage', headers);
      const r = await yahooChart(sym, iv, rg);
      const out = new Headers(headers); out.set('Content-Type', 'application/json'); out.set('Cache-Control', 'no-store');
      return new Response(r.body, { status: r.status, headers: out });
    }
    if (url.pathname === '/mkt/search') {
      const term = (q.get('q') || '').slice(0, 40);
      if (!term.trim()) return json(400, 'Suchbegriff fehlt', headers);
      const r = await fetch('https://query1.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(term) + '&quotesCount=8&newsCount=0&listsCount=0', { headers: UA });
      if (!r.ok) return json(r.status, 'Suche nicht erreichbar', headers);
      const j = await r.json();
      return jsonData({ quotes: (j.quotes || []).filter((x) => x.symbol && /EQUITY|ETF|INDEX|FUTURE|CURRENCY/.test(x.quoteType || '')).map((x) => ({ symbol: x.symbol, name: x.shortname || x.longname || x.symbol, type: x.quoteType, exch: x.exchDisp || x.exchange })) }, headers);
    }
    if (url.pathname === '/mkt/cal') {
      const c = await getCalendar(env, nowMs);
      return jsonData({ events: c.data, at: c.at, stale: !!c.stale }, headers);
    }
    if (url.pathname === '/mkt/cot') {
      const code = q.get('code') || '';
      if (!/^[0-9A-Z]{6}$/.test(code)) return json(400, 'Ungültiger Code', headers);
      const c = await cachedKV(env, 'mkt:cot:' + code, 12 * 3600e3, nowMs, async () => {
        const u = COT_URL + '?cftc_contract_market_code=' + code + '&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=160&$select=report_date_as_yyyy_mm_dd,noncomm_positions_long_all,noncomm_positions_short_all,comm_positions_long_all,comm_positions_short_all,open_interest_all';
        const r = await fetch(u, { headers: UA });
        if (!r.ok) throw new Error('COT ' + r.status);
        const j = await r.json();
        if (!Array.isArray(j)) throw new Error('COT leer');
        return j;
      });
      return jsonData({ rows: c.data, at: c.at, stale: !!c.stale }, headers);
    }
  } catch (e) {
    return json(502, 'Datenquelle nicht erreichbar: ' + String(e && e.message || e).slice(0, 80), headers);
  }
  return json(404, 'Not found', headers);
}
// Eigener Besitzer-Schluessel fuer Trade Check (eigene App auf dem Home-Bildschirm, eigener Speicher)
// Faelschungssicheres Protokoll: jede gesendete Meldung haengt an einer Hash-Kette (jeder Eintrag enthaelt den Hash des vorigen).
// Der Kopf der Kette wird taeglich oeffentlich bei GitHub abgelegt; spaeteres Aendern faellt dann auf.
async function protoAdd(env, t, nowMs, e) {
  const k = 'proto:' + new Date(nowMs).toISOString().slice(0, 7), list = (await env.VS.get(k, 'json')) || [];
  const prev = (t.proto && t.proto.head) || '0'.repeat(64), i = ((t.proto && t.proto.n) || 0) + 1;
  const rec = { i, at: nowMs, id: String(e.id || ''), title: String(e.title || ''), body: String(e.body || ''), prev };
  rec.h = await sha256hex(prev + JSON.stringify([rec.i, rec.at, rec.id, rec.title, rec.body]));
  list.push(rec); await env.VS.put(k, JSON.stringify(list));
  t.proto = { n: i, head: rec.h, at: nowMs, since: (t.proto && t.proto.since) || nowMs };
}
async function checkTradeOwner(env, token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{32,64}$/.test(token)) return false;
  const h = await sha256hex(token), own = await env.VS.get('towner');
  if (!own) { await env.VS.put('towner', h); return true; }
  return own === h;
}
function normAlert(a, nowMs) {
  if (!a || typeof a !== 'object' || !symOk(a.sym)) return null;
  const lo = +a.lo, hi = +a.hi;
  if (!(lo > 0) || !(hi >= lo)) return null;
  const out = { id: String(a.id || '').slice(0, 24) || String(nowMs), sym: a.sym, name: String(a.name || a.sym).slice(0, 30), lo, hi, note: String(a.note || '').slice(0, 60), since: +a.since || nowMs, hit: +a.hit || 0, hitPx: +a.hitPx || 0 };
  // Einstiegs-Alarm mit Szenarien: Richtung, Einstieg, Stop, Ziel, Ablauf, Waehrungen fuer die News-Sperre
  if (a.kind === 'entry' && (a.dir === 1 || a.dir === -1) && +a.entry > 0 && +a.stop > 0 && +a.target > 0) Object.assign(out, { kind: 'entry', dir: a.dir, entry: +a.entry, stop: +a.stop, target: +a.target,
    exp: +a.exp || 0, mode: ['limit', 'stop', 'market'].includes(a.mode) ? a.mode : 'limit', ccy: (Array.isArray(a.ccy) ? a.ccy : []).filter((c) => /^[A-Z]{3}$/.test(c)).slice(0, 4), dec: Math.max(0, Math.min(6, +a.dec || 2)), dead: a.dead ? String(a.dead).slice(0, 20) : '' });
  return out;
}
function normTrade(x) {
  if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !TL.instrumentByKey(x.k)) return null;
  const n = (v) => +v;
  if (!(n(x.entry) > 0) || !(n(x.stop) > 0) || !(n(x.target) > 0) || (x.dir !== 1 && x.dir !== -1)) return null;
  return { id: x.id.slice(0, 24), k: x.k, name: String(x.name || x.k).slice(0, 30), dir: x.dir, entry: n(x.entry), stop: n(x.stop), target: n(x.target), off: +x.off || 0, at: +x.at || 0, ko: +x.ko > 0 ? +x.ko : 0, sig: typeof x.sig === 'string' ? x.sig.slice(0, 60) : null };
}
async function tradeRoute(request, headers, env, nowMs) {
  if (!env.VS) return json(500, 'KV-Speicher fehlt', headers);
  const path = new URL(request.url).pathname;
  if (path === '/trade/key' && request.method === 'GET') return jsonData({ key: (await vapidKeys(env)).pub }, headers);
  if (path === '/trade/proof' && request.method === 'GET') {
    const h = (await env.VS.get('trade', 'json')) || {}, p = h.proto || {};
    return jsonData({ n: p.n || 0, head: p.head || null, at: p.at || null, since: p.since || null }, headers);
  }
  if (path === '/trade/health' && request.method === 'GET') {
    const h = (await env.VS.get('trade', 'json')) || {}, age = h.hb ? Math.round((nowMs - h.hb) / 60e3) : null, wd = h.wd || {};
    const lg = (h.log || []).filter((x) => x && x.at), sentLog = lg.filter((x) => !x.quiet), quiet7 = lg.filter((x) => x.quiet && nowMs - x.at < 7 * 864e5).length;
    // Diagnose ohne persoenliche Daten: Sperre, Gefahr-Stufe, letzte verschickte Meldung, still unterdrueckte Signale
    const diag = { lock: h.lock && h.lock.until > nowMs ? { kind: h.lock.kind || '', until: new Date(h.lock.until).toISOString() } : null, lockSkip: h.lockSkip || 0, gefahr: h.gefahr ? h.gefahr.level : null,
      lastPush: sentLog.length ? new Date(Math.max(...sentLog.map((x) => x.at))).toISOString() : null, quiet7, minWin: h.minWin || 0, quality: h.quality || null, scan: h.scan !== false };
    return jsonData({ ok: age != null && age < 45 && !wd.dataSent, age, push: !!(h.on && validSub(h.sub)), data: !wd.dataSince, dataSince: wd.dataSince || null, news: wd.tv || null, gh: (wd.gh || []).map((g) => g.name + ': ' + g.c), ver: WORKER_VER, diag }, headers);
  }
  if (path === '/trade/widget' && request.method === 'GET') {
    const k = request.headers.get('X-Widget-Key') || '', h = (await env.VS.get('trade', 'json')) || {};
    if (!/^[a-f0-9]{32}$/.test(k) || !h.wkh || h.wkh !== (await sha256hex(k))) return json(403, 'Widget-Schlüssel ungültig. In Trade Check unter Mehr → Homescreen-Widget das Script neu kopieren.', headers);
    return jsonData(await widgetData(env, h, nowMs), headers);
  }
  if (request.method !== 'POST') return json(405, 'Method not allowed', headers);
  let b;
  try { b = await readBody(request); } catch (e) { return json(400, 'Ungültige Anfrage', headers); }
  if (!b || typeof b !== 'object') return json(400, 'Ungültige Anfrage', headers);
  if (!(await checkTradeOwner(env, b.token))) return json(403, 'Trade Check ist schon mit einem anderen Gerät verbunden. Zum Zurücksetzen im KV-Speicher den Eintrag „towner“ löschen.', headers);
  const t = (await env.VS.get('trade', 'json')) || {};
  if (path === '/trade/sync') {
    if (b.sub != null && !validSub(b.sub)) return json(400, 'Ungültiges Push-Abo', headers);
    const old = {}; (t.alerts || []).forEach((a) => { old[a.id] = a; });
    const alerts = (Array.isArray(b.alerts) ? b.alerts : []).slice(0, 20).map((a) => normAlert(a, nowMs)).filter(Boolean)
      .map((a) => old[a.id] && old[a.id].hit && !a.hit ? Object.assign(a, { hit: old[a.id].hit, hitPx: old[a.id].hitPx }) : a)
      .map((a) => old[a.id] && old[a.id].dead && !a.dead ? Object.assign(a, { dead: old[a.id].dead, deadAt: old[a.id].deadAt }) : a);
    // Alles, was der Dienst selbst fuehrt, bleibt erhalten (vorher gingen z. B. der Anleihen-Kauf zum Monatsende und der Korb-Stand verloren)
    const next = Object.assign({}, t, { sub: b.off ? null : (b.sub || t.sub || null), on: b.on !== false,
      ccys: (Array.isArray(b.ccys) ? b.ccys : []).filter((c) => /^[A-Z]{3}$/.test(c)).slice(0, 10),
      kw: (Array.isArray(b.kw) ? b.kw : []).filter((k) => /^[a-z|]{2,40}$/.test(k)).slice(0, 5),
      lead: num(b.lead, 5, 60, 15), kz: b.kz !== false, alerts, sent: t.sent || {},
      watch: (Array.isArray(b.watch) ? b.watch : []).filter((k) => typeof k === 'string' && TL.instrumentByKey(k)).slice(0, 8),
      scan: b.scan !== false, scanAll: !!b.scanAll, quality: ['all', 'a', 'top', 'w60', 'triple', 'mix', 'creme'].includes(b.quality) ? b.quality : 'creme',
      trades: (Array.isArray(b.trades) ? b.trades : []).slice(0, 10).map(normTrade).filter(Boolean),
      tev: t.tev || {}, signals: t.signals || [], scanAt: t.scanAt || {}, bias: t.bias || {}, log: t.log || [], track: t.track || [], trackLog: t.trackLog || [],
      swing: b.swing !== false, dtb: b.dtb !== false, dpm: b.dpm !== false, sw: b.sw !== false, bgreen: b.bgreen !== false, finder: b.finder !== false, tight: !!b.tight, ibsMax1: !!b.ibsMax1, ibsCand: t.ibsCand || null, ibsPick: t.ibsPick || null, radar: t.radar || null, finderSent: t.finderSent || {}, ibsOn: b.ibs !== false, acct: +b.acct || 0, riskP: +b.risk || 0, heat: +b.heat || 5, depotOn: b.depot !== false, ibsPos: t.ibsPos || [], ibsSent: t.ibsSent || {}, depotMonth: t.depotMonth || null, depotLast: t.depotLast || {}, swingPos: t.swingPos || [], swingAt: t.swingAt || {},
      orbOn: b.orb !== false, orbPrep: t.orbPrep || {}, orb: t.orb || null, briefs: t.briefs || {}, brief: b.brief === false ? false : (t.brief && t.brief !== false ? t.brief : null),
      shadowCap: num(b.shadow, 100, 1e7, 1000), fee: num(b.fee, 0, 20, 1), newsRes: b.newsRes !== false, dd: num(b.dd, 0, 1, 0), taken: mergeTaken(t.taken, b.take, nowMs),
      lock: b.lock && +b.lock.until > nowMs ? { until: Math.min(+b.lock.until, nowMs + 40 * 864e5), why: String(b.lock.why || '').slice(0, 220), kind: String(b.lock.kind || '').slice(0, 10) } : null,
      gefahr: b.gefahr && ['gruen', 'gelb', 'rot'].includes(b.gefahr.level) ? { level: b.gefahr.level, why: (Array.isArray(b.gefahr.why) ? b.gefahr.why : []).slice(0, 3).map((x) => String(x).slice(0, 260)), at: nowMs } : null,
      execX: b.gefahr ? num(b.gefahr.execX, 0, 2, 0) : 0,
      minWin: b.minWin === 0.7 ? 0.7 : 0,
      alloc: (() => { const o = {}; if (b.alloc && typeof b.alloc === 'object') Object.keys(b.alloc).slice(0, 40).forEach((g) => { const v = +b.alloc[g]; if (/^[a-z0-9:_-]{1,30}$/i.test(g) && v >= 0.5 && v <= 1.25) o[g] = v; }); return o; })(), wkh: typeof b.wkh === 'string' && /^[a-f0-9]{64}$/.test(b.wkh) ? b.wkh : null });
    // Ereignisse nur fuer noch offene Trades behalten
    const ids = new Set(next.trades.map((x) => x.id)); Object.keys(next.tev).forEach((id) => { if (!ids.has(id)) delete next.tev[id]; });
    await env.VS.put('trade', JSON.stringify(next));
    return jsonData({ ok: true, ver: WORKER_VER, taken: next.taken, winSkip: next.winSkip || {}, active: validSub(next.sub), alerts: next.alerts, signals: next.signals, tev: next.tev, track: next.track, trackLog: next.trackLog.slice(-400), swingPos: next.swingPos, ibsPos: next.ibsPos, autoPos: next.autoPos || [], dtPos: next.dtPos || [], brief: next.brief || null, radar: next.radar || null, log: (t.log || []).slice(-40),
      bak: await env.VS.get('bak:meta', 'json'), proto: next.proto || null, news: (next.newsLog || []).slice(-20), newsStat: next.newsStat || null, lc: next.lc || null, wd: { hb: next.hb || null, dataSince: next.wd && next.wd.dataSince || null, gh: next.wd && next.wd.gh || [], ghAt: next.wd && next.wd.ghAt || null }, now: nowMs }, headers);
  }
  if (path === '/trade/backup') {
    if (typeof b.data !== 'string' || b.data.length < 2 || b.data.length > 580000) return json(400, 'Sicherung leer oder zu groß', headers);
    const day = berlinDay(nowMs), meta = (await env.VS.get('bak:meta', 'json')) || {};
    if (meta.day && meta.day !== day) { const old = await env.VS.get('bak'); if (old) await env.VS.put('bak:prev', old); }
    await env.VS.put('bak', JSON.stringify({ at: nowMs, day, data: b.data }));
    await env.VS.put('bak:meta', JSON.stringify({ at: nowMs, day, size: b.data.length, prevAt: meta.day && meta.day !== day ? meta.at : (meta.prevAt || null) }));
    return jsonData({ ok: true, at: nowMs }, headers);
  }
  if (path === '/trade/restore') {
    const x = await env.VS.get(b.prev ? 'bak:prev' : 'bak', 'json');
    if (!x || !x.data) return json(404, 'Keine Sicherung vorhanden', headers);
    const meta = (await env.VS.get('bak:meta', 'json')) || {};
    return jsonData({ at: x.at, data: x.data, prevAt: meta.prevAt || null }, headers);
  }
  if (path === '/trade/proto') {
    const m = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : new Date(nowMs).toISOString().slice(0, 7);
    return jsonData({ month: m, list: (await env.VS.get('proto:' + m, 'json')) || [], proto: t.proto || null }, headers);
  }
  if (path === '/trade/test') {
    if (!validSub(t.sub)) return json(409, 'Kein Push-Abo gespeichert. Schalte Benachrichtigungen in Trade Check ein.', headers);
    const r = await sendPush(env, t.sub, { title: 'Trade Check', body: 'Test: Benachrichtigungen funktionieren.', tag: 'ttest', url: './' }, nowMs, 600);
    if (r.status === 404 || r.status === 410) { t.sub = null; await env.VS.put('trade', JSON.stringify(t)); }
    return jsonData({ status: r.status, body: r.body }, headers);
  }
  if (path === '/trade/run') return jsonData(await runTrade(env, nowMs), headers);
  return json(404, 'Not found', headers);
}
function berlinClock(ms) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  const p = {}; f.formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
  return { min: (+p.hour) * 60 + (+p.minute), wd: p.weekday };
}
// Handelstag einer Tageskerze: Yahoo stempelt US-Werte zur Eroeffnung (14:30 UTC), Devisen um 23:00 UTC des Vortags
const EU_Y = ['^GDAXI', '^MDAXI', '^STOXX50E', '^FTSE', '^FCHI', '^SSMI', '^AEX', '^IBEX', 'FTSEMIB.MI'];
const dKey = (t) => new Date(t + 3 * 3600e3).toISOString().slice(0, 10);
const hhmm = (ms) => new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
// Belegte Qualitaetsstufe aus der grossen Rueckrechnung (GitHub legt sie woechentlich ab)
async function qualityCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:q', 12 * 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-1h.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const j = await r.json();
      // Kennzahlen ueber den ganzen Zeitraum (Auswahl + Haertetest)
      const stats = {}; (j.grades || []).forEach((g) => { const a = g.all || {}, h = g.hold || {}, n = (a.n || 0) + (h.n || 0); stats[g.id] = n ? { n, mean: ((a.mean || 0) * (a.n || 0) + (h.mean || 0) * (h.n || 0)) / n, win: ((a.win || 0) * (a.n || 0) + (h.win || 0) * (h.n || 0)) / n, hn: h.n || 0, hm: h.mean || 0, hw: h.win || 0 } : null; });
      // Creme de la Creme: nur bestandene Stufen mit mind. 60 % Gewinnern, die auch im Haertetest (letzte 25 %) im Plus waren
      const pool = [...new Set([j.passed ? j.chosen : null].concat(j.passed ? (j.aIds || []) : [], j.w60 || [], j.triple || [], j.extra || []).filter((x) => x && !/:bgreen$/.test(x)))];
      const creme = pool.filter((id) => { const x = stats[id]; return x && x.n >= 40 && x.win >= 0.6 && x.mean > 0 && x.hn >= 10 && x.hm > 0; }).sort((p1, p2) => stats[p2].win - stats[p1].win);
      // B-Setups nur, wenn die Stufe mind. 50 % Gewinner hat und im Haertetest im Plus war
      const bOk = ['sweep', 'pullback'].filter((ty) => { const x = stats[ty + ':bgreen']; return x && x.n >= 40 && x.win >= 0.5 && x.mean > 0 && x.hn >= 10 && x.hm > 0; });
      const dossier = {}; Object.keys(j.dossier || {}).forEach((k) => { dossier[k] = { mgmt: j.dossier[k].mgmt }; });
      // Neue Rueckrechnung mit Teilgewinn (Haelfte bei +1R): Creme = 60 %+, B+ = 50 %+, beide in allen drei Zeitraeumen im Plus
      const statsP = {}; (j.grades || []).forEach((g) => { const b = g.part && g.part.both, h = g.part && g.part.hold; if (b && b.n) statsP[g.id] = { n: b.n, mean: b.mean, win: b.win, hn: h ? h.n : 0, hm: h ? h.mean : 0 }; });
      const hasP = Array.isArray(j.creme);
      return { creme: hasP ? j.creme : creme, bplus: hasP ? (j.bplus || []) : null, statsP: hasP ? statsP : null, cremeAll: j.cremeAll || null, bOk, chosen: j.passed ? j.chosen : null, aIds: j.passed ? (j.aIds || []) : [], w60: j.w60 || [], triple: j.triple || [], extra: j.extra || [], stats, top: j.top || null, good: j.good || null, dossier };
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// Ergebnisse der Forschungs-Strategien (GitHub legt sie woechentlich ab)
async function researchCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:qx', 12 * 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-extra.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const j = await r.json(), stats = {};
      Object.keys(j.sets || {}).forEach((k) => { const a = j.sets[k].all; if (a && a.n) stats[k] = { n: a.n, mean: a.mean, win: a.win, lo: a.lo }; });
      return { swing: j.swing || [], passed: j.passed || [], stats };
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// Weitere Strategien aus Studien (dienst/backtest-more.json, werktags frueh neu gerechnet)
async function moreCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:qm', 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-more.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const j = await r.json(), stats = {}, depot = {};
      Object.keys(j.sets || {}).forEach((k) => { const a = j.sets[k].all; if (a && a.n) stats[k] = { n: a.n, mean: a.mean, win: a.win, lo: a.lo, unit: j.sets[k].unit }; });
      Object.keys(j.depot || {}).forEach((k) => { const d = j.depot[k]; depot[k] = { name: d.name, now: d.now, nowMonth: d.nowMonth, all: d.all, bh: d.bh }; });
      const any = Object.keys(depot)[0];
      // Breite: Maerkte, auf denen RSI-2 bis 2013 bestand und ab 2014 gezaehlt wurde (ohne Asien: Handelszeit passt nicht)
      const ASIA = ['^N225', '^HSI', '^AXJO', 'EWJ', 'FXI'], br = j.breadth && j.sets && j.sets['breit:rsi2'];
      const rsiSel = br && br.swingOk ? j.breadth.markets.filter((m) => m.rsi2 && m.rsi2.sel && !ASIA.includes(m.s)).map((m) => ({ s: m.s, nm: m.nm, cls: m.cls })) : [];
      const iu = j.sets && j.sets['breit:ibs_us'], nm = {}; ((j.breadth && j.breadth.markets) || []).forEach((m) => { nm[m.s] = m.nm; });
      const ibsUS = iu && iu.swingOk ? { ok: true, syms: (iu.syms || []).map((s2) => ({ s: s2, nm: nm[s2] || s2 })) } : null;
      return { passed: j.passed || [], depotPassed: j.depotPassed || [], stats, depot, depotMonth: any ? depot[any].nowMonth : null, rsiSel, ibsUS };
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// Kalender- und Muster-Strategien (backtest-cal.json): was bestanden hat und die Kennzahlen dazu
async function calCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:qc', 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-cal.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const j = await r.json(), stats = {};
      Object.keys(j.sets || {}).forEach((k) => { const a = j.sets[k].all; if (a && a.n) stats[k] = { n: a.n, mean: a.mean, win: a.win, lo: a.lo }; });
      const groups = {}; ['ibs:laender'].forEach((k) => { if (j.sets && j.sets[k] && j.sets[k].syms) groups[k] = j.sets[k].syms; });
      return { passed: j.passed || [], stats, groups };
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// Aktien-Korb (backtest-stocks.json): die 10 staerksten DAX-Aktien, wird am Monatsanfang neu gerechnet
async function korbCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:korb', 3 * 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-stocks.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const k = (await r.json()).korb;
      return k && k.top ? { day: k.day, month: k.month, passed: !!k.passed, top: k.top.map((x) => x.name), in: k.in || [], out: k.out || [], perf: k.perf ? { s: k.perf.s, b: k.perf.b } : null } : {};
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// Sonntags-Suche (backtest-suche.json): bestandene Regeln, die in Bewaehrung live laufen (hoechstens 5)
async function autoCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:qa', 3 * 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-suche.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const j = await r.json();
      return { at: j.at, week: j.week, batch: j.batch || 0, testedTotal: j.testedTotal || 0, space: j.space || 0, found: (j.found || []).map((f) => ({ id: f.id, name: f.name })),
        live: (j.live || []).filter((l) => l && l.rule && Array.isArray(l.rule.c) && Array.isArray(l.syms) && l.stats).slice(0, 7).map((l) => ({ id: String(l.id).slice(0, 80), name: String(l.name).slice(0, 80), text: String(l.text).slice(0, 300), rule: l.rule, syms: l.syms.slice(0, 12), stats: l.stats, tval: +l.tval || 0, since: l.since })) };
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// Positionsgroesse nach Marktlage (backtest-size.json): Ergebnis je Trade nach VIX-Stufe fuer die Tages-Strategien
async function sizeCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:qs', 12 * 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-size.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const j = await r.json(), o = {}; Object.keys(j.sets || {}).forEach((k) => { const s = j.sets[k]; o[k] = { meanR: s.meanR, byVix: (s.byVix || []).map((b) => ({ vix: b.vix, n: b.n, meanR: b.meanR })) }; });
      return o;
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// DAX-Trend-Ausbruch: Kennzahlen aus der Daytrading-Gegenprobe (5-Min-Kerzen seit 2013, Order 20 Min nach der Spanne)
const DTB_ID = 'orb_15_trend_range__1045_v20';
async function dtbCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:dtb', 12 * 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-daytrade-focus.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const j = await r.json(), b = (j.best || []).find((x) => x.id === DTB_ID);
      return b && b.all && b.all.n ? { n: b.all.n, win: b.all.win, mean: b.all.mean, t: b.all.t, sd: b.all.t ? b.all.mean / b.all.t * Math.sqrt(b.all.n) : null, p: b.p, stress: b.stress, years: b.years } : {};
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// DAX-Nachmittag: Kennzahlen aus der Nachmittags-Forschung (Spanne 15:30-16:30, Richtung des Tages, Order ab 16:40, Schluss 17:25)
const DPM_ID = 'pm_930_60_gap_range__1045';
// Liquiditaets-Sweep (Tageskerzen): Tief unter dem 30-Tage-Tief, Schluss wieder darueber, im Aufwaertstrend. Ziel 2 R, Stop unter dem Sweep-Tief, max. 10 Tage.
const SW_ID = 'sw30_t2_h10', SW_N = 30, SW_T = 2, SW_H = 10;
async function swCfg(env, nowMs) {
  try { const c = await cachedKV(env, 'mkt:swcfg', 12 * 3600e3, nowMs, async () => { if (!env.PAGES_URL) return {}; const r = await fetch(env.PAGES_URL + 'dienst/backtest-sweep.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA }); if (!r.ok) return {};
    const j = await r.json(), x = j.res && j.res[SW_ID]; return x && x.pass ? { n: x.all.n, win: x.all.win, mean: x.all.mean, sd: x.all.t ? x.all.mean / x.all.t * Math.sqrt(x.all.n) : null } : {}; }); return c.data || {}; } catch (e) { return {}; }
}
async function dpmCfg(env, nowMs) {
  try {
    const c = await cachedKV(env, 'mkt:dpm', 12 * 3600e3, nowMs, async () => {
      if (!env.PAGES_URL) return {};
      const r = await fetch(env.PAGES_URL + 'dienst/backtest-daytrade-pm.json?t=' + Math.floor(nowMs / 3600e3), { headers: UA });
      if (!r.ok) return {};
      const j = await r.json(), ok = (j.passed || []).some((x) => x.id === DPM_ID), b = (j.best || []).find((x) => x.id === DPM_ID);
      return ok && b && b.all && b.all.n ? { n: b.all.n, win: b.all.win, mean: b.all.mean, t: b.all.t, sd: b.all.t ? b.all.mean / b.all.t * Math.sqrt(b.all.n) : null, p: b.p, stress: b.stress, years: b.years } : {};
    });
    return c.data || {};
  } catch (e) { return {}; }
}
// Knock-out-Hinweis fuer DAX-Signale: Schwelle knapp hinter dem Stop, Scheinpreis bei Bezugsverhaeltnis 100, Stueckzahl fuers Risiko
function koHint(t, p) {
  const r = Math.abs(p.px - p.stop), k2 = p.stop - p.dir * 0.15 * r, lo = Math.min(p.stop, k2), hi = Math.max(p.stop, k2), price = Math.abs(p.px - (p.stop + k2) / 2) / 100;
  const eur = t.acct > 0 && p.risk > 0 && !p.skip ? t.acct * p.risk / 100 : null, n = eur && price > 0 ? Math.floor(eur / price) : null, f0 = (x) => Math.round(x).toLocaleString('de-DE');
  return ' In Trade Republic: DAX → Derivate → Knock-out ' + (p.dir > 0 ? 'Long' : 'Short') + ', KO-Schwelle zwischen ' + f0(lo) + ' und ' + f0(hi) + '. So ein Schein kostet bei Bezugsverhältnis 100 etwa ' + price.toFixed(2).replace('.', ',') + ' €' + (n ? ', für dein Risiko etwa ' + n + ' Stück' : '') + '. Die KO-Schwelle ist dann dein Stop.';
}
// Knock-out ueber Nacht: Wie oft waere eine Schwelle am Notstop (3 ATR) bei gleichen Signalen der letzten Jahre gerissen worden?
function koNightTxt(d1, kind) {
  if (!d1 || d1.length < 230) return '';
  const atr = TL.atrSeries(d1), hold = kind === 'tt' ? 4 : kind === 'd3' ? 7 : 5, ent = [];
  let s200 = 0; for (let i = 0; i < d1.length - 1; i++) { s200 += d1[i].c; if (i >= 200) s200 -= d1[i - 200].c; if (i < 203) continue;
    const c = d1[i], sma = s200 / 200, ib = c.h > c.l ? (c.c - c.l) / (c.h - c.l) : 0.5, mon = new Date(c.t).getUTCDay() === 1;
    const ok = kind === 'tt' ? (mon && c.c < d1[i - 1].c && ib < 0.3) : kind === 'd3' ? (c.c > sma && c.c < d1[i - 1].c && d1[i - 1].c < d1[i - 2].c && d1[i - 2].c < d1[i - 3].c) : (c.c > sma && ib < 0.2);
    if (ok) ent.push(i); }
  const k = TL.koHitRate(d1, ent, hold, 3, atr); if (k.n < 5) return '';
  return ' Knock-out: Schwelle nicht enger als der Notstop (3 ATR). So eine Schwelle wäre bei ' + k.hit + ' von ' + k.n + ' gleichen Signalen der letzten zwei Jahre gerissen worden' + (k.gap ? ', ' + k.gap + '× per Kurslücke über Nacht' : '') + '.' + (k.rate > 0.15 ? ' Das ist oft: lieber ohne Hebel kaufen.' : '');
}
// Gebuehren in R: Kauf und Verkauf je eine Ordergebuehr, geteilt durch das Risiko in Euro
function feeR(t) { return t.acct > 0 && t.riskP > 0 ? 2 * (t.fee != null ? t.fee : 1) / (t.acct * t.riskP / 100) : null; }
const AUTO_NAMES = { '^GSPC': 'S&P 500', '^NDX': 'Nasdaq 100', '^DJI': 'Dow Jones', '^RUT': 'Russell 2000', XLK: 'US-Technologie', XLF: 'US-Finanzen', XLE: 'US-Energie', XLV: 'US-Gesundheit', XLY: 'US-Zykl. Konsum', XLP: 'US-Basiskonsum', XLI: 'US-Industrie', XLB: 'US-Rohstoffe', XLU: 'US-Versorger' };
// Laender-ETFs (US-gehandelt), auf denen IBS als Gruppe bestanden hat
const LAENDER = { EEM: 'Schwellenländer', EWZ: 'Brasilien', EWJ: 'Japan', FXI: 'China', EFA: 'Industrieländer ohne USA', EWG: 'Deutschland (US-ETF)', EWY: 'Südkorea', EWT: 'Taiwan', INDA: 'Indien', EWW: 'Mexiko' };
const laenderUni = (qc) => (qc.passed || []).includes('ibs:laender') ? ((qc.groups || {})['ibs:laender'] || []).filter((s) => LAENDER[s] && !TL.trProduct(s).none).map((s) => ({ k: 'B:' + s, name: LAENDER[s], y: s, dec: 2, type: 'etf', land: true })) : [];
// Handelstage der New Yorker Boerse: Wochentage ohne die festen Feiertage (Regeln der NYSE, Karfreitag ueber das Osterdatum)
function nyseHoliday(key) {
  const y = +key.slice(0, 4), iso = (m, d) => y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0'), wdOf = (m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const nth = (m, wd, n) => { let d = 1; while (wdOf(m, d) !== wd) d++; return iso(m, d + 7 * (n - 1)); }, lastWd = (m, wd) => { let d = new Date(Date.UTC(y, m, 0)).getUTCDate(); while (wdOf(m, d) !== wd) d--; return iso(m, d); };
  const obs = (m, d) => { const w = wdOf(m, d); return w === 6 ? (d > 1 ? iso(m, d - 1) : null) : w === 0 ? iso(m, d + 1) : iso(m, d); };
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, dd = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - dd - g + 15) % 30, i2 = Math.floor(c / 4), k2 = c % 4, l = (32 + 2 * e + 2 * i2 - h - k2) % 7, m2 = Math.floor((a + 11 * h + 22 * l) / 451);
  const em = Math.floor((h + l - 7 * m2 + 114) / 31), ed = ((h + l - 7 * m2 + 114) % 31) + 1, gf = new Date(Date.UTC(y, em - 1, ed) - 2 * 86400e3).toISOString().slice(0, 10);
  return [obs(1, 1), nth(1, 1, 3), nth(2, 1, 3), gf, lastWd(5, 1), y >= 2022 ? obs(6, 19) : null, obs(7, 4), nth(9, 1, 1), nth(11, 4, 4), obs(12, 25)].includes(key);
}
function nyseDaysLeftInMonth(key) {
  let n = 0; for (let t = Date.parse(key + 'T12:00:00Z') + 86400e3; ; t += 86400e3) { const k = new Date(t).toISOString().slice(0, 10); if (k.slice(0, 7) !== key.slice(0, 7)) break; const w = new Date(t).getUTCDay(); if (w >= 1 && w <= 5 && !nyseHoliday(k)) n++; }
  return n;
}
// Produkt bei Trade Republic und Risiko fuer diesen Trade: Obergrenze fuer alle offenen Positionen zusammen (heat, % vom Konto)
// Offene Positionen aller Strategien mit ihrem Risiko (% vom Konto); ausgelassene (skip) zaehlen nicht
// Kurzuebersicht fuers Homescreen-Widget: nur lesen, keine Schluessel, keine Kontodaten
async function widgetData(env, t, nowMs) {
  const age = t.hb ? Math.round((nowMs - t.hb) / 60e3) : null, nm = (p) => String(p.name || p.k || '').slice(0, 18);
  const open = allPos(t).filter((p) => p.state === 'offen' && !p.skip && TL.takeCounts(t.taken, p, nowMs)).sort((a, b) => (b.fillAt || b.at || 0) - (a.fillAt || a.at || 0)).slice(0, 6).map((p) => ({ n: nm(p), d: p.dir === -1 ? -1 : 1, e: +p.entry || null, s: +p.stop || null, at: p.fillAt || p.at || null, q: TL.takeState(t.taken, p, nowMs) === 'offen' ? 1 : 0 }));
  const wait = allPos(t).filter((p) => p.state === 'wartet' && !p.skip && TL.takeState(t.taken, p, nowMs) !== 'nein').slice(0, 4).map((p) => ({ n: nm(p), d: p.dir === -1 ? -1 : 1, e: +(p.px || p.entry) || null, s: +p.stop || null, until: p.expires || p.exp || null }));
  let next = null;
  try { const ccys = t.ccys && t.ccys.length ? t.ccys : ['USD', 'EUR'], cal = (await getCalendar(env, nowMs)).data || [];
    const e = cal.filter((x) => x.impact === 'High' && ccys.includes(x.country) && Date.parse(x.date) > nowMs).sort((a, b) => Date.parse(a.date) - Date.parse(b.date))[0];
    if (e) next = { t: String(e.title || '').slice(0, 40), c: e.country, at: Date.parse(e.date) }; } catch (e) { next = null; }
  const last = (t.log || []).slice(-3).reverse().map((x) => ({ at: x.at, title: String(x.title || '').slice(0, 60) }));
  const paused = Object.keys((t.lc && t.lc.paused) || {}).map((g) => TL.groupName(g));
  return { ok: age != null && age < 45 && !(t.wd && t.wd.dataSince), age, push: !!(t.on && validSub(t.sub)), open, wait, next, last, paused, dd: t.dd || 0, now: nowMs };
}
// Genommen/nicht genommen aus der App (je Signal), 45 Tage behalten
function mergeTaken(old, inc, nowMs) {
  const o = Object.assign({}, old || {});
  if (inc && typeof inc === 'object') Object.keys(inc).slice(0, 400).forEach((id) => { const x = inc[id], v = x && typeof x === 'object' ? x.v : x;
    if (id.length <= 120 && (v === 0 || v === 1)) o[id] = { v, at: x && typeof x === 'object' && +x.at > 0 ? Math.min(+x.at, nowMs) : nowMs }; });
  Object.keys(o).forEach((id) => { if (!o[id] || nowMs - (o[id].at || 0) > 45 * 864e5) delete o[id]; });
  return o;
}
let NOWX = 0;
function allPos(t) { return [].concat(t.swingPos || [], t.ibsPos || [], t.autoPos || [], t.dtPos || [], t.track || []); }
function openRiskOf(t, except) {
  const now = NOWX || Date.now();
  return allPos(t).filter((p) => p.id !== except && !p.skip && (p.state === 'offen' || p.state === 'wartet') && TL.takeCounts(t.taken, p, now))
    .map((p) => ({ y: p.y || TL.logSym(p), risk: p.risk != null ? p.risk : (t.riskP > 0 ? t.riskP : 1), name: p.name, id: p.id }));
}
function openCount(t) { return openRiskOf(t, null).length; }
// Buendel: Maerkte, die zusammen laufen, sind eine Wette. Setzt beim Signal das Risiko der Position (pid) fest.
function riskTxt(t, stopPct, y, pid) {
  const p = pid ? allPos(t).find((q) => q.id === pid) : null, am = p && p.g && t.alloc && t.alloc[p.g] ? t.alloc[p.g] : 1;
  const rp0 = (t.riskP > 0 ? t.riskP : 1) * am, b = TL.riskBudget(openRiskOf(t, pid), y || '', { riskP: rp0, heat: t.heat || 5 }); if (p) { p.risk = b.full ? 0 : b.risk; p.skip = b.full || undefined; if (y && !p.y) p.y = y; }
  const hs = String(b.heat).replace('.', ','), pc = (v) => String(Math.round(v * 100) / 100).replace('.', ',');
  const bund = b.same.length ? ' Bündel ' + b.cluster.name + ': schon offen ' + b.same.slice(0, 4).map((q) => q.name).join(', ') + '. Das ist im Kern dieselbe Wette.' : '';
  if (b.full) return bund + (b.why === 'heat' ? ' ⚠️ Gesamtlimit erreicht: schon ' + pc(b.tot) + ' % vom Konto in offenen Positionen (Grenze ' + hs + ' %). Diesen auslassen oder erst nach einem Ausstieg.' : ' ⚠️ Bündel voll (' + pc(b.cl) + ' % von höchstens ' + pc(b.capC) + ' %): diesen auslassen.');
  const cut = b.risk < rp0 ? ' Nur ' + pc(b.risk) + ' % Risiko statt ' + pc(rp0) + ' % (' + (b.why === 'heat' ? 'Gesamtlimit ' + hs + ' %' : 'Bündel') + ').' : '';
  if (!(t.acct > 0 && t.riskP > 0)) return bund + cut;
  const eur = Math.round(t.acct * b.risk / 100), stake = stopPct > 0 ? Math.round(eur / (stopPct / 100) / 10) * 10 : null;
  return bund + cut + ( ' Risiko: ' + eur + ' €' + (stake ? ', ohne Hebel ca. ' + stake.toLocaleString('de-DE') + ' € Positionsgröße' : '') + '.' + (am > 1 ? ' Risiko ×' + String(am).replace('.', ',') + ': läuft live besser als die Rückrechnung.' : am < 1 ? ' Risiko ×' + String(am).replace('.', ',') + ': läuft live schwächer, darum kleiner.' : '') + (t.dd > 0 ? ' Rückgang-Schutz: halbes Risiko, Konto ' + String(Math.round(t.dd * 1000) / 10).replace('.', ',') + ' % unter dem Hoch.' : '')) + edgeTxt(t, p, stopPct, eur);
}
// Gefahr gegen Ertrag je Signal: Erwartung der Rueckrechnung minus Ordergebuehren minus deine gemessenen Ausfuehrungskosten
function edgeTxt(t, p, stopPct, eur) {
  if (!p || !p.ex) return '';
  const e = TL.edgeCheck(p.ex, stopPct, eur, t.fee != null ? t.fee : 1, t.execX || 0); if (!e) return '';
  const f0 = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2).replace('.', ',');
  if (e.ok) { delete p.edgeBad; return e.thin ? ' Kleiner Vorteil: nach Gebühren' + (e.execR > 0 ? ' und deiner Ausführung' : '') + ' bleiben im Schnitt nur ' + f0(e.net) + ' R je Trade.' + (e.minEur ? ' Ab ca. ' + e.minEur + ' € Risiko je Trade wäre es deutlich mehr.' : '') : ''; }
  p.edgeBad = e.net; const f = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2).replace('.', ',');
  return ' ⚠️ Lohnt nicht: Erwartung nach Kosten ' + f(e.net) + ' R (Rückrechnung ' + f(e.expR) + ' R, Ordergebühren ' + f(-e.feeR) + ' R' + (e.execR > 0 ? ', deine Ausführung ' + f(-e.execR) + ' R' : '') + ').' +  ' Im Schnitt verlierst du damit Geld: auslassen.' + (e.minEur ? ' Ab ca. ' + e.minEur + ' € Risiko je Trade würde es sich lohnen.' : '');
}
function tradeTxt(t, ins, stopPct, pid) {
  const pr = TL.trProduct(ins.y), r = riskTxt(t, stopPct, ins.y, pid);
  if (pr.etf) { const eur = t.acct > 0 && t.riskP > 0 ? t.acct * t.riskP / 100 / (stopPct / 100) : 0;
    return ' Bei Trade Republic: ' + pr.etf + ' (ohne Hebel).' + r + (eur && eur < 3000 ? ' Hinweis: Unter ca. 3.000 € Positionsgröße frisst die Ordergebühr den Vorteil.' : ''); }
  return ' Bei Trade Republic: Knock-out auf ' + (pr.ko || ins.name) + '.' + r;
}
const nyMin = (ms) => { const p = {}; new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; }); return (+p.hour) * 60 + (+p.minute); };
async function runTrade(env, nowMs) {
  if (!env.VS) return { skipped: 'kv' };
  const t = await env.VS.get('trade', 'json');
  if (!t || !t.on || !validSub(t.sub)) return { skipped: 'nosub' };
  t.sent = t.sent || {}; t.log = Array.isArray(t.log) ? t.log : []; NOWX = nowMs;
  const rep = { pushed: 0, checked: 0 };
  let dirty = false, gone = false;
  // Verlustgrenze: einmal Bescheid geben, wenn die App eine Sperre meldet
  if (t.lock && t.lock.until > nowMs && t.lockSent !== t.lock.until) { t.lockSent = t.lock.until; dirty = true;
    try { const r0 = await sendPush(env, t.sub, { title: '🔒 Trade Check: Pause', body: t.lock.why + ' Bis ' + new Date(t.lock.until).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) + ' kommen keine neuen Signale. Laufende Positionen betreue ich weiter.', id: 'lock:' + t.lock.until, url: './', at: nowMs }, nowMs, 3600);
      t.log.push({ id: 'lock:' + t.lock.until, at: nowMs, title: '🔒 Trade Check: Pause', t: t.lock.why }); if (r0.status === 404 || r0.status === 410) t.sub = null; } catch (e) { /* nicht kritisch */ } }
  // Gefahrenlage: einmal melden, wenn sie auf Rot springt (oder sich der Grund aendert)
  { const gz = t.gefahr, gk = gz && gz.level === 'rot' ? 'gef:' + gz.why.join('|').length + ':' + (gz.why[0] || '').slice(0, 40) : null;
    if (gk && t.gefahrSent !== gk && !(t.lock && t.lock.until > nowMs && gz.why.length === 1 && /Verlustgrenze/.test(gz.why[0]))) { t.gefahrSent = gk; dirty = true;
      try { const r0 = await sendPush(env, t.sub, { title: '⛔ Trade Check: Gefahr höher als Ertrag', body: gz.why.join(' ') + ' Neue Signale kommen weiter, aber markiert. Laufende Positionen betreue ich normal.', id: gk, url: './', at: nowMs }, nowMs, 3600);
        t.log.push({ id: gk, at: nowMs, title: '⛔ Gefahr höher als Ertrag', t: gz.why.join(' ') }); if (r0.status === 404 || r0.status === 410) t.sub = null; } catch (e) { /* nicht kritisch */ } }
    else if (!gk && t.gefahrSent) { t.gefahrSent = null; dirty = true; } }
  // Einmalige Korrektur 16.11.2026: nur der Dow-Jones-Trade (IBS) ist wirklich offen, alles andere nicht genommen
  if (!t.mig1611) { t.taken = t.taken || {}; allPos(t).filter((p) => p.state === 'offen' || p.state === 'wartet' || nowMs - (p.exitAt || p.at || 0) < 48 * 3600e3)
    .forEach((p) => { if (!t.taken[p.id]) t.taken[p.id] = { v: p.name === 'Dow Jones' && p.state === 'offen' && !p.skip ? 1 : 0, at: nowMs }; }); t.mig1611 = 1; dirty = true; }
  const send = async (key, msg) => {
    if (t.sent[key] || gone) return false;
    // Folgemeldungen (ausgelöst, Stop, schließen ...) nur fuer Positionen, die du wirklich hast
    const mid = /^[a-z]+:(.+):[a-z0-9]+$/.exec(key), pos0 = mid ? allPos(t).find((q) => q.id === mid[1]) : null;
    if (mid && ((t.taken && t.taken[mid[1]] && t.taken[mid[1]].v === 0) || (pos0 && pos0.skip))) { t.sent[key] = nowMs; dirty = true; return false; }
    // Jede Meldung hat eine Kennung: Antippen oeffnet genau diese Meldung in der App, mit Einstieg, Stop und Ziel
    // Gewinnwahrscheinlichkeit: Trefferquote genau dieser Variante in der Rueckrechnung, steht in Titel und erster Zeile
    if (msg.pw && msg.pw.n && msg.pw.win != null) { const pc = Math.round(msg.pw.win * 100);
      msg = Object.assign({}, msg, { title: (msg.title || 'Trade Check') + ' · ' + pc + ' %', body: 'Gewinnwahrscheinlichkeit ' + pc + ' % (' + msg.pw.n + ' Trades in der Rückrechnung' + (msg.pw.weak ? ', unbelegte Stufe' : '') + '). ' + (msg.body || ''), d: msg.d ? Object.assign({}, msg.d, { pw: Math.round(msg.pw.win * 1000) / 1000, pn: msg.pw.n }) : msg.d }); }
    // Live-Pruefung: Strategie liegt deutlich unter der Rueckrechnung -> Signal kommt, aber als pausiert markiert
    if (msg.g && t.lc && t.lc.paused && t.lc.paused[msg.g]) msg = Object.assign({}, msg, { title: '⏸ ' + (msg.title || 'Trade Check'), body: '⏸ Pausiert: ' + TL.groupName(msg.g, msg) + ' liegt live deutlich unter der Rückrechnung. Nur beobachten, nicht handeln. Der Schatten-Bot verfolgt das Signal weiter. ' + (msg.body || '') });
    // Verlustgrenze erreicht: neue Signale nicht melden (der Schatten-Bot verfolgt sie weiter), laufende Positionen schon
    if (msg.g && !mid && t.lock && t.lock.until > nowMs) { t.sent[key] = nowMs; dirty = true; t.lockSkip = (t.lockSkip || 0) + 1; return false; }
    // 7-von-10-Modus: neue Trade-Signale nur, wenn genau diese Variante in der Rueckrechnung mind. 70 % Gewinner hatte (unbekannt = nicht melden)
    if (t.minWin > 0 && msg.g && msg.d && (msg.d.entry != null || msg.d.stop != null) && !(msg.pw && msg.pw.n && msg.pw.win >= t.minWin)) {
      const pq = allPos(t).find((q) => q.id && (key === q.id || key.endsWith(':' + q.id) || key.indexOf(':' + q.id + ':') >= 0)); if (pq) { pq.skip = true; pq.silent = true; pq.w70 = true; }
      t.sent[key] = nowMs; dirty = true; const wk = berlinDay(nowMs); t.winSkip = t.winSkip || {}; t.winSkip[wk] = (t.winSkip[wk] || 0) + 1; Object.keys(t.winSkip).sort().slice(0, -7).forEach((k) => { delete t.winSkip[k]; });
      t.log.push({ id: key, at: nowMs, title: 'Still (unter ' + Math.round(t.minWin * 100) + ' % Treffer): ' + (msg.title || ''), t: (msg.pw && msg.pw.n ? 'Trefferquote ' + Math.round(msg.pw.win * 100) + ' %. ' : 'Keine belegte Trefferquote. ') + (msg.body || '').slice(0, 400), quiet: 1 }); t.log = t.log.slice(-40);
      return false; }
    // Gefahr hoeher als Ertrag: im Titel sichtbar, damit du es schon auf dem Sperrbildschirm siehst
    const pz0 = msg.g && t.lc && t.lc.paused && t.lc.paused[msg.g];
    if (pz0) { /* pausiert hat Vorrang */ }
    else if (msg.g && !mid && /⚠️ Lohnt nicht/.test(msg.body || '')) msg = Object.assign({}, msg, { title: '⚠️ Lohnt nicht · ' + (msg.title || 'Trade Check') });
    else if (msg.g && !mid && t.gefahr && t.gefahr.level === 'rot') msg = Object.assign({}, msg, { title: '⛔ Gefahr > Ertrag · ' + (msg.title || 'Trade Check'), body: '⛔ Gefahr höher als Ertrag: ' + (t.gefahr.why[0] || '') + ' Heute besser auslassen. ' + (msg.body || '') });
    // neues Signal einer Strategie: kurz bestaetigen lassen, damit Risiko und Folgemeldungen nur fuer echte Positionen gelten
    if (msg.g && !mid && !(t.lc && t.lc.paused && t.lc.paused[msg.g])) msg = Object.assign({}, msg, { body: (msg.body || '') + ' Genommen? Tipp auf die Mitteilung und bestätige es in der App.' });
    const full = Object.assign({ title: 'Trade Check' }, msg, { id: key, url: './?m=' + encodeURIComponent(key), at: nowMs }); delete full.pw; delete full.g; delete full.gn;
    const r = await sendPush(env, t.sub, full, nowMs, 1800);
    t.sent[key] = nowMs; dirty = true;
    t.log.push({ id: key, at: nowMs, title: full.title, t: (msg.body || '').slice(0, 1500), d: msg.d || null }); t.log = t.log.slice(-40);
    try { await protoAdd(env, t, nowMs, { id: key, title: full.title, body: msg.body || '' }); } catch (e) { /* Protokoll darf das Senden nie aufhalten */ }
    if (r.status === 404 || r.status === 410) { t.sub = null; gone = true; }
    else rep.pushed++;
    return true;
  };
  const clk = berlinClock(nowMs), weekday = !['Sat', 'Sun'].includes(clk.wd);
  const dayKey = berlinDay(nowMs);
  // Abgeschlossene Trades: fuer Tagebuch, Schatten-Bot und Live-Pruefung (Einstieg, Ausstieg, Stop-Abstand, Erwartung der Variante)
  // VIX-Hinweis: hohe Unruhe heisst bei diesen Kaufsignalen mehr Vorteil, nicht weniger (Rueckrechnung seit 2000)
  let vixMemo;
  const vixTxt = async (key) => {
    if (vixMemo === undefined) { const v = await candlesOf('^VIX', '1d', '5d'); vixMemo = v && v.length ? v[v.length - 1].c : null; }
    if (vixMemo == null || vixMemo < 20) return '';
    const sc = await sizeCfg(env, nowMs), s = sc[key]; if (!s || !s.byVix) return '';
    const b = s.byVix.find((q) => { const [a, z] = q.vix.split('-'); return vixMemo >= +a && (z === '' || vixMemo < +z); });
    if (!b || !(b.n >= 30) || !(b.meanR > s.meanR)) return '';
    return ' VIX ' + vixMemo.toFixed(1).replace('.', ',') + ': Bei dieser Unruhe brachte das Signal in der Rückrechnung im Schnitt +' + b.meanR.toFixed(2).replace('.', ',') + ' R statt +' + s.meanR.toFixed(2).replace('.', ',') + ' R. Mehr Angst im Markt heißt hier mehr Vorteil, also kein Grund, es auszulassen.';
  };
  const logTrade = (o) => { Object.keys(o).forEach((k) => { if (o[k] === undefined) delete o[k]; }); if (o.g && t.lc && t.lc.paused && t.lc.paused[o.g] && t.lc.paused[o.g] <= (o.t || nowMs)) o.pz = 1; t.trackLog = (t.trackLog || []).concat([o]).slice(-400); };
  const ds = { ok: 0, fail: 0 };
  // 1) Wichtige Termine kurz vorher
  let cal = null;
  const needCal = (t.ccys && t.ccys.length) || t.kz || (t.trades && t.trades.length);
  if (needCal) { try { cal = (await getCalendar(env, nowMs)).data; } catch (e) { cal = null; } }
  if (cal && t.ccys && t.ccys.length) {
    const lead = (t.lead || 15) * 60e3;
    const soon = cal.filter((e) => e.impact === 'High' && t.ccys.includes(e.country)).map((e) => Object.assign({}, e, { t: Date.parse(e.date) }))
      .filter((e) => isFinite(e.t) && e.t > nowMs && e.t - nowMs <= lead);
    const groups = {};
    soon.forEach((e) => { (groups[e.t] = groups[e.t] || []).push(e); });
    for (const ts of Object.keys(groups)) {
      const g = groups[ts], mins = Math.max(1, Math.round((+ts - nowMs) / 60e3));
      const names = g.map((e) => e.country + ' ' + e.title + (e.forecast ? ' (Prognose ' + e.forecast + ')' : '')).join(', ');
      await send('n:' + ts + ':' + g.map((e) => e.country).sort().join(''), { body: 'In ' + mins + ' Min (' + hhmm(+ts) + '): ' + names + '. Starke Ausschläge und breite Spreads möglich.', tag: 'news' });
    }
  }
  // 2) Start der Hauptzeiten (London 08:00, New York 14:30) mit den Terminen des Tages
  if (t.kz && weekday) {
    const zones = [{ k: 'lon', at: 8 * 60, name: 'London-Eröffnung' }, { k: 'ny', at: 14 * 60 + 30, name: 'New-York-Eröffnung' }];
    for (const z of zones) {
      if (clk.min >= z.at && clk.min < z.at + 10) {
        const next = (cal || []).filter((e) => e.impact === 'High' && (!t.ccys || !t.ccys.length || t.ccys.includes(e.country)))
          .map((e) => Object.assign({}, e, { t: Date.parse(e.date) })).filter((e) => e.t > nowMs && e.t - nowMs < 6 * 3600e3).slice(0, 3);
        const txt = next.length ? ' Heute wichtig: ' + next.map((e) => hhmm(e.t) + ' ' + e.country + ' ' + e.title).join(', ') + '.' : ' Keine wichtigen Termine in den nächsten Stunden.';
        await send('kz:' + dayKey + ':' + z.k, { body: z.name + ': Jetzt ist am meisten Bewegung im Markt.' + txt, tag: 'kz' });
      }
    }
  }
  // Kurse je Symbol nur einmal laden
  const cache = {};
  const candlesOf = async (sym, iv, rg) => {
    const key = sym + iv + rg;
    if (key in cache) return cache[key];
    cache[key] = null;
    try { const r = await yahooChart(sym, iv, rg); if (r.ok) cache[key] = TL.parseYahoo(await r.json()); } catch (e) { /* Quelle aus */ }
    if (cache[key] && cache[key].length) ds.ok++; else ds.fail++;
    return cache[key];
  };
  const fmtp = (x, k) => { const i = TL.instrumentByKey(k); return (+x).toFixed(i ? i.dec : 2).replace('.', ','); };
  // 1b) Ergebnisse wichtiger Termine: Ist gegen Prognose, Einschaetzung je Markt nach der ueblichen Reaktion, erste Kursreaktion.
  // 30 Minuten spaeter prueft der Dienst, ob die Einschaetzung gestimmt hat (Trefferbilanz, ehrlich mitgezaehlt).
  if (t.newsRes !== false && weekday) {
    const ccys = t.ccys && t.ccys.length ? t.ccys : ['USD', 'EUR'];
    t.newsLog = Array.isArray(t.newsLog) ? t.newsLog : []; t.newsDone = t.newsDone || {};
    let ffc = cal; if (!ffc) { try { ffc = (await getCalendar(env, nowMs)).data; } catch (e) { ffc = []; } }
    const want = (ffc || []).filter((e) => TL.newsWanted(e, ccys) && nowMs - Date.parse(e.date) >= 0 && nowMs - Date.parse(e.date) < 90 * 60e3);
    const wg = {}; want.forEach((e) => { (wg[Date.parse(e.date) + ':' + e.country] = wg[Date.parse(e.date) + ':' + e.country] || []).push(e); });
    const wgOpen = Object.keys(wg).filter((k) => !t.newsDone['ff:' + k]), recent = wgOpen.length > 0;
    const pend = t.newsLog.filter((x) => !x.ev && nowMs - x.at >= 30 * 60e3 && nowMs - x.at < 4 * 3600e3);
    if (recent) {
      let tv = null; try { tv = (await tvCalendar(env, nowMs, ccys)).data; } catch (e) { tv = null; }
      // je erwartetem Termin (Zeit + Waehrung) die Zahlen von TradingView: gleiche Waehrung, hoechstens 3 Minuten Abstand, Ergebnis da
      const byT = {};
      for (const k of wgOpen.slice(0, 4)) {
        const ff = wg[k], t0 = +k.split(':')[0], cur = k.split(':')[1];
        const tvs = (tv || []).filter((e) => e.currency === cur && Math.abs(Date.parse(e.date) - t0) <= 3 * 60e3 && e.actual != null && e.actual !== '' && !t.newsDone[e.id] && (e.imp >= 0 || ff.some((f) => TL.newsMatch(f.title, e.title) >= 0.5)));
        if (tvs.length) { const sc = (e) => Math.max(...ff.map((f) => TL.newsMatch(f.title, e.title))) * 2 + (e.imp === 1 ? 1 : 0) + (/Core/i.test(e.title) ? 0.1 : 0); byT[k] = tvs.sort((a, b) => sc(b) - sc(a)); continue; }
        if (nowMs - t0 >= 25 * 60e3 && !t.newsDone['miss:' + k]) { t.newsDone['miss:' + k] = nowMs; dirty = true; t.wd = t.wd || {}; t.wd.newsMiss = { at: nowMs, title: ff[0].title };
          await send('nm:' + k, { title: '📰 ' + TL.newsName(ff[0].title) + ': Ergebnis fehlt noch', body: TL.newsName(ff[0].title) + ' (' + cur + ', ' + new Date(t0).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }) + ' Uhr) ist erschienen, aber meine Datenquelle hat die Zahl noch nicht. Ich schicke sie nach, sobald sie da ist (bis 90 Minuten danach).' + (ff[0].forecast ? ' Prognose: ' + ff[0].forecast + '.' : ''), tag: 'newsres', url: './' }); }
      }
      for (const k of Object.keys(byT)) {
        const g = byT[k];
        g.forEach((e) => { t.newsDone[e.id] = nowMs; }); t.newsDone['ff:' + k] = nowMs; dirty = true;
        const ev = g[0], rel = Date.parse(ev.date), su = TL.newsSurprise(ev), tx = TL.newsText(ev, su), arrow = (d) => d > 0 ? '↑' : '↓';
        // erste Reaktion: Kurs jetzt gegen den Schluss der 5-Min-Kerze vor der Zahl
        const react = [], ref = {};
        for (const c of tx.calls.slice(0, 3)) { const c5 = await candlesOf(c.y, '5m', '1d'); if (!c5 || c5.length < 3) continue;
          const pre = c5.filter((x) => x.t + 5 * 60e3 <= rel).pop(), last = c5[c5.length - 1]; if (!pre || last.t < rel) continue;
          ref[c.y] = pre.c; const mv = (last.c / pre.c - 1) * 100; react.push(c.nm + ' ' + (mv >= 0 ? '+' : '−') + Math.abs(mv).toFixed(2).replace('.', ',') + ' %' + (Math.abs(mv) < 0.03 ? '' : (Math.sign(mv) === c.dir ? ' ✓' : ' ✗'))); }
        const stat = t.newsStat || { n: 0, hit: 0 }, others = g.slice(1, 4).map((e) => TL.newsName(e.title) + ' ' + TL.newsNum(e.actual, e) + (e.forecast != null && e.forecast !== '' ? ' (Prognose ' + TL.newsNum(e.forecast, e) + ')' : ''));
        const body = TL.newsName(ev.title) + (ev.period ? ' ' + ev.period : '') + ': ' + TL.newsNum(ev.actual, ev) + ' · Prognose ' + TL.newsNum(ev.forecast, ev) + ' · vorher ' + TL.newsNum(ev.previous, ev) + '. ' +
          (others.length ? 'Dazu: ' + others.join(', ') + '. ' : '') + tx.why +
          (tx.calls.length ? ' Erwartung: ' + tx.calls.map((c) => c.nm + ' ' + arrow(c.dir) + (c.weak ? ' (eher)' : '')).join(', ') + '.' : '') +
          (react.length ? ' Erste Reaktion: ' + react.join(', ') + '.' : '') +
          (stat.n >= 10 ? ' Bisher lag diese Einschätzung 30 Min nach der Zahl in ' + stat.hit + ' von ' + stat.n + ' Fällen richtig.' : '') +
          ' Direkt nach Zahlen springen Spreads auf, oft gibt es eine Gegenbewegung: erst die ersten 5 bis 15 Minuten abwarten.';
        const id = 'nr:' + ev.id;
        t.newsLog.push({ id: ev.id, at: rel, title: TL.newsName(ev.title), cur: ev.currency, actual: ev.actual, forecast: ev.forecast, previous: ev.previous, unit: ev.unit, scale: ev.scale, head: tx.head, calls: tx.calls.map((c) => ({ nm: c.nm, y: c.y, dir: c.dir, weak: c.weak })), ref });
        t.newsLog = t.newsLog.slice(-60);
        await send(id, { title: '📰 ' + tx.head, body, tag: 'newsres', url: './', d: { kind: 'news' } });
      }
    }
    // Auswertung 30 Min nach der Zahl: Richtung je Markt gegen die Einschaetzung (nur deutliche Bewegungen ab 0,05 % zaehlen)
    for (const x of pend) {
      const ev2 = { n: 0, hit: 0, moves: [] };
      for (const c of x.calls) { const c5 = await candlesOf(c.y, '5m', '1d'); if (!c5 || !c5.length) continue;
        const pre = x.ref && x.ref[c.y] ? x.ref[c.y] : (c5.filter((q) => q.t + 5 * 60e3 <= x.at).pop() || {}).c, at30 = c5.filter((q) => q.t <= x.at + 30 * 60e3).pop();
        if (!pre || !at30 || at30.t < x.at + 20 * 60e3) continue; const mv = (at30.c / pre - 1) * 100; ev2.moves.push({ nm: c.nm, mv: Math.round(mv * 100) / 100 });
        if (Math.abs(mv) >= 0.05 && !c.weak) { ev2.n++; if (Math.sign(mv) === c.dir) ev2.hit++; } }
      x.ev = ev2; dirty = true;
      if (ev2.n) { const s2 = t.newsStat || { n: 0, hit: 0 }; s2.n += ev2.n; s2.hit += ev2.hit; t.newsStat = s2; }
    }
    for (const k of Object.keys(t.newsDone)) if (nowMs - t.newsDone[k] > 3 * 86400e3) delete t.newsDone[k];
  }
  // 3) Kurs-Alarme: Preis erreicht deine Zone. Einstiegs-Alarme melden sich nur, wenn der Einstieg noch gueltig ist.
  const open = (t.alerts || []).filter((a) => !a.hit && !a.dead);
  let calA = null;
  if (open.some((a) => a.kind === 'entry')) { try { calA = (await getCalendar(env, nowMs)).data; } catch (e) { calA = null; } }
  const fmtA = (a, v) => Number(v).toFixed(a.dec).replace('.', ',');
  const kill = (a, why) => { a.dead = why; a.deadAt = nowMs; dirty = true; };
  for (const a of open.filter((x) => x.kind === 'entry' && x.exp && nowMs > x.exp)) kill(a, 'abgelaufen');
  const syms = [...new Set(open.map((a) => a.sym))].slice(0, 8);
  for (const sym of syms) {
    const candles = await candlesOf(sym, '5m', '1d');
    if (!candles || !candles.length) continue;
    rep.checked++;
    for (const a of open.filter((x) => x.sym === sym && !x.dead && x.kind === 'entry')) {
      // Kerzen seit dem Anlegen der Reihe nach: was kam zuerst? Ziel (verpasst), hinter dem Stop (ungueltig) oder der Einstieg
      let ev = null;
      for (const x of candles) {
        if (x.t + 5 * 60e3 <= a.since) continue;
        const touch = a.mode === 'stop' ? (a.dir > 0 ? x.h >= a.entry : x.l <= a.entry) : (a.dir > 0 ? x.l <= a.entry : x.h >= a.entry);
        const beyond = a.dir > 0 ? x.l <= a.stop : x.h >= a.stop, tgt = a.dir > 0 ? x.h >= a.target : x.l <= a.target;
        if (beyond && a.mode !== 'stop') { ev = 'ungueltig'; break; }
        if (tgt && a.mode === 'limit' && !touch) { ev = 'verpasst'; break; }
        if (touch) { ev = 'einstieg'; break; }
      }
      if (ev === 'ungueltig' || ev === 'verpasst') { kill(a, ev); continue; }
      if (ev !== 'einstieg') continue;
      // News-Sperre: wichtiger Termin in den naechsten 30 oder letzten 15 Minuten
      const news = (calA || []).filter((e) => e.impact === 'High' && a.ccy.includes(e.country)).map((e) => Object.assign({}, e, { t: Date.parse(e.date) })).find((e) => e.t > nowMs - 15 * 60e3 && e.t - nowMs < 30 * 60e3);
      if (news) { kill(a, 'news'); await send('a:' + a.id + ':news', { body: a.name + ': Einstieg erreicht, aber um ' + hhmm(news.t) + ' kommt ' + news.country + ' ' + news.title + '. Kein gültiger Einstieg. Falls die Order steht: löschen.', tag: 'alert-' + a.id }); continue; }
      const px = candles[candles.length - 1].c;
      a.hit = nowMs; a.hitPx = px; dirty = true;
      await send('a:' + a.id, { title: 'Gültiger Einstieg · ' + a.name, body: a.name + ' ' + (a.dir > 0 ? 'Long' : 'Short') + ': Einstieg ' + fmtA(a, a.entry) + ' erreicht, aktuell ' + fmtA(a, px) + '. SL ' + fmtA(a, a.stop) + ' · TP ' + fmtA(a, a.target) + '. Setup noch gültig, keine wichtigen Termine in den nächsten 30 Min' + (a.exp ? ', gilt bis ' + hhmm(a.exp) : '') + '.', tag: 'alert-' + a.id });
    }
    for (const a of open.filter((x) => x.sym === sym && !x.kind)) {
      const hit = candles.find((x) => x.t + 5 * 60e3 > a.since && x.l <= a.hi && x.h >= a.lo);
      if (hit) {
        const px = candles[candles.length - 1].c;
        a.hit = nowMs; a.hitPx = px; dirty = true;
        await send('a:' + a.id, { body: a.name + ' ist in deiner Zone ' + a.lo + '–' + a.hi + (a.note ? ' (' + a.note + ')' : '') + '. Aktuell ' + px + '. Jetzt Setup prüfen.', tag: 'alert-' + a.id });
      }
    }
  }
  // 4) Offene Trades betreuen: 1R erreicht, nahe am Stop, Stop/Ziel erreicht, News waehrend des Trades
  t.tev = t.tev || {};
  for (const tr of (t.trades || []).slice(0, 8)) {
    const ins = TL.instrumentByKey(tr.k); if (!ins) continue;
    const c = await candlesOf(ins.y, '5m', '5d');
    const ev = t.tev[tr.id] || (t.tev[tr.id] = {});
    const risk = Math.abs(tr.entry - tr.stop);
    if (c && c.length && risk > 0 && !ev.done) {
      let best = 0, worst = 0, doneHow = null, doneAt = 0, donePx = 0;
      for (const x of c) {
        if (x.t + 5 * 60e3 <= tr.at) continue;
        const adv = ((tr.dir > 0 ? x.l : x.h) + tr.off - tr.entry) * tr.dir / risk, fav = ((tr.dir > 0 ? x.h : x.l) + tr.off - tr.entry) * tr.dir / risk;
        if (adv <= -1) { doneHow = 'stop'; doneAt = x.t; donePx = tr.stop; break; }
        if (fav >= (tr.target - tr.entry) * tr.dir / risk) { doneHow = 'ziel'; doneAt = x.t; donePx = tr.target; break; }
        if (fav > best) best = fav; if (adv < worst) worst = adv;
      }
      const last = c[c.length - 1], nowR = ((last.c + tr.off) - tr.entry) * tr.dir / risk;
      const nm = tr.name + ' ' + (tr.dir > 0 ? 'Long' : 'Short');
      if (Math.abs(best) > Math.abs(ev.mfe || 0)) { ev.mfe = Math.round(best * 100) / 100; dirty = true; }
      if (worst < (ev.mae || 0)) { ev.mae = Math.round(worst * 100) / 100; dirty = true; }
      if (doneHow) {
        Object.assign(ev, { done: doneHow, doneAt, donePx }); dirty = true;
        await send('t:' + tr.id + ':' + doneHow, { body: nm + ': ' + (doneHow === 'ziel' ? 'Ziel ' + fmtp(tr.target, tr.k) + ' erreicht (+' + ((tr.target - tr.entry) * tr.dir / risk).toFixed(1).replace('.', ',') + 'R).' : 'Stop ' + fmtp(tr.stop, tr.k) + ' erreicht (−1R).') + ' Tippe, um es ins Tagebuch zu übernehmen.', tag: 'trade-' + tr.id });
      } else {
        if (best >= 1 && !ev.r1) { ev.r1 = nowMs; dirty = true; await send('t:' + tr.id + ':r1', { body: nm + ' ist 1R im Plus (' + fmtp(last.c + tr.off, tr.k) + '). Stop auf Einstand ' + fmtp(tr.entry, tr.k) + ' ziehen, dann kann der Trade nicht mehr verlieren.', tag: 'trade-' + tr.id }); }
        if (tr.ko > 0 && !ev.ko) {
          const gap = ((last.c + tr.off) - tr.ko) * tr.dir;
          if (gap <= risk * 0.5) { ev.ko = nowMs; dirty = true; await send('t:' + tr.id + ':ko', { body: nm + ': Der Kurs ist nur noch ' + fmtp(gap, tr.k) + ' von der KO-Schwelle ' + fmtp(tr.ko, tr.k) + ' entfernt. Bei Berührung ist der Schein wertlos.', tag: 'trade-' + tr.id }); }
        }
        if (nowR <= -0.75 && !ev.near) { ev.near = nowMs; dirty = true; await send('t:' + tr.id + ':near', { body: nm + ' steht kurz vor dem Stop (' + fmtp(last.c + tr.off, tr.k) + ', Stop ' + fmtp(tr.stop, tr.k) + '). Plan einhalten, Stop nicht verschieben.', tag: 'trade-' + tr.id }); }
      }
    }
    // News waehrend des Trades
    if (cal && !ev.done) {
      const lead = (t.lead || 15) * 60e3;
      const nx = cal.filter((e) => e.impact === 'High' && ins.ccy.includes(e.country)).map((e) => Object.assign({}, e, { t: Date.parse(e.date) })).find((e) => e.t > nowMs && e.t - nowMs <= lead);
      if (nx) await send('t:' + tr.id + ':n' + nx.t, { body: 'In ' + Math.max(1, Math.round((nx.t - nowMs) / 60e3)) + ' Min: ' + nx.country + ' ' + nx.title + '. Dein ' + tr.name + '-Trade ist offen: Teilgewinn nehmen oder Stop nachziehen?', tag: 'trade-' + tr.id });
    }
  }
  // 8) ORB "Stocks in Play" (Barbon/Aziz/Zarattini 2024): erste 5-Min-Kerze nach der US-Eroeffnung, nur Aktien mit hohem
  // relativem Volumen. Nachts: Durchschnittsvolumen der Eroeffnungskerze (14 Tage), Tages-ATR und Tagestrend vorbereiten.
  let orbBusy = false;
  if (t.orbOn !== false) {
    const qx = await researchCfg(env, nowMs), ps = (qx.passed || []).filter((x) => /^orbplay:/.test(x));
    t.orbPrep = t.orbPrep || {};
    if (ps.length && (clk.min >= 23 * 60 || clk.min < 2 * 60)) {
      const due = TL.PLAY_STOCKS.filter((s) => nowMs - ((t.orbPrep[s] || {}).at || 0) > 18 * 3600e3).slice(0, 6);
      for (const s of due) {
        const m5 = await candlesOf(s, '5m', '1mo'), d1 = await candlesOf(s, '1d', '1y');
        const o = { at: nowMs }; t.orbPrep[s] = o; dirty = true; rep.orbPrep = (rep.orbPrep || 0) + 1;
        if (!m5 || !d1 || d1.length < 60) continue;
        const seen = {}, firsts = [];
        for (const x of m5) { const k = TL.berlinFast(x.t).key; if (!seen[k]) { seen[k] = 1; firsts.push(x.v); } }
        const f14 = firsts.slice(-14); if (f14.length < 5) continue;
        const dd = d1.slice(-15); let tr = 0;
        for (let k = 1; k < dd.length; k++) tr += Math.max(dd[k].h - dd[k].l, Math.abs(dd[k].h - dd[k - 1].c), Math.abs(dd[k].l - dd[k - 1].c));
        Object.assign(o, { v: f14.reduce((a, b) => a + b, 0) / f14.length, atr: tr / 14, b: TL.biasAt(d1, '9999-12-31'), last: TL.berlinFast(d1[d1.length - 1].t + 12 * 3600e3).key });
      }
    }
    // Eroeffnung (US 15:30, in Umstellungswochen 14:30): in Paketen zu 15 Aktien die erste Kerze holen, dann die Top 3 melden
    if (ps.length && weekday && clk.min >= 14 * 60 + 35 && clk.min < 16 * 60 + 15) {
      if (!t.orb || t.orb.day !== dayKey) { t.orb = { day: dayKey, got: {}, done: false }; dirty = true; }
      const ready = TL.PLAY_STOCKS.filter((s) => { const o = t.orbPrep[s]; return o && o.v > 0 && nowMs - o.at < 4 * 86400e3; });
      if (!t.orb.done) {
        orbBusy = true;
        const todo = ready.filter((s) => !(s in t.orb.got)).slice(0, 15);
        let firstT = t.orb.firstT || 0;
        for (const s of todo) {
          const c = await candlesOf(s, '5m', '1d'); if (!c || !c.length) continue;
          const bars = c.filter((x) => TL.berlinFast(x.t).key === dayKey);
          if (!bars.length || bars[0].t + 5 * 60e3 > nowMs || bars.length < 2) continue; // Eroeffnungskerze noch nicht fertig
          const f = bars[0], o = t.orbPrep[s], dir = f.c > f.o ? 1 : (f.c < f.o ? -1 : 0);
          firstT = firstT || f.t; dirty = true;
          if (!dir || f.c < 5 || o.atr < 0.5) { t.orb.got[s] = null; continue; }
          const entry = dir > 0 ? f.h : f.l, risk = 0.1 * o.atr, last = bars[bars.length - 1].c;
          t.orb.got[s] = { dir, entry, stop: entry - dir * risk, risk, rvol: Math.round(f.v / o.v * 10) / 10, b: o.b, t: f.t + 5 * 60e3, past: (last - entry) * dir > 0, px: last };
        }
        t.orb.firstT = firstT;
        const all = ready.every((s) => s in t.orb.got), late = firstT && nowMs > firstT + 30 * 60e3;
        if (all || late) {
          t.orb.done = true; dirty = true;
          const trendOnly = !ps.includes('orbplay:top3_rvol2');
          const top = Object.keys(t.orb.got).filter((s) => t.orb.got[s]).map((s) => Object.assign({ s }, t.orb.got[s])).sort((a, b) => b.rvol - a.rvol).slice(0, 3)
            .filter((g) => g.rvol >= 2 && (!trendOnly || g.b === g.dir));
          t.orb.top = top.map((g) => g.s);
          const st0 = qx.stats && qx.stats[trendOnly ? 'orbplay:top3_trend' : 'orbplay:top3_rvol2'];
          t.signals = Array.isArray(t.signals) ? t.signals : []; t.track = Array.isArray(t.track) ? t.track : [];
          const exp = (firstT || nowMs) + (6 * 60 + 20) * 60e3; // ca. 15 Min vor US-Schluss
          for (const g of top) {
            const ins = TL.stockInstrument(g.s), id = ins.k + ':orbplay:' + dayKey, target = g.entry + g.dir * g.risk * 100, ko = g.stop - g.dir * g.risk * 0.5;
            if (t.signals.some((x) => x.id === id)) continue;
            t.signals.unshift({ id, type: 'orbplay', mode: 'stop', k: ins.k, name: ins.name, t: g.t, dir: g.dir, entry: g.entry, stop: g.stop, target: g.entry + g.dir * g.risk * 10, ko, rr: 0, sweep: 'Eröffnungskerze', withBias: g.b === g.dir, bias: g.b, expires: exp, cls: 'ORB', rvol: g.rvol, top: false });
            t.track.push({ id, k: ins.k, y: ins.y, name: ins.name, dir: g.dir, mode: 'stop', entry: g.entry, stop: g.stop, target, ko, t: g.t, expires: exp, cls: 'ORB', grade: trendOnly ? 'orbplay:top3_trend' : 'orbplay:top3_rvol2', be: false, state: 'wartet', at: nowMs, g: 'orb', ex: TL.expOf(st0, 'R') });
            const f2 = (x) => (+x).toFixed(2).replace('.', ',');
            await send('o:' + id, { g: 'orb', d: { k: ins.k, dir: g.dir, entry: g.entry, stop: g.stop, target, kind: 'orb' }, title: 'ORB Stocks in Play · ' + ins.name, body: ins.name + ' ' + (g.dir > 0 ? 'Long' : 'Short') + ': ' + String(g.rvol).replace('.', ',') + '-faches Volumen in der ersten 5-Min-Kerze' + (g.b === g.dir ? ', mit Tagestrend' : ', gegen den Tagestrend') + '. ' + (g.dir > 0 ? 'Kauf-Stopp ' : 'Verkaufs-Stopp ') + f2(g.entry) + ' · Stop ' + f2(g.stop) + ' (0,1 Tages-ATR). Kein festes Ziel: laufen lassen, ca. 21:45 schließen. ' + (g.past ? 'Achtung: Kurs ist schon drüber (' + f2(g.px) + '). Nicht hinterherkaufen, nur wenn er zurückkommt. ' : '') + 'Strategie mit wenigen großen Gewinnern: die meisten Trades enden mit −1R.' + riskTxt(t, 0, ins.y, id) + (st0 && st0.n ? ' Rückrechnung: ' + st0.n + ' Trades, ' + Math.round(st0.win * 100) + ' % Gewinner, Ø ' + (st0.mean >= 0 ? '+' : '') + st0.mean.toFixed(2).replace('.', ',') + ' R.' : ''), tag: 'orb-' + ins.k, url: './?sig=' + encodeURIComponent(id) });
          }
          t.signals = t.signals.slice(0, 30); t.track = t.track.slice(-20);
        }
      }
    }
  }
  // 5) Setup-Scanner in den Hauptzeiten: Sweep -> CHoCH -> FVG auf 1-Std-Kerzen (in der Rueckrechnung ueber 2 Jahre deutlich besser als 15 Min)
  if (t.scan !== false && weekday && !orbBusy) {
    t.scanAt = t.scanAt || {}; t.bias = t.bias || {}; t.signals = Array.isArray(t.signals) ? t.signals : [];
    const keys = [...new Set(TL.scanUniverse().map((i) => i.k).concat((t.watch || []).filter((k) => /^S:/.test(k))))];
    const due = keys.map((k) => TL.instrumentByKey(k)).filter((ins) => ins && TL.killzones(ins).some((z) => clk.min >= z[0] && clk.min < z[1] + 75) && nowMs - (t.scanAt[ins.k] || 0) >= 14 * 60e3)
      .sort((a, b) => (t.scanAt[a.k] || 0) - (t.scanAt[b.k] || 0)).slice(0, 6);
    for (const ins of due) {
      t.scanAt[ins.k] = nowMs; dirty = true; rep.scanned = (rep.scanned || 0) + 1;
      const d1 = await candlesOf(ins.y, '1d', '1y');
      if (d1 && d1.length && (!t.bias[ins.k] || t.bias[ins.k].day !== dayKey)) t.bias[ins.k] = { day: dayKey, b: TL.biasAt(d1, dayKey) };
      const bias = t.bias[ins.k] ? t.bias[ins.k].b : 0;
      const c = await candlesOf(ins.y, '60m', '1mo');
      if (!c || c.length < 60) continue;
      const sigs = TL.scanAll(c, { instr: ins, d1, bar: 3600e3, from: c.length - 3 }).filter((g) => g.day === dayKey && nowMs - g.t < 80 * 60e3 && g.t < nowMs + 60e3);
      for (const g of sigs) {
        const sim = TL.simulate(g, c, 0);
        if (sim.how === 'verpasst' || (sim.filled && sim.r != null)) continue;
        const id = ins.k + ':' + (g.type || 'sweep') + ':' + g.t;
        if (t.signals.some((x) => x.id === id)) continue;
        const ko = g.stop - g.dir * g.risk * 0.5;
        g.bias = bias; g.withBias = bias === g.dir;
        Object.assign(g, TL.marketContext(dayKey, ins, g.dir, await candlesOf('^VIX', '1d', '6mo'), await candlesOf('DX-Y.NYB', '1d', '1y')));
        // Smart Money, Elliott und Fibonacci fuer dieses Signal
        let cf = null; try { cf = TL.confluence(g, c.slice(Math.max(0, g.i - 300), g.i + 1)); } catch (e) { cf = null; }
        if (cf) Object.assign(g, { conf: cf.score, cOte: cf.ote, cEw: cf.ew, cOb: cf.ob, cFib: cf.fib, cPd: cf.pd });
        const q = await qualityCfg(env, nowMs);
        const m15 = await candlesOf(ins.y, '15m', '5d');
        let calNow = null; try { calNow = (await getCalendar(env, nowMs)).data; } catch (e) { calNow = null; }
        let chk = null; try { chk = TL.scoreCheck({ instr: ins, dir: g.dir, entry: g.entry, stop: g.stop, target: g.target, now: nowMs, d1, h1: c, m15: m15 && m15.length ? m15 : null, events: calNow }); } catch (e) { chk = null; }
        const ampel = chk && !chk.error ? chk.ampel : null;
        const newsSoon = (calNow || []).some((e) => e.impact === 'High' && ins.ccy.includes(e.country) && Date.parse(e.date) > nowMs - 15 * 60e3 && Date.parse(e.date) - nowMs < 60 * 60e3);
        const aId = q.chosen || 'sweep:trend_liq_rr', bIds = (q.chosen ? (q.aIds || []) : ['sweep:trend_liq']).filter((x) => !/:bgreen$/.test(x)); // B grün bleibt B
        const bHit = bIds.find((id) => TL.gradeMatch(id, g, ampel));
        const wHit = (q.w60 || []).find((id) => TL.gradeMatch(id, g, ampel));
        const tHit = (q.triple || []).find((id) => TL.gradeMatch(id, g, ampel));
        const eHit = (q.extra || []).find((id) => TL.gradeMatch(id, g, ampel));
        const cls = newsSoon ? 'B' : (TL.gradeMatch(aId, g, ampel) ? 'A+' : (bHit ? 'A' : 'B'));
        // B-Setup nur mit gruener Ampel, Einstieg in Premium/Discount, Ziel an Liquiditaet und CRV ab 2
        const bgId = (g.type || 'sweep') + ':bgreen', bgHit = !newsSoon && cls === 'B' && TL.gradeMatch(bgId, g, ampel);
        const cHit = newsSoon ? null : (q.creme || []).find((x) => TL.gradeMatch(x, g, ampel)), bgGood = (q.bOk || []).includes(g.type || 'sweep');
        const pHit = newsSoon || cHit || !q.bplus ? null : q.bplus.find((x) => TL.gradeMatch(x, g, ampel)), SP = q.statsP || q.stats || {};
        let pwG = null; { const ty = (g.type || 'sweep') + ':'; Object.keys(SP).forEach((gid) => { const x = SP[gid]; if (gid.indexOf(ty) === 0 && x && x.n >= 40 && !/:bgreen$/.test(gid) && TL.gradeMatch(gid, g, ampel) && (!pwG || x.n < pwG.n)) pwG = { n: x.n, win: x.win, id: gid }; }); }
        const sig = { pw: pwG ? { n: pwG.n, win: Math.round(pwG.win * 1000) / 1000 } : null, id, type: g.type || 'sweep', mode: g.mode || 'limit', k: ins.k, name: ins.name, t: g.t, dir: g.dir, entry: g.entry, stop: g.stop, target: g.target, ko, rr: Math.round(g.rr * 10) / 10, sweep: g.sweep, level: g.level, withBias: g.withBias, liqTarget: g.liqTarget, bias, expires: g.expires, filled: sim.filled,
          ampel, score: chk && chk.score != null ? Math.round(chk.score * 10) / 10 : null, cls, top: cls === 'A+', conf: cf ? { score: cf.score, max: cf.max, items: cf.items, ew: cf.ew ? cf.ew.phase : null } : null, extra: !newsSoon && !!eHit, newsSoon, w60: !newsSoon && !!wHit, wGrade: wHit || null, triple: !newsSoon && !!tHit, tGrade: tHit || null, bg: bgHit, creme: !!cHit, cGrade: cHit || null, cWin: cHit && SP[cHit] ? Math.round(SP[cHit].win * 1000) / 1000 : null, bp: !!pHit, pGrade: pHit || null, pWin: pHit && SP[pHit] ? Math.round(SP[pHit].win * 1000) / 1000 : null, tp1: g.entry + g.dir * Math.abs(g.entry - g.stop), vix: g.vix != null ? Math.round(g.vix * 10) / 10 : null, usdOk: g.usdOk };
        t.signals.unshift(sig); t.signals = t.signals.slice(0, 30); dirty = true;
        const late = clk.min >= 16 * 60 && t.bgreen !== false;
        const mixLbl = t.quality === 'creme' ? (sig.creme ? 'Crème' : (q.bplus ? (sig.bp && late ? 'B+' : null) : (sig.bg && bgGood && late ? 'B grün' : null))) : sig.triple ? '3× geprüft' : (sig.w60 ? '60 %+' : (cls !== 'B' ? cls : (sig.extra ? 'NR7' : (sig.bg && t.bgreen !== false && clk.min >= 16 * 60 ? 'B grün' : null))));
        const want = (t.quality === 'mix' || t.quality === 'creme') ? !!mixLbl : t.quality === 'triple' ? sig.triple : t.quality === 'w60' ? sig.w60 : t.quality === 'all' ? ((sig.type === 'sweep' || sig.type === 'pullback') && (sig.withBias || t.scanAll)) : (t.quality === 'a' ? cls !== 'B' : cls === 'A+');
        if (want && (t.quality === 'creme' || cls !== 'B' || sig.w60 || sig.triple || sig.extra || (sig.bg && t.quality === 'mix' && mixLbl === 'B grün'))) {
          const gSel = t.quality === 'creme' ? (sig.creme ? cHit : (pHit || bgId)) : t.quality === 'mix' ? (sig.triple ? tHit : (sig.w60 ? wHit : (cls === 'A+' ? aId : (cls === 'A' ? bHit : (eHit || bgId))))) : t.quality === 'triple' ? tHit : (sig.w60 && t.quality === 'w60' ? wHit : (cls === 'A+' ? aId : bHit));
          const dz = q.dossier && q.dossier[gSel];
          t.track = Array.isArray(t.track) ? t.track : [];
          t.track.push({ id, k: ins.k, y: ins.y, name: ins.name, dir: g.dir, mode: g.mode || 'limit', entry: g.entry, stop: g.stop, target: g.target, ko, t: g.t, expires: g.expires, cls, grade: gSel,
            be: !!(dz && dz.mgmt === 'be'), part: true, state: 'wartet', at: nowMs, pw: sig.pw, g: TL.groupOf({ cls }), ex: sig.pw && sig.pw.win > 0 ? { win: sig.pw.win, unit: 'R', n: sig.pw.n } : null });
          if (t.quality === 'w60') t.track[t.track.length - 1].cls = '60 %+';
          if (t.quality === 'triple') t.track[t.track.length - 1].cls = '3× geprüft';
          if (t.quality === 'mix' || t.quality === 'creme') t.track[t.track.length - 1].cls = mixLbl;
          t.track = t.track.slice(-20);
        }
        if (want) {
          const gid = t.quality === 'creme' ? (sig.creme ? cHit : (pHit || bgId)) : t.quality === 'mix' ? (sig.triple ? tHit : (sig.w60 ? wHit : (cls === 'A+' ? aId : (cls === 'A' ? bHit : (eHit || bgId))))) : t.quality === 'triple' ? tHit : t.quality === 'w60' ? wHit : (cls === 'A+' ? aId : (cls === 'A' ? bHit : ''));
          const gs = t.quality === 'creme' && q.statsP ? q.statsP[gid] : (q.stats && q.stats[gid]);
          if (gs && gs.n) t.track[t.track.length - 1].pw = { n: gs.n, win: Math.round(gs.win * 1000) / 1000 };
          const short = { ote: 'OTE', pd: g.dir > 0 ? 'Discount' : 'Premium', ob: 'Order Block', fvgz: 'FVG', fib: 'Fib-Ziel', ew: 'Elliott' };
          const confTxt = cf ? ' SMC/Elliott/Fib ' + cf.score + '/' + cf.max + ': ' + cf.items.filter((x) => x.ok).map((x) => short[x.k] + (x.k === 'ew' && cf.ew ? ' (' + cf.ew.phase + ')' : '') + ' ✓').join(', ') + (cf.items.some((x) => !x.ok) ? '; fehlt: ' + cf.items.filter((x) => !x.ok).map((x) => short[x.k]).join(', ') : '') + '.' : '';
          const proof = gs && gs.n ? (t.quality === 'creme' && q.statsP ? ' Mit Teilgewinn bisher: ' : ' Bisher: ') + gs.n + ' Trades, ' + Math.round(gs.win * 100) + ' % Gewinner, Ø ' + (gs.mean >= 0 ? '+' : '') + gs.mean.toFixed(2).replace('.', ',') + ' R.' + (gs.win < 0.6 && mixLbl !== 'B+' ? ' ⚠️ Unter deiner 60-%-Marke.' : '') : '';
          const bgTxt = mixLbl === 'B grün' ? ' B-Setup mit allen Pflicht-Bedingungen: Ampel grün ✓, ' + (g.dir > 0 ? 'Discount' : 'Premium') + ' ✓, Ziel an Liquidität ✓, CRV ' + g.rr.toFixed(1).replace('.', ',') + ' ✓.' + (gs && gs.n ? '' : ' Diese Stufe wird ab der nächsten Rückrechnung gemessen.') : '';
          sig.winRate = gs && gs.n ? Math.round(gs.win * 1000) / 1000 : null;
          { const tk = t.track.find((q) => q.id === id), pwS = gs && gs.n ? { n: gs.n, win: gs.win } : sig.pw; if (tk && pwS && pwS.win > 0) tk.ex = { win: pwS.win, unit: 'R', n: pwS.n }; }
          await send('s:' + id, { g: TL.groupOf({ cls }), pw: gs && gs.n ? { n: gs.n, win: gs.win } : sig.pw, d: { k: ins.k, dir: g.dir, entry: g.entry, stop: g.stop, tp1: g.entry + g.dir * Math.abs(g.entry - g.stop), target: g.target, mode: g.mode, kind: 'intra' }, title: ((t.quality === 'mix' || t.quality === 'creme') ? mixLbl + ' Setup' : t.quality === 'triple' ? 'Geprüftes Setup' : t.quality === 'w60' ? '60 %+ Setup' : (cls !== 'B' ? cls + ' Setup' : 'Setup')) + ' · ' + ins.name, body: ins.name + ' ' + (g.dir > 0 ? 'Long' : 'Short') + ': ' + (g.type === 'pullback' ? 'Trend-Pullback ins FVG nach Bruch auf 1 Std' : (g.type === 'sweep' || !g.type ? 'Sweep ' + g.sweep + ', Strukturbruch auf 1 Std' : TL.setupName(g.type))) + (sig.withBias ? ', mit Tagestrend' : ', gegen den Tagestrend') + '. ' + (g.mode === 'stop' ? (g.dir > 0 ? 'Kauf-Stopp ' : 'Verkaufs-Stopp ') : (g.mode === 'market' ? 'Einstieg jetzt ca. ' : 'Limit ')) + fmtp(g.entry, ins.k) + ' · Stop ' + fmtp(g.stop, ins.k) + ' · TP1 ' + fmtp(sig.tp1, ins.k) + ' (Hälfte schließen, Stop auf Einstand) · TP2 ' + fmtp(g.target, ins.k) + ' (CRV ' + sig.rr.toFixed(1).replace('.', ',') + '). Knock-out mit Schwelle ' + (g.dir > 0 ? 'unter ' : 'über ') + fmtp(ko, ins.k) + '. Gilt bis ' + hhmm(g.expires) + '.' + bgTxt + riskTxt(t, 0, ins.y, id) + proof + confTxt, tag: 'sig-' + ins.k, url: './?sig=' + encodeURIComponent(id) });
        }
      }
    }
    t.signals = t.signals.filter((x) => nowMs - x.t < 3 * 86400e3);
  }
  // 7) Swing: Connors RSI-2 auf Tageskerzen (nur wenn die Rueckrechnung ihn als Swing-Stufe fuehrt)
  if (t.swing !== false && weekday) {
    const qx = await researchCfg(env, nowMs), sw = qx.swing || [], qb = await moreCfg(env, nowMs), sel = qb.rsiSel || [];
    t.swingPos = Array.isArray(t.swingPos) ? t.swingPos : []; t.swingAt = t.swingAt || {};
    if (sw.length || sel.length) {
      const idxOnly = !sw.includes('rsi2d:long');
      // Breite (32 Maerkte, ab 2014 geprueft) ersetzt die Einzelaktien, deren Rueckrechnung durch die Gewinner-Auswahl zu gut war
      const uni = sel.length ? sel.filter((m) => !TL.trProduct(m.s).none && (!t.tight || !TL.trProduct(m.s).etf)).map((m) => TL.INSTRUMENTS.find((i) => i.y === m.s) || { k: 'B:' + m.s, name: m.nm, y: m.s, dec: 2, type: m.cls })
        : ['SPX', 'NDX', 'DJI', 'DAX', 'XAUUSD'].map((k) => TL.instrumentByKey(k)).concat(idxOnly ? [] : TL.PLAY_STOCKS.slice(0, 30).map(TL.stockInstrument)).filter(Boolean);
      // a) Neue Signale nach dem US-Handelsschluss (22:10-23:30): Tageskerze ist fertig
      if (clk.min >= 22 * 60 + 10 && clk.min < 23 * 60 + 30) {
        const due = uni.filter((ins) => t.swingAt[ins.k] !== dayKey).slice(0, 6);
        for (const ins of due) {
          t.swingAt[ins.k] = dayKey; dirty = true; rep.swing = (rep.swing || 0) + 1;
          const d1 = await candlesOf(ins.y, '1d', '1y'); if (!d1 || d1.length < 210) continue;
          const last = d1[d1.length - 1]; if (dKey(last.t) !== dayKey) continue;
          const g = TL.rsi2DailySignals(d1).filter((x) => x.i === d1.length - 1 && x.dir > 0)[0];
          if (!g || t.swingPos.some((p) => p.k === ins.k && (p.state === 'wartet' || p.state === 'offen'))) continue;
          const id = ins.k + ':rsi2d:' + dayKey, stopRef = g.close - 3 * g.atr, s0 = sel.length ? (qb.stats && qb.stats['breit:rsi2']) : (qx.stats && qx.stats[sw[0]]);
          t.swingPos.push({ id, k: ins.k, y: ins.y, name: ins.name, eu: EU_Y.includes(ins.y), etf: ins.type === 'etf', dir: 1, sigDay: dayKey, ref: g.close, atr: g.atr, stop: stopRef, state: 'wartet', at: nowMs, g: 'rsi2', ex: TL.expOf(s0, s0 && s0.unit === 'R' ? 'R' : '%') });
          await send('w:' + id, { g: 'rsi2', pw: s0 && s0.n ? { n: s0.n, win: s0.win } : null, d: { k: ins.k, dir: 1, entry: g.close, stop: stopRef, kind: 'swing' }, title: 'Swing-Signal · ' + ins.name, body: ins.name + ' Long (Connors RSI-2): Kurs über dem 200-Tage-Schnitt, RSI(2) ' + g.rsi.toFixed(0) + '. Morgen zur Eröffnung kaufen (zuletzt ' + fmtp(g.close, ins.k) + '). Stop 3 ATR: ca. ' + fmtp(stopRef, ins.k) + '. Verkauft wird, sobald der Kurs über dem 5-Tage-Schnitt schließt, spätestens nach 10 Tagen. Ich melde mich.' + (s0 && s0.n ? ' Rückrechnung: ' + s0.n + ' Trades, ' + Math.round(s0.win * 100) + ' % Gewinner, Ø +' + s0.mean.toFixed(2).replace('.', ',') + (s0.unit === '%' ? ' % nach Kosten.' : ' R.') : '') + tradeTxt(t, ins, 3 * g.atr / g.close * 100, id) + (await vixTxt('rsi2')), tag: 'swing-' + ins.k, url: './' });
        }
      }
      // b) Offene Swing-Positionen kurz vor Handelsschluss pruefen (DAX 17:15, sonst 21:40)
      for (const p of t.swingPos.filter((x) => x.state === 'wartet' || x.state === 'offen')) {
        const ins = TL.instrumentByKey(p.k) || { k: p.k, y: p.y, name: p.name, dec: 2 }; if (!ins.y) continue;
        const pre = ins.k === 'DAX' || p.eu || EU_Y.includes(ins.y) || /\.DE$/.test(ins.y) ? 17 * 60 + 15 : 21 * 60 + 40;
        // Abrufe sparen: stuendlich auf den Stop pruefen, in der Verkaufszeit jedes Mal
        const inPre = clk.min >= pre && clk.min < pre + 15;
        if (!inPre && nowMs - (p.chk || 0) < 55 * 60e3) continue;
        p.chk = nowMs; dirty = true;
        const d1 = await candlesOf(ins.y, '1d', '3mo'); if (!d1 || d1.length < 10) continue;
        const after = d1.filter((x) => dKey(x.t) > p.sigDay);
        if (!after.length) continue;
        if (p.state === 'wartet') { p.state = 'offen'; p.entry = after[0].o; p.stop = p.entry - 3 * p.atr; p.days = 0; dirty = true; await send('w:' + p.id + ':fill', { body: p.name + ' Swing gekauft zur Eröffnung ca. ' + fmtp(p.entry, p.k) + '. Stop ' + fmtp(p.stop, p.k) + '. Ich melde mich zum Verkauf.', tag: 'swing-' + p.k }); }
        const risk = 3 * p.atr, lo = Math.min(...after.map((x) => x.l)), lastC = d1[d1.length - 1].c;
        const fin = (state, r, txt) => { p.state = state; p.r = Math.round(r * 100) / 100; p.exitAt = nowMs; dirty = true; const xp = state === 'stop' ? p.stop : lastC;
          logTrade({ id: p.id, k: p.k, y: p.y || ins.y, name: p.name, dir: 1, cls: 'Swing', g: 'rsi2', t: p.at, x: nowMs, state, r: p.r, e: p.entry, xp, sp: 3 * p.atr / p.entry, pct: Math.round((xp / p.entry - 1) * 10000) / 100, ex: p.ex || null, risk: p.risk, skip: p.skip });
          return send('w:' + p.id + ':done', { body: txt, tag: 'swing-' + p.k }); };
        if (lo <= p.stop) { await fin('stop', -1, '❌ SL erreicht: ' + p.name + ' Swing bei ' + fmtp(p.stop, p.k) + ' (−1R).'); continue; }
        if (inPre) {
          const s5 = d1.slice(-5).reduce((a, x) => a + x.c, 0) / 5, r = (lastC - p.entry) / risk, nDays = after.length;
          if (lastC > s5) { await fin(r >= 0 ? 'ziel' : 'tagesende', r, '✅ Jetzt verkaufen: ' + p.name + ' schließt über dem 5-Tage-Schnitt. Stand ' + fmtp(lastC, p.k) + ' (' + (r >= 0 ? '+' : '') + r.toFixed(2).replace('.', ',') + 'R).'); continue; }
          if (nDays >= 10) { await fin('tagesende', r, 'Swing ' + p.name + ': 10 Tage erreicht, jetzt verkaufen. Stand ' + (r >= 0 ? '+' : '') + r.toFixed(2).replace('.', ',') + 'R.'); continue; }
        }
      }
      t.swingPos = t.swingPos.filter((x) => x.state === 'wartet' || x.state === 'offen' || nowMs - (x.exitAt || x.at) < 3 * 86400e3);
    }
  }
  // 5d) DAX-Trend-Ausbruch (Daytrading, belegt mit 5-Min-Kerzen seit 2013): Spanne 9:00-9:15, nur in Trendrichtung
  // (gestriger Schluss ueber/unter dem 20-Tage-Schnitt). Kauf-/Verkaufsstopp knapp hinter der Spanne, gilt ab 9:35 fuer 3 Stunden,
  // Stop auf der anderen Seite der Spanne (= KO-Schwelle), kein festes Ziel, Schluss 17:25. Ist der Kurs beim Signal schon durch: nicht hinterher.
  if (t.dtb !== false && weekday && clk.min >= 9 * 60 + 15 && clk.min < 17 * 60 + 45) {
    t.dtPos = Array.isArray(t.dtPos) ? t.dtPos.filter((x) => nowMs - x.at < 5 * 86400e3) : [];
    let p = t.dtPos.find((x) => x.day === dayKey && !x.pm);
    const m5 = (p && (p.state === 'wartet' || p.state === 'offen')) || (!p && clk.min < 10 * 60 + 30) ? await candlesOf('^GDAXI', '5m', '1d') : null;
    const bars = (m5 || []).map((x) => { const bf = TL.berlinFast(x.t); return Object.assign({ m: bf.min, key: bf.key }, x); }).filter((x) => x.key === dayKey);
    const fp = (x) => (+x).toFixed(1).replace('.', ',');
    if (!p && bars.length) {
      const rg = bars.filter((x) => x.m >= 540 && x.m < 555);
      // Signal erst ab 9:33: die Rueckrechnung rechnet mit einer Order, die ab 9:35 im Markt liegt
      if (rg.length === 3 && bars.some((x) => x.m >= 555) && clk.min >= 9 * 60 + 33) {
        const d1 = await candlesOf('^GDAXI', '1d', '3mo'), prior = (d1 || []).filter((x) => TL.berlinFast(x.t).key < dayKey);
        if (prior.length >= 21) {
          const sma = prior.slice(-20).reduce((a, x) => a + x.c, 0) / 20, prevC = prior[prior.length - 1].c, atr = prior.slice(-14).reduce((a, x) => a + x.h - x.l, 0) / 14;
          const dir = prevC > sma ? 1 : -1, hi = Math.max(...rg.map((x) => x.h)), lo = Math.min(...rg.map((x) => x.l)), buf = 0.03 * atr;
          const px = dir > 0 ? hi + buf : lo - buf, stop = dir > 0 ? lo - buf : hi + buf, risk = Math.abs(px - stop), lastPx = bars[bars.length - 1].c;
          const late = (lastPx - px) * dir > 0, bad = !(risk > 3.6 && risk <= 3 * atr), st = await dtbCfg(env, nowMs);
          p = { id: 'DAX:dtb:' + dayKey, day: dayKey, k: 'DAX', y: '^GDAXI', name: 'DAX', cls: 'DAX-Ausbruch', g: 'dtb', dir, px, stop, rpts: risk, hi, lo, atr, at: nowMs, exp: nowMs + (12 * 60 + 35 - clk.min) * 60e3, state: late || bad ? 'aus' : 'wartet', why: late ? 'schon durchgelaufen' : bad ? 'Spanne untypisch' : null,
            ex: st.n ? { win: st.win, mean: st.mean, sd: st.sd, unit: 'R', n: st.n } : null };
          t.dtPos.push(p); dirty = true;
          if (p.state === 'wartet') {
            const rt = riskTxt(t, 0, '^GDAXI', p.id);
            await send('d:' + p.id, { g: 'dtb', pw: st.n ? { n: st.n, win: st.win } : null, d: { k: 'DAX', dir, entry: px, stop, kind: 'dtb' }, title: '⚡ DAX-Trend-Ausbruch · ' + (dir > 0 ? 'Long' : 'Short'),
              body: 'DAX ' + (dir > 0 ? 'Long' : 'Short') + ' (Trend-Ausbruch): Eröffnungsspanne 9:00 bis 9:15 von ' + fp(lo) + ' bis ' + fp(hi) + ', der Trend zeigt ' + (dir > 0 ? 'nach oben' : 'nach unten') + '. ' +
                (dir > 0 ? 'Kauf-Stopp bei ' : 'Verkaufs-Stopp bei ') + fp(px) + ', Stop ' + fp(stop) + ' (' + fp(risk) + ' Punkte).' + koHint(t, p) + ' Kein festes Ziel: um 17:25 Uhr schließen, ich erinnere dich. Order gilt bis 12:35, sonst löschen.' +
                rt + (st.n ? ' Rückrechnung 2013 bis heute mit 20 Minuten Verzögerung: ' + st.n + ' Trades, ' + Math.round(st.win * 100) + ' % Gewinner, Ø +' + st.mean.toFixed(2).replace('.', ',') + ' R nach Kosten. Wenige Gewinner bringen das Plus: viele kleine Verluste sind normal.' : ''), tag: 'dtb', url: './' });
          }
        }
      }
    }
    if (p && (p.state === 'wartet' || p.state === 'offen') && bars.length) {
      const log = (state, xp, txt) => { p.state = state; p.exit = xp; p.r = Math.round(((xp - p.entry) * p.dir - 1.2) / p.rpts * 100) / 100; p.exitAt = nowMs; dirty = true;
        logTrade({ id: p.id, k: 'DAX', y: '^GDAXI', name: 'DAX', dir: p.dir, cls: 'DAX-Ausbruch', g: 'dtb', t: p.fillAt || p.at, x: nowMs, state, r: p.r, e: p.entry, xp, sp: p.rpts / p.entry, pct: Math.round((xp / p.entry - 1) * p.dir * 10000) / 100, ex: p.ex || null, risk: p.risk, skip: p.skip });
        return send('d:' + p.id + ':done', { body: txt + ' (' + (p.r >= 0 ? '+' : '') + String(p.r).replace('.', ',') + ' R).', tag: 'dtb' }); };
      if (p.state === 'wartet') {
        const fill = bars.find((x) => x.m >= 575 && x.m < 755 && (p.dir > 0 ? x.h >= p.px : x.l <= p.px));
        if (fill) { p.state = 'offen'; p.entry = p.dir > 0 ? Math.max(p.px, fill.o) : Math.min(p.px, fill.o); p.fillM = fill.m; p.fillAt = fill.t; dirty = true;
          await send('d:' + p.id + ':fill', { title: '🎯 DAX-Ausbruch ausgelöst', body: 'DAX ' + (p.dir > 0 ? 'Long' : 'Short') + ' ausgelöst bei ' + fp(p.entry) + '. Stop ' + fp(p.stop) + '. Kein Ziel, um 17:25 Uhr schließen.', tag: 'dtb' }); }
        else if (clk.min >= 12 * 60 + 35) { p.state = 'verfallen'; dirty = true; await send('d:' + p.id + ':exp', { body: 'DAX-Trend-Ausbruch: bis 12:35 nicht ausgelöst. Order löschen.', tag: 'dtb' }); }
      }
      if (p.state === 'offen') {
        const hit = bars.find((x) => x.m >= p.fillM && (p.dir > 0 ? x.l <= p.stop : x.h >= p.stop));
        if (hit) await log('stop', p.dir > 0 ? Math.min(p.stop, hit.o) : Math.max(p.stop, hit.o), '❌ DAX-Trend-Ausbruch: Stop bei ' + fp(p.stop) + ' erreicht');
        else if (clk.min >= 17 * 60 + 25) await log(((bars[bars.length - 1].c - p.entry) * p.dir >= 0 ? 'ziel' : 'tagesende'), bars[bars.length - 1].c, '⏰ DAX-Trend-Ausbruch: jetzt schließen, Stand ' + fp(bars[bars.length - 1].c));
      }
    }
  }
  // 5e) DAX-Nachmittag (Daytrading ab 16:30, belegt mit 5-Min-Kerzen seit 2013): Spanne der ersten US-Stunde 15:30-16:30,
  // Richtung = wohin der DAX seit gestern 17:30 gelaufen ist (Stand 15:30). Kauf-/Verkaufsstopp knapp hinter der Spanne, gilt 16:40-17:25,
  // Stop auf der anderen Seite, kein Ziel, Schluss 17:25. Kleiner Vorteil: nur melden, wenn er nach den Ordergebuehren noch spuerbar bleibt.
  if (t.dpm !== false && weekday && clk.min >= 16 * 60 + 30 && clk.min < 17 * 60 + 45) {
    t.dtPos = Array.isArray(t.dtPos) ? t.dtPos : [];
    let p = t.dtPos.find((x) => x.day === dayKey && x.pm);
    const m5 = (p && (p.state === 'wartet' || p.state === 'offen')) || (!p && clk.min < 17 * 60) ? await candlesOf('^GDAXI', '5m', '1d') : null;
    const bars = (m5 || []).map((x) => { const bf = TL.berlinFast(x.t); return Object.assign({ m: bf.min, key: bf.key }, x); }).filter((x) => x.key === dayKey);
    const fp = (x) => (+x).toFixed(1).replace('.', ',');
    if (!p && bars.length && clk.min >= 16 * 60 + 38) {
      const rg = bars.filter((x) => x.m >= 930 && x.m < 990), o0 = bars.find((x) => x.m >= 930 && x.m < 945);
      if (rg.length >= 10 && o0 && bars.some((x) => x.m >= 990)) {
        const d1 = await candlesOf('^GDAXI', '1d', '3mo'), prior = (d1 || []).filter((x) => TL.berlinFast(x.t).key < dayKey);
        if (prior.length >= 15) {
          const prevC = prior[prior.length - 1].c, atr = prior.slice(-14).reduce((a, x) => a + x.h - x.l, 0) / 14, dir = o0.o > prevC ? 1 : o0.o < prevC ? -1 : 0;
          const hi = Math.max(...rg.map((x) => x.h)), lo = Math.min(...rg.map((x) => x.l)), buf = 0.03 * atr;
          const px = dir > 0 ? hi + buf : lo - buf, stop = dir > 0 ? lo - buf : hi + buf, risk = Math.abs(px - stop), lastPx = bars[bars.length - 1].c;
          const st = await dpmCfg(env, nowMs), fr = feeR(t), net = st.n ? st.mean - (fr || 0) : null;
          const why = !dir ? 'keine Tagesrichtung' : !st.n ? 'Rückrechnung nicht bestanden' : (lastPx - px) * dir > 0 ? 'schon durchgelaufen' : !(risk > 3.6 && risk <= 3 * atr) ? 'Spanne untypisch' : net < 0.02 ? 'Gebühren fressen den Vorteil' : null;
          p = { id: 'DAX:dpm:' + dayKey, day: dayKey, pm: 1, k: 'DAX', y: '^GDAXI', name: 'DAX', cls: 'DAX-Nachmittag', g: 'dpm', dir: dir || 1, px, stop, rpts: risk, hi, lo, atr, at: nowMs, exp: nowMs + (17 * 60 + 25 - clk.min) * 60e3, state: why ? 'aus' : 'wartet', why,
            ex: st.n ? { win: st.win, mean: st.mean, sd: st.sd, unit: 'R', n: st.n } : null };
          t.dtPos.push(p); dirty = true;
          if (p.state === 'wartet') {
            const pc = (v) => (v >= 0 ? '+' : '') + v.toFixed(2).replace('.', ','), rt = riskTxt(t, 0, '^GDAXI', p.id);
            await send('d:' + p.id, { g: 'dpm', pw: { n: st.n, win: st.win }, d: { k: 'DAX', dir, entry: px, stop, kind: 'dtb' }, title: '⚡ DAX-Nachmittag · ' + (dir > 0 ? 'Long' : 'Short'),
              body: 'DAX ' + (dir > 0 ? 'Long' : 'Short') + ' (Nachmittag): Spanne der ersten US-Stunde 15:30 bis 16:30 von ' + fp(lo) + ' bis ' + fp(hi) + ', der DAX steht seit gestern ' + (dir > 0 ? 'im Plus' : 'im Minus') + '. ' +
                (dir > 0 ? 'Kauf-Stopp bei ' : 'Verkaufs-Stopp bei ') + fp(px) + ', Stop ' + fp(stop) + ' (' + fp(risk) + ' Punkte).' + koHint(t, p) + ' Kein Ziel: um 17:25 Uhr schließen, ich erinnere dich. Order gilt bis 17:25, sonst löschen.' +
                rt + ' Rückrechnung 2013 bis heute: ' + st.n + ' Trades, ' + Math.round(st.win * 100) + ' % Gewinner, Ø ' + pc(st.mean) + ' R nach Spread' + (fr != null ? ', nach deinen Ordergebühren ca. ' + pc(net) + ' R' : '') + '. Kleiner, aber stabiler Vorteil: Er zeigt sich erst über viele Trades.', tag: 'dpm', url: './' });
          }
        }
      }
    }
    if (p && (p.state === 'wartet' || p.state === 'offen') && bars.length) {
      const log = (state, xp, txt) => { p.state = state; p.exit = xp; p.r = Math.round(((xp - p.entry) * p.dir - 1.2) / p.rpts * 100) / 100; p.exitAt = nowMs; dirty = true;
        logTrade({ id: p.id, k: 'DAX', y: '^GDAXI', name: 'DAX', dir: p.dir, cls: 'DAX-Nachmittag', g: 'dpm', t: p.fillAt || p.at, x: nowMs, state, r: p.r, e: p.entry, xp, sp: p.rpts / p.entry, pct: Math.round((xp / p.entry - 1) * p.dir * 10000) / 100, ex: p.ex || null, risk: p.risk, skip: p.skip });
        return send('d:' + p.id + ':done', { body: txt + ' (' + (p.r >= 0 ? '+' : '') + String(p.r).replace('.', ',') + ' R).', tag: 'dpm' }); };
      if (p.state === 'wartet') {
        const fill = bars.find((x) => x.m >= 1000 && x.m < 1045 && (p.dir > 0 ? x.h >= p.px : x.l <= p.px));
        if (fill) { p.state = 'offen'; p.entry = p.dir > 0 ? Math.max(p.px, fill.o) : Math.min(p.px, fill.o); p.fillM = fill.m; p.fillAt = fill.t; dirty = true;
          await send('d:' + p.id + ':fill', { title: '🎯 DAX-Nachmittag ausgelöst', body: 'DAX ' + (p.dir > 0 ? 'Long' : 'Short') + ' ausgelöst bei ' + fp(p.entry) + '. Stop ' + fp(p.stop) + '. Um 17:25 Uhr schließen.', tag: 'dpm' }); }
        else if (clk.min >= 17 * 60 + 25) { p.state = 'verfallen'; dirty = true; await send('d:' + p.id + ':exp', { body: 'DAX-Nachmittag: bis 17:25 nicht ausgelöst. Order löschen.', tag: 'dpm' }); }
      }
      if (p.state === 'offen') {
        const hit = bars.find((x) => x.m >= p.fillM && (p.dir > 0 ? x.l <= p.stop : x.h >= p.stop));
        if (hit) await log('stop', p.dir > 0 ? Math.min(p.stop, hit.o) : Math.max(p.stop, hit.o), '❌ DAX-Nachmittag: Stop bei ' + fp(p.stop) + ' erreicht');
        else if (clk.min >= 17 * 60 + 25) await log(((bars[bars.length - 1].c - p.entry) * p.dir >= 0 ? 'ziel' : 'tagesende'), bars[bars.length - 1].c, '⏰ DAX-Nachmittag: jetzt schließen, Stand ' + fp(bars[bars.length - 1].c));
      }
    }
  }
  // 5b) Trade Finder per Push (ab 16 Uhr): die besten aktuellen Setups des Scanners, die KEINE gepruefte Stufe treffen.
  // Klar als unbelegt markiert, zum Selbstpruefen. Hoechstens 3 am Tag, nur mit Tagestrend, Ampel nicht rot, CRV ab 1,5.
  if (t.finder !== false && t.scan !== false && weekday && clk.min >= 16 * 60 && clk.min < 21 * 60 + 30) {
    t.finderSent = t.finderSent || {}; for (const k of Object.keys(t.finderSent)) if (t.finderSent[k] !== dayKey) delete t.finderSent[k];
    const sentToday = Object.keys(t.finderSent).length, tracked = new Set((t.track || []).map((x) => x.id));
    // Hoechstens 5 am Tag
    const rank = (g) => (g.ampel === 'gruen' ? 3 : g.ampel === 'gelb' ? 1.5 : 0) + (g.conf ? g.conf.score : 0) * 0.6 + Math.min(3, g.rr || 0) * 0.5 + (g.liqTarget ? 1 : 0) + (g.score || 0) * 0.2;
    const cand = (t.signals || []).filter((g) => berlinDay(g.t) === dayKey && g.expires > nowMs + 20 * 60e3 && nowMs - g.t < 3 * 3600e3 && !tracked.has(g.id) && !t.finderSent[g.id] && !g.newsSoon && g.withBias && g.ampel !== 'rot' && g.rr >= 1.5)
      .sort((a, b) => rank(b) - rank(a)).slice(0, Math.max(0, 5 - sentToday));
    for (const g of cand) {
      const ins = TL.instrumentByKey(g.k); if (!ins) continue; t.finderSent[g.id] = dayKey; dirty = true;
      const tp1 = g.entry + g.dir * Math.abs(g.entry - g.stop), nm = g.type === 'pullback' ? 'Trend-Pullback' : (g.type === 'sweep' || !g.type ? 'Sweep ' + (g.sweep || '') : TL.setupName(g.type));
      const pwF = g.pw ? Object.assign({ weak: true }, g.pw) : null;
      t.track = Array.isArray(t.track) ? t.track : []; t.track.push({ id: g.id, k: g.k, y: ins.y, name: ins.name, dir: g.dir, mode: g.mode || 'limit', entry: g.entry, stop: g.stop, target: g.target, t: g.t, expires: g.expires, cls: 'Finder', grade: null, be: false, part: true, state: 'wartet', at: nowMs, pw: g.pw || null, g: 'finder', ex: g.pw && g.pw.win > 0 ? { win: g.pw.win, unit: 'R', n: g.pw.n } : null });
      const rkF = riskTxt(t, 0, ins.y, g.id);
      await send('f:' + g.id, { g: 'finder', pw: pwF, d: { k: g.k, dir: g.dir, entry: g.entry, stop: g.stop, tp1, target: g.target, mode: g.mode, kind: 'finder' }, title: 'Trade Finder · ' + ins.name,
        body: ins.name + ' ' + (g.dir > 0 ? 'Long' : 'Short') + ': ' + nm.trim() + ', mit Tagestrend. ' + (g.mode === 'stop' ? (g.dir > 0 ? 'Kauf-Stopp ' : 'Verkaufs-Stopp ') : 'Limit ') + fmtp(g.entry, g.k) + ', Stop ' + fmtp(g.stop, g.k) + ', TP1 ' + fmtp(tp1, g.k) + ', Ziel ' + fmtp(g.target, g.k) + ' (CRV ' + String(g.rr).replace('.', ',') + '). Ampel ' + (g.ampel === 'gruen' ? 'grün' : (g.ampel || 'offen')) + (g.conf ? ', Konfluenz ' + g.conf.score + '/' + g.conf.max : '') + '. Gültig bis ' + hhmm(g.expires) + '. Kein geprüftes Signal: Dieses Setup trifft keine Stufe, die die Rückrechnung bestanden hat. Selbst prüfen, kleiner handeln oder auslassen. Ich melde mich beim Einstieg, bei TP1 und am Ende.' + rkF, tag: 'finder-' + g.k });
    }
  }
  // 5c) Radar: Wie nah sind die US-Maerkte am IBS-Signal? Stuendlich waehrend der US-Sitzung, mit Vorwarnung eine Dreiviertelstunde vor Schluss
  if (t.ibsOn !== false && weekday) {
    const ny = nyMin(nowMs), slot = Math.floor(ny / 60);
    if (ny >= 10 * 60 && ny < 15 * 60 + 20 && ny % 60 < 20) {
      const qm = await moreCfg(env, nowMs), us = qm.ibsUS && qm.ibsUS.ok ? qm.ibsUS.syms : null;
      const uni = (us ? us.filter((m) => !TL.trProduct(m.s).none).map((m) => ({ s: m.s, nm: m.nm })) : [{ s: '^GSPC', nm: 'S&P 500' }, { s: '^NDX', nm: 'Nasdaq 100' }, { s: '^DJI', nm: 'Dow Jones' }]).concat(us ? laenderUni(await calCfg(env, nowMs)).map((i) => ({ s: i.y, nm: i.name, land: true })) : []).filter((m) => !t.tight || (!m.land && !TL.trProduct(m.s).etf));
      if (!t.radarRun || t.radarRun.day !== dayKey || t.radarRun.slot !== slot) t.radarRun = { day: dayKey, slot, items: [], done: {} };
      const R = t.radarRun; let budget = 10;
      for (const m of uni) { if (budget <= 0) break; if (R.done[m.s]) continue; R.done[m.s] = 1; budget--; dirty = true;
        const d1 = await candlesOf(m.s, '1d', '1y'); if (!d1 || d1.length < 205) continue; const last = d1[d1.length - 1]; if (dKey(last.t) !== dayKey || !(last.h > last.l)) continue;
        let sm = 0; for (let q = d1.length - 200; q < d1.length; q++) sm += d1[q].c; const rs = TL.rsiSeries(d1, 2).pop();
        R.items.push({ s: m.s, nm: m.nm, ibs: Math.round((last.c - last.l) / (last.h - last.l) * 100) / 100, up: last.c > sm / 200, rsi: rs != null ? Math.round(rs) : null }); }
      if (uni.every((m) => R.done[m.s]) && !R.saved) { R.saved = 1; dirty = true;
        const vx = await candlesOf('^VIX', '1d', '5d'), vix = vx && vx.length ? Math.round(vx[vx.length - 1].c * 10) / 10 : null;
        t.radar = { at: nowMs, day: dayKey, vix, items: R.items.slice().sort((a, b) => a.ibs - b.ibs) };
        const hot = t.radar.items.filter((x) => x.up && x.ibs < 0.25);
        if (slot === 15 && hot.length) await send('rd:' + dayKey, { title: 'Vorwarnung · ' + hot.length + (hot.length === 1 ? ' Markt' : ' Märkte') + ' am Tagestief', body: 'Um 21:45 Uhr kommt voraussichtlich ein IBS-Signal: ' + hot.slice(0, 6).map((x) => x.nm + ' (IBS ' + x.ibs.toFixed(2).replace('.', ',') + (x.rsi != null && x.rsi < 10 ? ', ⭐ RSI-2 ' + x.rsi : '') + ')').join(', ') + '. Gilt nur, wenn der Kurs bis zum Schluss so tief bleibt. Du hast noch rund 45 Minuten, um Produkt und Größe vorzubereiten.', tag: 'radar' });
      }
    }
  }
  // 9) IBS-Mean-Reversion (Indizes): Schluss im unteren Fuenftel der Tagesspanne im Aufwaertstrend -> kurz vor Schluss kaufen,
  // verkaufen sobald ein Schluss im oberen Fuenftel liegt (IBS ueber 0,8), spaetestens nach 5 Tagen, Notstop 3 ATR
  if (t.ibsOn !== false && weekday) {
    const qm = await moreCfg(env, nowMs);
    t.ibsPos = Array.isArray(t.ibsPos) ? t.ibsPos : []; t.ibsSent = t.ibsSent || {};
    // Universum: alle US-Indizes und US-Sektoren, wenn die Regionen-Pruefung besteht (Europa faellt seit 2014 durch), sonst die 3 US-Indizes
    const us = qm.ibsUS && qm.ibsUS.ok ? qm.ibsUS.syms : null;
    const qc = await calCfg(env, nowMs);
    const uni = (us ? us.filter((m) => !TL.trProduct(m.s).none).map((m) => TL.INSTRUMENTS.find((i) => i.y === m.s) || { k: 'B:' + m.s, name: m.nm, y: m.s, dec: 2, type: /^\^/.test(m.s) ? 'idx' : 'etf' })
      : ((qm.passed || []).includes('ibs:idx') ? ['SPX', 'NDX', 'DJI'].map((k) => TL.instrumentByKey(k)) : [])).concat(us ? laenderUni(qc) : [])
      // Nur enger Spread: keine ETF-Signale (Sektoren, Laender), nur Maerkte mit Index-Knock-out
      .filter((ins) => !t.tight || (!ins.land && !TL.trProduct(ins.y).etf));
    if (uni.length) {
      const ny = nyMin(nowMs), s0 = qm.stats && qm.stats[us ? 'breit:ibs_us' : 'ibs:idx'], win = ny >= 15 * 60 + 40 && ny < 15 * 60 + 56;
      const cs = qc.stats || {}, ttOn = (qc.passed || []).includes('tt:hold_us') && clk.wd === 'Mon', TT = ['^GSPC', '^NDX', '^DJI', '^RUT'];
      const d3On = (qc.passed || []).includes('mr:down3'), pwOf = (key2) => cs[key2] && cs[key2].n ? { n: cs[key2].n, win: cs[key2].win } : null;
      const stTxt = (x) => x && x.n ? x.n + ' Trades, ' + Math.round(x.win * 100) + ' % Gewinner, Ø +' + x.mean.toFixed(2).replace('.', ',') + ' % nach Kosten' : '';
      let budget = 10;
      // Hoechstens 1 Abend-Signal: erst alle Maerkte pruefen und Kandidaten sammeln, dann nur das staerkste melden (nach Ø-Ergebnis der Rueckrechnung, dann tieferer IBS)
      const max1 = !!t.ibsMax1 && win; if (max1 && (!t.ibsCand || t.ibsCand.day !== dayKey)) { t.ibsCand = { day: dayKey, list: [] }; dirty = true; }
      const picked = (k) => t.ibsPick && t.ibsPick.day === dayKey && t.ibsPick.k === k;
      const pickNote = (k) => { if (!picked(k)) return ''; const o = t.ibsPick.others || []; return ' ⭐ Stärkstes von ' + (o.length + 1) + ' Abend-Signalen heute, du nimmst höchstens eins.' + (o.length ? ' Ebenfalls am Tagestief: ' + o.slice(0, 5).join(', ') + '.' : ''); };
      const runLoop = async (only) => {
      for (const ins of uni) {
        if (only && ins.k !== only) continue;
        const k = ins.k, pos = t.ibsPos.find((p) => p.k === k && p.state === 'offen');
        if (!win && !pos) continue;
        if (!pos && t.ibsSent[k] === dayKey) continue;
        // Abrufe sparen: offene Positionen ausserhalb der Schlussphase nur stuendlich (Notstop), neue Pruefungen hoechstens 7 je Lauf
        const confDue = pos && pos.day === dayKey && !pos.conf && ny >= 16 * 60 + 5 && ny < 16 * 60 + 40;
        if (pos && !win && !confDue && nowMs - (pos.chk || 0) < 55 * 60e3) continue;
        if (budget-- <= 0) break;
        if (pos) { pos.chk = nowMs; dirty = true; }
        const d1 = await candlesOf(ins.y, '1d', '2y'); if (!d1 || d1.length < 210) continue;
        const last = d1[d1.length - 1]; if (dKey(last.t) !== dayKey) continue;
        const ib = last.h > last.l ? (last.c - last.l) / (last.h - last.l) : 0.5;
        if (pos) {
          const fin = (state, px, txt) => { const r = (px - pos.entry) / (pos.kind === 'sw' ? Math.max(1e-9, pos.entry - pos.stop) : 3 * pos.atr); pos.state = state; pos.exit = px; pos.pct = Math.round((px / pos.entry - 1) * 10000) / 100; pos.r = Math.round(r * 100) / 100; pos.exitAt = nowMs; dirty = true;
            logTrade({ id: pos.id, k, y: ins.y, name: ins.name, dir: 1, cls: pos.kind === 'sw' ? 'Liquiditäts-Sweep' : pos.kind === 'tt' ? 'Turnaround Tuesday' : (pos.kind === 'd3' ? 'Drei Verlusttage' : 'IBS'), g: pos.g || (pos.kind === 'sw' ? 'sw' : pos.kind === 'tt' ? 'tt' : pos.kind === 'd3' ? 'd3' : (ins.land ? 'laender' : 'ibs')), t: pos.at, x: nowMs, state, r: pos.r, e: pos.entry, xp: px, sp: (pos.kind === 'sw' ? pos.entry - pos.stop : 3 * pos.atr) / pos.entry, pct: pos.pct, ex: pos.ex || null, risk: pos.risk, skip: pos.skip }); return send('b:' + pos.id + ':done', { body: txt + ' (' + (pos.pct >= 0 ? '+' : '') + String(pos.pct).replace('.', ',') + ' %).', tag: 'ibs-' + k }); };
          if (pos.kind === 'sw' && pos.day !== dayKey) {
            if (last.l <= pos.stop) { await fin('stop', Math.min(pos.stop, last.o), '❌ Stop: ' + ins.name + ' Sweep-Trade bei ' + fmtp(pos.stop, k) + ' (unter dem Sweep-Tief).'); continue; }
            if (last.h >= pos.tgt) { await fin('ziel', Math.max(pos.tgt, last.o), '✅ Ziel erreicht: ' + ins.name + ' Sweep-Trade bei ' + fmtp(pos.tgt, k) + ' (2 R).'); continue; } }
          if (pos.kind !== 'sw' && last.l <= pos.stop) { await fin('stop', pos.stop, '❌ Notstop: ' + ins.name + (pos.kind === 'tt' ? ' Turnaround-Tuesday-Trade bei ' : (pos.kind === 'd3' ? ' Drei-Verlusttage-Trade bei ' : ' IBS-Trade bei ')) + fmtp(pos.stop, k)); continue; }
          // Bestaetigung nach US-Schluss: Der Einstieg zaehlt mit dem Schlusskurs, und nur der Schluss entscheidet, ob das Signal gueltig war
          if (pos.day === dayKey && !pos.conf && nyMin(nowMs) >= 16 * 60 + 5 && nyMin(nowMs) < 16 * 60 + 40) { pos.conf = nowMs; dirty = true;
            const swMin = Math.min(...d1.slice(-SW_N - 1, -1).map((x) => x.l));
            const okC = pos.kind === 'sw' ? (last.l < swMin && last.c > swMin) : pos.kind === 'tt' ? (last.c < d1[d1.length - 2].c && ib < 0.3) : (pos.kind === 'd3' ? last.c < d1[d1.length - 2].c : ib < 0.2), old = pos.entry;
            pos.entry = last.c;
            if (pos.kind === 'sw') { pos.stop = Math.min(last.l - 0.2 * pos.atr, last.c - 0.5 * pos.atr); pos.tgt = last.c + SW_T * (last.c - pos.stop); } else pos.stop = last.c - 3 * pos.atr;
            await send('b:' + pos.id + ':conf', { pw: pos.pw || null, d: { k, dir: 1, entry: last.c, stop: pos.stop, kind: pos.kind || 'ibs' }, title: (okC ? 'Einstieg bestätigt · ' : 'Einstieg knapp · ') + ins.name,
              body: okC ? '🎯 Einstieg bestätigt: ' + ins.name + ' schloss bei ' + fmtp(last.c, k) + (pos.kind === 'd3' || pos.kind === 'sw' ? '' : ' (IBS ' + ib.toFixed(2).replace('.', ',') + ')') + '. Das ist dein Einstiegskurs, ' + (pos.kind === 'sw' ? 'Stop ' + fmtp(pos.stop, k) + ', Ziel ' + fmtp(pos.tgt, k) + ' (beides als Order eintragen).' : 'Notstop ' + fmtp(pos.stop, k) + '.') + ' Ich melde mich zum Verkauf.'
                : '⚠️ ' + ins.name + ' hat sich in den letzten Minuten erholt und schloss bei ' + fmtp(last.c, k) + ' (IBS ' + ib.toFixed(2).replace('.', ',') + '). Die Regel war am Schluss knapp nicht mehr erfüllt. Wer gekauft hat, führt den Trade normal weiter, die Trefferquote gilt dafür aber nicht voll.', tag: 'ibs-' + k });
            continue; }
          if (win && pos.day !== dayKey) {
            const held = d1.filter((x) => dKey(x.t) > pos.day).length;
            if (pos.kind === 'sw') { if (held >= SW_H) await fin('tagesende', last.c, 'Sweep ' + ins.name + ': ' + SW_H + ' Tage erreicht, jetzt verkaufen. Stand ' + fmtp(last.c, k)); continue; }
            if (pos.kind === 'd3') { let s5 = 0; for (let q = d1.length - 5; q < d1.length; q++) s5 += d1[q].c; s5 /= 5;
              if (last.c > s5) await fin(last.c >= pos.entry ? 'ziel' : 'tagesende', last.c, '✅ Jetzt verkaufen: ' + ins.name + ' schließt über dem 5-Tage-Schnitt (Drei Verlusttage). Stand ' + fmtp(last.c, k));
              else if (held >= 7) await fin('tagesende', last.c, 'Drei Verlusttage ' + ins.name + ': 7 Tage erreicht, jetzt verkaufen. Stand ' + fmtp(last.c, k));
              continue; }
            if (pos.kind === 'tt') { const pv = d1[d1.length - 2];
              if (last.c > pv.h) await fin(last.c >= pos.entry ? 'ziel' : 'tagesende', last.c, '✅ Jetzt verkaufen: ' + ins.name + ' schließt über dem Vortageshoch (Turnaround Tuesday). Stand ' + fmtp(last.c, k));
              else if (held >= 4) await fin('tagesende', last.c, 'Turnaround Tuesday ' + ins.name + ': 4 Tage erreicht, jetzt verkaufen. Stand ' + fmtp(last.c, k));
              continue; }
            if (ib > 0.8) await fin(last.c >= pos.entry ? 'ziel' : 'tagesende', last.c, '✅ Jetzt verkaufen: ' + ins.name + ' schließt im oberen Fünftel der Tagesspanne (IBS ' + ib.toFixed(2).replace('.', ',') + '). Stand ' + fmtp(last.c, k));
            else if (held >= 5) await fin('tagesende', last.c, 'IBS ' + ins.name + ': 5 Tage erreicht, jetzt verkaufen. Stand ' + fmtp(last.c, k));
          }
          continue;
        }
        if (t.ibsSent[k] === dayKey) continue;
        t.ibsSent[k] = dayKey; dirty = true; rep.ibs = (rep.ibs || 0) + 1;
        const sma = d1.slice(-200).reduce((a, x) => a + x.c, 0) / 200, atr = TL.atrSeries(d1).pop();
        const prev = d1[d1.length - 2], isIbs = last.c > sma && ib < 0.2, isTT = ttOn && TT.includes(ins.y) && last.c < prev.c && ib < 0.3;
        const isD3 = d3On && !ins.land && last.c > sma && last.c < prev.c && prev.c < d1[d1.length - 3].c && d1[d1.length - 3].c < d1[d1.length - 4].c;
        const swLo = Math.min(...d1.slice(-SW_N - 1, -1).map((x) => x.l)), isSw = t.sw !== false && !ins.land && last.c > sma && last.l < swLo && last.c > swLo;
        if (!atr || !(isIbs || isTT || isD3 || isSw)) continue;
        if (!isIbs && !isTT && !isD3) { // nur Liquiditaets-Sweep: 30-Tage-Tief geholt, Schluss zurueck, im Aufwaertstrend
          const sc = await swCfg(env, nowMs); if (!sc.n) continue;
          if (max1 && !picked(k)) { t.ibsCand.list.push({ k, name: ins.name, mean: 0.2, ib }); dirty = true; continue; }
          const idS = k + ':sw:' + dayKey, stS = Math.min(last.l - 0.2 * atr, last.c - 0.5 * atr), tgS = last.c + SW_T * (last.c - stS), pwS = { n: sc.n, win: sc.win };
          t.ibsPos.push({ id: idS, kind: 'sw', k, y: ins.y, name: ins.name, entry: last.c, stop: stS, tgt: tgS, atr, day: dayKey, state: 'offen', at: nowMs, etf: ins.type === 'etf', pw: pwS, g: 'sw', ex: { win: sc.win, mean: sc.mean, sd: sc.sd, unit: 'R', n: sc.n } });
          await send('b:' + idS, { g: 'sw', pw: pwS, d: { k, dir: 1, entry: last.c, stop: stS, kind: 'ibs' }, title: '💧 Liquiditäts-Sweep · ' + ins.name,
            body: ins.name + ' Long (Liquiditäts-Sweep): Heute unter das 30-Tage-Tief ' + fmtp(swLo, k) + ' gefallen und wieder darüber geschlossen, im Aufwärtstrend. Die Stopps unter dem Tief sind abgeholt, Verkäufer sind raus. Jetzt kurz vor Handelsschluss kaufen, ca. ' + fmtp(last.c, k) + '. Stop ' + fmtp(stS, k) + ' (unter dem Sweep-Tief), Ziel ' + fmtp(tgS, k) + ' (2 R) gleich als Order eintragen. Spätestens nach 10 Tagen verkaufen.' +
              tradeTxt(t, ins, (last.c - stS) / last.c * 100, idS) + ' Rückrechnung seit 2000 (16 Märkte): ' + sc.n + ' Trades, ' + Math.round(sc.win * 100) + ' % Treffer, Ø +' + sc.mean.toFixed(2).replace('.', ',') + ' R nach Kosten. Neu, darum in Bewährung: die Live-Prüfung beobachtet sie.' + pickNote(k), tag: 'ibs-' + k, url: './' });
          continue; }
        if (max1 && !picked(k)) { // nur vormerken
          const rsQ = TL.rsiSeries(d1, 2).pop(), dblQ = isIbs && rsQ != null && rsQ < 10, mOf = (key2) => cs[key2] && cs[key2].n ? cs[key2].mean : 0;
          const mean = isIbs ? (ins.land ? mOf('ibs:laender') : dblQ ? mOf('mr:both') : ib < 0.1 ? mOf('ibs:t00_10') : mOf('ibs:t10_20')) : isTT ? mOf('tt:hold_us') : mOf('mr:down3');
          t.ibsCand.list.push({ k, name: ins.name, mean, ib }); dirty = true; continue; }
        if (!isIbs && !isTT) { // nur drei Verlusttage in Folge im Aufwaertstrend: Verkauf, sobald ein Schluss ueber dem 5-Tage-Schnitt liegt (max. 7 Tage)
          const idD = k + ':d3:' + dayKey, stD = last.c - 3 * atr, pwD = pwOf('mr:down3');
          t.ibsPos.push({ id: idD, kind: 'd3', k, y: ins.y, name: ins.name, entry: last.c, stop: stD, atr, day: dayKey, state: 'offen', at: nowMs, etf: ins.type === 'etf', pw: pwD, g: 'd3', ex: TL.expOf(cs['mr:down3']) });
          await send('b:' + idD, { g: 'd3', pw: pwD, d: { k, dir: 1, entry: last.c, stop: stD, kind: 'd3' }, title: 'Drei Verlusttage · ' + ins.name, body: ins.name + ' Long (Drei Verlusttage): dritter schwächerer Schluss in Folge im Aufwärtstrend. Jetzt kurz vor Handelsschluss kaufen, ca. ' + fmtp(last.c, k) + '. Notstop 3 ATR: ' + fmtp(stD, k) + '. Verkauft wird, sobald ein Tag über dem 5-Tage-Schnitt schließt, spätestens nach 7 Tagen. Ich melde mich.' + tradeTxt(t, ins, 3 * atr / last.c * 100, idD) + koNightTxt(d1, 'd3') + (await vixTxt('d3')) + (cs['mr:down3'] ? ' Ø +' + cs['mr:down3'].mean.toFixed(2).replace('.', ',') + ' % je Trade nach Kosten.' : '') + pickNote(k), tag: 'ibs-' + k, url: './' });
          continue; }
        if (!isIbs) { // nur Turnaround Tuesday: schwacher Montag, Verkauf sobald ein Schluss ueber dem Vortageshoch liegt (max. 4 Tage)
          const idT = k + ':tt:' + dayKey, stT = last.c - 3 * atr;
          t.ibsPos.push({ id: idT, kind: 'tt', k, y: ins.y, name: ins.name, entry: last.c, stop: stT, atr, day: dayKey, state: 'offen', at: nowMs, etf: ins.type === 'etf', pw: pwOf('tt:hold_us'), g: 'tt', ex: TL.expOf(cs['tt:hold_us']) });
          await send('b:' + idT, { g: 'tt', pw: pwOf('tt:hold_us'), d: { k, dir: 1, entry: last.c, stop: stT, kind: 'tt' }, title: 'Turnaround Tuesday · ' + ins.name, body: ins.name + ' Long (Turnaround Tuesday): schwacher Montag, Schluss im unteren Drittel der Tagesspanne (IBS ' + ib.toFixed(2).replace('.', ',') + '). Jetzt kurz vor Handelsschluss kaufen, ca. ' + fmtp(last.c, k) + '. Notstop 3 ATR: ' + fmtp(stT, k) + '. Verkauft wird, sobald ein Tag über dem Hoch des Vortags schließt, spätestens nach 4 Tagen. Ich melde mich.' + tradeTxt(t, ins, 3 * atr / last.c * 100, idT) + koNightTxt(d1, 'tt') + (await vixTxt('tt')) + (stTxt(cs['tt:hold_us']) ? ' Rückrechnung: ' + stTxt(cs['tt:hold_us']) + '.' : '') + pickNote(k), tag: 'ibs-' + k, url: './' });
          continue; }
        const rs2 = TL.rsiSeries(d1, 2).pop(), dbl = rs2 != null && rs2 < 10, deep = ib < 0.1, strong = deep || dbl;
        const id = k + ':ibs:' + dayKey, stop = last.c - 3 * atr;
        const skI = ins.land ? 'ibs:laender' : (dbl ? 'mr:both' : (deep ? 'ibs:t00_10' : 'ibs:t10_20'));
        t.ibsPos.push({ id, k, y: ins.y, name: ins.name, entry: last.c, stop, atr, day: dayKey, state: 'offen', at: nowMs, etf: ins.type === 'etf', dbl, pw: pwOf(skI) || (s0 && s0.n ? { n: s0.n, win: s0.win } : null), g: ins.land ? 'laender' : 'ibs', ex: TL.expOf(cs[skI]) || TL.expOf(s0) });
        await send('b:' + id, { g: ins.land ? 'laender' : 'ibs', pw: t.ibsPos[t.ibsPos.length - 1].pw, d: { k, dir: 1, entry: last.c, stop, kind: 'ibs', q: strong ? 'stark' : 'leicht' }, title: (dbl ? '⭐ Doppelsignal · ' : (deep ? 'IBS-Signal (tief) · ' : 'IBS-Signal (leicht) · ')) + ins.name, body: ins.name + ' Long (IBS-Mean-Reversion): Kurs schließt nahe am Tagestief (IBS ' + ib.toFixed(2).replace('.', ',') + ') über dem 200-Tage-Schnitt. Jetzt kurz vor Handelsschluss kaufen, ca. ' + fmtp(last.c, k) + '. Notstop 3 ATR: ' + fmtp(stop, k) + '. Verkauft wird zum Schluss eines Tages im oberen Fünftel der Spanne, spätestens nach 5 Tagen. Ich melde mich.' + tradeTxt(t, ins, 3 * atr / last.c * 100, id) + koNightTxt(d1, 'ibs') + (await vixTxt(dbl ? 'dbl' : 'ibs')) + (s0 && s0.n ? ' Rückrechnung: ' + s0.n + ' Trades, ' + Math.round(s0.win * 100) + ' % Gewinner, Ø +' + s0.mean.toFixed(2).replace('.', ',') + ' % nach Kosten.' : '') + (dbl ? ' ⭐ Zusätzlich RSI-2 unter 10: die stärkere Variante' + (stTxt(cs['mr:both']) ? ' (' + stTxt(cs['mr:both']) + ')' : '') + '. Wenn das Risikobudget knapp ist, diese zuerst.' : '') + (isTT ? ' Dazu schwacher Montag (Turnaround Tuesday).' : '') + (isD3 ? ' Dazu der dritte Verlusttag in Folge.' : '') + (!strong && cs['ibs:t10_20'] ? ' Leichte Variante (IBS 0,1 bis 0,2): im Schnitt nur Ø +' + cs['ibs:t10_20'].mean.toFixed(2).replace('.', ',') + ' %, kaum mehr als einfach investiert zu sein. Halbe Größe oder auslassen.' : '') + (deep && !dbl && cs['ibs:t00_10'] ? ' Tiefe Variante (IBS unter 0,1): ' + stTxt(cs['ibs:t00_10']) + '.' : '') + (ins.land ? ' Länder-ETF: ' + (stTxt(cs['ibs:laender']) || 'als Gruppe geprüft') + '. Nur kaufen, wenn die Spanne zwischen Kauf- und Verkaufskurs unter 0,15 % liegt, sonst frisst sie den Vorteil.' : '') + pickNote(k), tag: 'ibs-' + k, url: './' });
      }
      };
      await runLoop(null);
      if (max1 && !(t.ibsPick && t.ibsPick.day === dayKey)) {
        const allDone = uni.every((i) => t.ibsSent[i.k] === dayKey || t.ibsPos.some((p) => p.k === i.k && p.state === 'offen')), late = ny >= 15 * 60 + 50, L2 = t.ibsCand.list;
        if (L2.length && (allDone || late)) {
          L2.sort((a, b) => (b.mean - a.mean) || (a.ib - b.ib)); const best = L2[0];
          t.ibsPick = { day: dayKey, k: best.k, others: L2.slice(1).map((c) => c.name) }; dirty = true; delete t.ibsSent[best.k]; budget = 3;
          await runLoop(best.k);
        }
      }
    }
    t.ibsPos = t.ibsPos.filter((p) => p.state === 'offen' || nowMs - (p.exitAt || p.at) < 3 * 86400e3);
  }
  // 9b) Neu entdeckt (Sonntags-Suche, in Bewaehrung): Kauf kurz vor US-Schluss nach der Regel, Bestaetigung nach dem Schluss,
  // Ausstieg nach der Regel oder nach max Tagen, Notstop 3 ATR. Dieselbe Regel-Engine wie in der Rueckrechnung.
  if (t.ibsOn !== false && weekday) {
    const qa = await autoCfg(env, nowMs), rules = qa.live || [];
    t.autoPos = Array.isArray(t.autoPos) ? t.autoPos : []; t.autoSent = t.autoSent || {}; t.autoAnn = t.autoAnn || {};
    // neue Regel einmal ankuendigen
    const fresh = rules.filter((R) => !t.autoAnn[R.id]);
    if (fresh.length) { fresh.forEach((R) => { t.autoAnn[R.id] = nowMs; }); dirty = true;
      const st1 = (R) => R.stats.n + ' Trades, ' + Math.round(R.stats.win * 100) + ' % Gewinner, Ø +' + (+R.stats.mean).toFixed(2).replace('.', ',') + ' %';
      await send('aa:' + fresh.map((R) => R.id).join('|').slice(0, 80), { title: '🧪 ' + (fresh.length === 1 ? 'Neue Strategie entdeckt' : fresh.length + ' neue Strategien entdeckt'), body: (fresh.length === 1 ? fresh[0].name + ': ' + fresh[0].text + ' Rückrechnung seit 2000: ' + st1(fresh[0]) + ' nach Kosten.' : fresh.map((R) => R.name + ' (' + st1(R) + ')').join('; ') + '. Alle nach Kosten, Rückrechnung seit 2000.') + ' Alle Hürden der Sonntags-Suche genommen, ab jetzt in Bewährung: höchstens ein Signal pro Abend, mit „Neu entdeckt“ markiert, erst mit halber Größe handeln. Die Live-Prüfung vergleicht jeden Trade mit der Rückrechnung.', tag: 'auto', url: './' }); }
    const ny = nyMin(nowMs), win = ny >= 15 * 60 + 40 && ny < 15 * 60 + 56, confW = ny >= 16 * 60 + 5 && ny < 16 * 60 + 40;
    let fetches = 16; // echte Abrufe (US-Indizes + Sektoren = 13), geteilt von allen Regeln
    for (const p of t.autoPos.filter((q) => q.state === 'offen')) {
      const needConf = confW && p.day === dayKey && !p.conf;
      if (!win && !needConf && nowMs - (p.chk || 0) < 55 * 60e3) continue;
      if (fetches-- <= 0) break;
      p.chk = nowMs; dirty = true;
      const d1 = await candlesOf(p.y, '1d', '2y'); if (!d1 || d1.length < 210) continue;
      const li = d1.length - 1, last = d1[li], S = TL.ruleSeries(d1), today = dKey(last.t) === dayKey;
      const fin = async (state, px, txt) => { p.state = state; p.exit = px; p.pct = Math.round((px / p.entry - 1) * 10000) / 100; p.r = Math.round((px - p.entry) / (3 * p.atr) * 100) / 100; p.exitAt = nowMs;
        logTrade({ id: p.id, k: p.k, y: p.y, name: p.name, dir: 1, cls: 'Neu entdeckt', g: p.g, gn: p.gn, t: p.at, x: nowMs, state, r: p.r, e: p.entry, xp: px, sp: 3 * p.atr / p.entry, pct: p.pct, ex: p.ex || null, risk: p.risk, skip: p.skip });
        if (!p.silent) await send('a:' + p.id + ':done', { body: txt + ' (' + (p.pct >= 0 ? '+' : '') + String(p.pct).replace('.', ',') + ' %).', tag: 'auto-' + p.k }); };
      if (d1.some((x) => dKey(x.t) > p.day && x.l <= p.stop)) { await fin('stop', p.stop, '❌ Notstop: ' + p.name + ' (' + p.gn + ') bei ' + fmtp(p.stop, p.k)); continue; }
      if (needConf && today) { p.conf = nowMs; const still = TL.ruleHit(d1, li, p.rule, S); p.entry = last.c; p.stop = last.c - 3 * p.atr;
        if (!p.silent) await send('a:' + p.id + ':conf', { g: p.g, gn: p.gn, title: (still ? 'Einstieg bestätigt · ' : 'Einstieg knapp · ') + p.name, body: still ? '🎯 Einstieg bestätigt: ' + p.name + ' schloss bei ' + fmtp(last.c, p.k) + '. Das ist dein Einstiegskurs, Notstop ' + fmtp(p.stop, p.k) + '. Ich melde mich zum Verkauf.' : '⚠️ ' + p.name + ' hat sich zum Schluss erholt und schloss bei ' + fmtp(last.c, p.k) + '. Die Regel war am Schluss knapp nicht mehr erfüllt. Wer gekauft hat, führt den Trade normal weiter.', tag: 'auto-' + p.k }); continue; }
      if (win && today && p.day !== dayKey) {
        const held = d1.filter((x) => dKey(x.t) > p.day).length;
        if (TL.ruleExit(d1, li, p.rule, S)) await fin(last.c >= p.entry ? 'ziel' : 'tagesende', last.c, '✅ Jetzt verkaufen: ' + p.name + ' (' + p.gn + '), die Ausstiegsregel greift. Stand ' + fmtp(last.c, p.k));
        else if (held >= (p.rule.max || 10)) await fin('tagesende', last.c, p.name + ' (' + p.gn + '): ' + (p.rule.max || 10) + ' Tage erreicht, jetzt verkaufen. Stand ' + fmtp(last.c, p.k));
      }
    }
    if (win) for (const R of rules) for (const y of R.syms) {
      const key = R.id + '|' + y; if (t.autoSent[key] === dayKey || fetches <= 0) continue;
      if (t.autoPos.some((q) => q.y === y && q.rid === R.id && q.state === 'offen')) continue;
      const pr = TL.trProduct(y); if (pr.none || (t.tight && pr.etf)) continue;
      if (!((y + '1d2y') in cache)) fetches--; // nur echte Abrufe zaehlen: mehrere Regeln auf demselben Markt teilen sich die Kerzen
      const d1 = await candlesOf(y, '1d', '2y'); if (!d1 || d1.length < 210) continue;
      const li = d1.length - 1, last = d1[li]; if (dKey(last.t) !== dayKey) continue;
      t.autoSent[key] = dayKey; dirty = true;
      const S = TL.ruleSeries(d1); if (!TL.ruleHit(d1, li, R.rule, S)) continue;
      const atr = S.atr[li], ins = TL.INSTRUMENTS.find((i) => i.y === y) || { k: 'B:' + y, name: AUTO_NAMES[y] || y, y, dec: 2, type: /^\^/.test(y) ? 'idx' : 'etf' };
      // Hoechstens eine Meldung pro Abend aus der Suche; keine, wenn heute schon ein IBS-Signal kam (du nimmst hoechstens eins) oder das Buendel voll ist.
      // Diese Treffer verfolgt der Dienst still weiter: fuer die Live-Pruefung und den Schatten-Bot.
      const ibsToday = (t.ibsPos || []).some((q) => q.day === dayKey && !q.skip), autoToday = t.autoPos.some((q) => q.day === dayKey && !q.silent);
      const silent = autoToday || (t.ibsMax1 && ibsToday) || TL.riskBudget(openRiskOf(t, null), y, { riskP: t.riskP > 0 ? t.riskP : 1, heat: t.heat || 5 }).full;
      const pid = ins.k + ':a' + Object.keys(t.autoAnn).indexOf(R.id) + ':' + dayKey, stop = last.c - 3 * atr, g = 'auto:' + R.id, st = R.stats;
      t.autoPos.push({ id: pid, rid: R.id, rule: R.rule, k: ins.k, y, name: ins.name, entry: last.c, stop, atr, day: dayKey, state: 'offen', at: nowMs, g, gn: R.name, ex: TL.expOf(st), pw: { n: st.n, win: st.win }, silent: silent || undefined, skip: silent || undefined, risk: silent ? 0 : undefined });
      if (silent) continue;
      await send('a:' + pid, { g, gn: R.name, pw: { n: st.n, win: st.win, weak: true }, d: { k: ins.k, dir: 1, entry: last.c, stop, kind: 'auto' }, title: '🧪 Neu entdeckt · ' + ins.name,
        body: ins.name + ' Long (' + R.name + '): ' + R.text + ' Jetzt kurz vor Handelsschluss kaufen, ca. ' + fmtp(last.c, ins.k) + ', Notstop ' + fmtp(stop, ins.k) + '. Neu aus der Sonntags-Suche, noch in Bewährung: Rückrechnung ' + st.n + ' Trades, ' + Math.round(st.win * 100) + ' % Gewinner, Ø +' + (+st.mean).toFixed(2).replace('.', ',') + ' % nach Kosten. Bis die Live-Prüfung genug Trades hat: halbe Größe.' + tradeTxt(t, ins, 3 * atr / last.c * 100, pid), tag: 'auto-' + ins.k, url: './' });
    }
    t.autoPos = t.autoPos.filter((p) => p.state === 'offen' || nowMs - (p.exitAt || p.at) < 3 * 86400e3);
    for (const k of Object.keys(t.autoSent)) if (t.autoSent[k] !== dayKey) delete t.autoSent[k];
  }
  // 10) Depot-Strategien (Wochen bis Monate): am ersten Werktag des Monats die Aufteilung fuer den neuen Monat
  if (t.depotOn !== false && weekday && clk.min >= 8 * 60 && clk.min < 10 * 60) {
    const mk = dayKey.slice(0, 7), pm = new Date(Date.parse(mk + '-15T12:00:00Z') - 30 * 86400e3).toISOString().slice(0, 7);
    if (t.depotMonth !== mk) {
      const qm = await moreCfg(env, nowMs), ks = qm.depotPassed || [];
      if (ks.length && qm.depotMonth === pm) {
        t.depotMonth = mk; t.depotLast = t.depotLast || {}; dirty = true;
        const lines = ks.map((k) => { const d = qm.depot[k], txt = TL.depotText(d.now), old = t.depotLast[k], ch = old != null && old !== txt; t.depotLast[k] = txt; return (ch ? '🔄 ' : '') + d.name.split(':')[0].replace(/ über dem.*/, '') + ': ' + txt + (ch ? ' (vorher ' + old + ')' : ''); });
        const mn = new Intl.DateTimeFormat('de-DE', { month: 'long', timeZone: 'Europe/Berlin' }).format(new Date(nowMs));
        await send('dp:' + mk, { title: 'Depot-Strategien für ' + mn, body: lines.join(' · ') + '. Gilt bis Monatsende. Details in der App unter Depot.', tag: 'depot', url: './' });
      }
    }
  }
  // 6) Gemeldete Signale verfolgen: ausgeloest, 1R, Ziel, Stop, Einstand, Tagesende, verfallen
  const live = (t.track || []).filter((x) => x.state === 'wartet' || x.state === 'offen');
  for (const x of live) {
    const c5 = await candlesOf(x.y, '5m', '5d');
    if (!c5 || !c5.length) continue;
    rep.tracked = (rep.tracked || 0) + 1;
    let i0 = -1; for (let i = 0; i < c5.length; i++) { if (c5[i].t < x.t) i0 = i; else break; }
    const sim = TL.simulate({ i: i0, dir: x.dir, mode: x.mode, entry: x.entry, stop: x.stop, target: x.target, expires: x.expires, be: x.be, part: x.part }, c5, 0);
    const mine = (t.trades || []).some((tr) => tr.sig === x.id); // eigener Tagebuch-Trade meldet sich schon selbst
    const nm = x.name + ' ' + (x.dir > 0 ? 'Long' : 'Short') + ' (' + x.cls + ')';
    const done = (state, txt) => { x.state = state; x.r = sim.r; x.exitAt = sim.exitT || nowMs; dirty = true; const spX = x.entry > 0 ? Math.abs(x.entry - x.stop) / x.entry : null, rr = sim.r != null ? Math.round(sim.r * 100) / 100 : null;
      logTrade({ id: x.id, k: x.k, y: x.y, name: x.name, dir: x.dir, cls: x.cls, grade: x.grade, g: x.g || TL.groupOf(x), t: x.t, fillT: x.fillT || null, x: x.exitAt, state, r: rr, e: sim.entry || x.entry, sp: spX, pct: rr != null && spX ? Math.round(rr * spX * 10000) / 100 : null, ex: x.ex || null, risk: x.risk, skip: x.skip }); return txt; };
    if (sim.filled && x.state === 'wartet') { x.state = 'offen'; x.fillT = sim.fillT; dirty = true; if (!mine) await send('k:' + x.id + ':fill', { pw: x.pw ? Object.assign({ weak: x.cls === 'Finder' }, x.pw) : null, d: { k: x.k, dir: x.dir, entry: sim.entry, stop: x.stop, tp1: x.part ? x.entry + x.dir * Math.abs(x.entry - x.stop) : null, target: x.target, kind: 'fill' }, title: 'Einstieg · ' + x.name, body: '🎯 Einstieg: ' + nm + ' ausgelöst bei ' + fmtp(sim.entry, x.k) + '. Stop ' + fmtp(x.stop, x.k) + (x.part ? ' · TP1 ' + fmtp(x.entry + x.dir * Math.abs(x.entry - x.stop), x.k) : '') + ' · Ziel ' + fmtp(x.target, x.k) + '. Stop jetzt beim Broker setzen. Ich melde mich bei TP1, Ziel oder Stop.', tag: 'trk-' + x.id }); }
    if (sim.filled && sim.mfe >= 1 && !x.r1) { x.r1 = nowMs; dirty = true; if (!mine && (sim.r == null || sim.r > 0)) await send('k:' + x.id + ':r1', { body: x.part ? '💰 TP1 erreicht: ' + nm + ' bei ' + fmtp(x.entry + x.dir * Math.abs(x.entry - x.stop), x.k) + ' (+1R). Jetzt die Hälfte verkaufen (+0,5R gesichert) und den Stop für den Rest auf Einstand ' + fmtp(sim.entry, x.k) + ' ziehen. Rest läuft bis TP2 ' + fmtp(x.target, x.k) + '. Ab jetzt kann dieser Trade nicht mehr im Minus enden.' : nm + ' liegt 1R im Plus.' + (x.be ? ' Laut Rückrechnung lohnt es sich jetzt, den Stop auf Einstand ' + fmtp(sim.entry, x.k) + ' zu ziehen.' : ' Laut Rückrechnung ist es besser, den Stop stehen zu lassen.'), tag: 'trk-' + x.id }); }
    if (sim.filled && sim.r != null) {
      const how = sim.how === 'Ziel' ? 'ziel' : (sim.how === 'Stop' ? 'stop' : (sim.how === 'Einstand' ? 'einstand' : 'tagesende'));
      const txt = how === 'ziel' ? '✅ ' + (x.part && sim.part ? 'TP2' : 'TP') + ' erreicht: ' + nm + ' bei ' + fmtp(x.target, x.k) + ' (gesamt +' + sim.r.toFixed(1).replace('.', ',') + 'R).'
        : how === 'stop' ? '❌ SL erreicht: ' + nm + ' bei ' + fmtp(x.stop, x.k) + ' (−1R).'
        : how === 'einstand' ? 'Rest bei Einstand ' + fmtp(sim.entry, x.k) + ' ausgestoppt: ' + nm + (sim.part ? ' bringt gesamt +' + sim.r.toFixed(1).replace('.', ',') + 'R (Teilgewinn bei TP1).' : ' (0R).')
        : 'Tagesende: ' + nm + ' jetzt schließen, Stand ' + (sim.r >= 0 ? '+' : '') + sim.r.toFixed(1).replace('.', ',') + 'R.';
      done(how, txt);
      if (!mine) await send('k:' + x.id + ':done', { body: txt, tag: 'trk-' + x.id });
    } else if (!sim.filled && (sim.how === 'verpasst' || nowMs > x.expires)) {
      done(sim.how === 'verpasst' ? 'verpasst' : 'verfallen');
      if (!mine) await send('k:' + x.id + ':exp', { body: nm + ': ' + (sim.how === 'verpasst' ? 'Kurs lief ohne Ausführung zum Ziel. Order löschen.' : 'Order nicht ausgelöst und jetzt verfallen. Order löschen.'), tag: 'trk-' + x.id });
    }
  }
  if (t.track) t.track = t.track.filter((x) => x.state === 'wartet' || x.state === 'offen' || nowMs - (x.exitAt || x.at) < 86400e3);
  // 10b) US-Staatsanleihen zum Monatsende: Kauf zum Schluss, wenn noch 5 Handelstage im Monat folgen, Verkauf zum Schluss des letzten Handelstags
  if (t.depotOn !== false && weekday) {
    const ny = nyMin(nowMs), nyKey = new Date(nowMs - 5 * 3600e3).toISOString().slice(0, 10);
    if (ny >= 15 * 60 + 40 && ny < 15 * 60 + 56 && !nyseHoliday(nyKey)) {
      const left = nyseDaysLeftInMonth(nyKey), mk = nyKey.slice(0, 7); t.eom = t.eom || {};
      if ((left === 5 && t.eom.buy !== mk) || (left === 0 && t.eom.buy === mk && t.eom.sell !== mk)) {
        const qc = await calCfg(env, nowMs);
        if ((qc.passed || []).includes('eom:tlt5')) {
          const d1 = await candlesOf('TLT', '1d', '1mo'), px = d1 && d1.length ? d1[d1.length - 1].c : null, x = qc.stats['eom:tlt5'];
          if (left === 5) { t.eom.buy = mk; t.eom.px = px; dirty = true;
            await send('eom:' + mk, { title: 'Monatsende · US-Anleihen', body: 'US-Staatsanleihen 20+ Jahre: heute kurz vor US-Handelsschluss kaufen, am letzten Handelstag des Monats zum Schluss verkaufen (5 Handelstage). Bei Trade Republic: iShares $ Treasury Bond 20+yr UCITS ETF, am besten die in Euro abgesicherte Variante, sonst überlagert der Dollarkurs den Effekt. Kein Hebel nötig.' + (x && x.n ? ' Rückrechnung seit 2002: ' + x.n + ' Monate, ' + Math.round(x.win * 100) + ' % Gewinner, Ø +' + x.mean.toFixed(2).replace('.', ',') + ' % nach Kosten.' : '') + ' Ich melde mich zum Verkauf.', tag: 'eom', url: './' }); }
          else { t.eom.sell = mk; dirty = true; const pc = px && t.eom.px ? (px / t.eom.px - 1) * 100 : null;
            await send('eomx:' + mk, { title: 'Monatsende · US-Anleihen verkaufen', body: 'Letzter Handelstag des Monats: US-Anleihen jetzt zum Schluss verkaufen.' + (pc != null ? ' TLT seit dem Kauf: ' + (pc >= 0 ? '+' : '−') + Math.abs(pc).toFixed(2).replace('.', ',') + ' % (in Dollar).' : ''), tag: 'eom', url: './' }); }
        }
      }
    }
  }
  // 10c) Aktien-Korb: am Monatsanfang die 10 staerksten DAX-Aktien, Meldung um 8:30 Uhr mit den Wechseln
  if (t.depotOn !== false && weekday && clk.min >= 8 * 60 + 30 && clk.min < 8 * 60 + 45) {
    const kb = await korbCfg(env, nowMs);
    if (kb.passed && kb.day && t.korbDay !== kb.day && nowMs - Date.parse(kb.day) < 12 * 86400e3) {
      const first = !t.korbDay, pf = kb.perf, pc = (x) => String(x).replace('.', ','); t.korbDay = kb.day; dirty = true;
      const chg = first || (!kb.in.length && !kb.out.length) ? '' : 'Verkaufen: ' + (kb.out.join(', ') || 'nichts') + '. Kaufen: ' + (kb.in.join(', ') || 'nichts') + '. ';
      await send('korb:' + kb.day, { title: 'Aktien-Korb · ' + (first ? 'Start' : kb.in.length ? kb.in.length + ' Wechsel' : 'keine Änderung'),
        body: (first ? 'Die 10 stärksten DAX-Aktien der letzten 12 Monate, gleich gewichtet: ' : chg + 'Der Korb für diesen Monat: ') + kb.top.join(', ') + '. Heute zum Xetra-Handel (ab 9 Uhr) umsetzen, bis zum nächsten Monatsanfang halten. Ohne Hebel, als Aktie bei Trade Republic.' + (pf && pf.s && pf.b ? ' Rückrechnung seit 2010: +' + pc(pf.s.cagr) + ' % pro Jahr gegenüber +' + pc(pf.b.cagr) + ' % für alle DAX-Aktien gleich gewichtet, größter Rückgang ' + pf.s.maxDD + ' %.' : ''), tag: 'korb', url: './', d: { kind: 'korb', top: kb.top, in: kb.in, out: kb.out } });
    }
  }
  // 11) Morgen-Briefing (07:45) und Abend-Bilanz (22:15) an Werktagen: Lage, Termine, offene Positionen, Ergebnis des Tages
  if (weekday && t.brief !== false) {
    const pct = (x) => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(1).replace('.', ',') + ' %';
    const eurR = t.acct > 0 && t.riskP > 0 ? t.acct * t.riskP / 100 : 0;
    const highs = async (from, to) => { let c = cal; if (!c) { try { c = (await getCalendar(env, nowMs)).data; } catch (e) { c = []; } }
      return (c || []).filter((e) => e.impact === 'High' && (!t.ccys || !t.ccys.length || t.ccys.includes(e.country))).map((e) => Object.assign({}, e, { t: Date.parse(e.date) })).filter((e) => e.t >= from && e.t < to).slice(0, 5); };
    const openPos = () => [].concat((t.ibsPos || []).filter((p) => p.state === 'offen').map((p) => p.name + ' (IBS)'), (t.swingPos || []).filter((p) => p.state === 'offen' || p.state === 'wartet').map((p) => p.name + ' (Swing' + (p.state === 'wartet' ? ', Kauf zur Eröffnung' : '') + ')'), (t.track || []).filter((x) => x.state === 'wartet' || x.state === 'offen').map((x) => x.name + ' (' + x.cls + ')'));
    t.briefs = t.briefs || {};
    if (clk.min >= 7 * 60 + 45 && clk.min < 8 * 60 && !t.briefs['m:' + dayKey]) {
      const mk = [['ES=F', 'S&P-Future'], ['NQ=F', 'Nasdaq-Future'], ['GC=F', 'Gold'], ['EURUSD=X', 'EUR/USD']], moves = [];
      for (const [sym, nm] of mk) { const c = await candlesOf(sym, '1d', '5d'); if (c && c.length > 1) moves.push(nm + ' ' + pct((c[c.length - 1].c / c[c.length - 2].c - 1) * 100)); }
      const vx = await candlesOf('^VIX', '1d', '5d'), vix = vx && vx.length ? vx[vx.length - 1].c : null;
      const ev = await highs(nowMs, nowMs + 16 * 3600e3), op = openPos();
      const y = (t.trackLog || []).filter((x) => x.r != null && berlinDay(x.t) !== dayKey && nowMs - x.t < 4 * 86400e3);
      const lastDay = y.length ? berlinDay(y[y.length - 1].t) : null, yd = y.filter((x) => berlinDay(x.t) === lastDay), yr = yd.reduce((a, x) => a + x.r, 0);
      const lines = [];
      if (moves.length) lines.push('Über Nacht: ' + moves.join(', ') + '.');
      if (vix != null) lines.push('VIX ' + vix.toFixed(1).replace('.', ',') + (vix >= 25 ? ': nervöser Markt, Positionen kleiner.' : vix >= 18 ? ': lebhaft, gut für die Crème-Setups.' : ': ruhig, eher wenige Signale.'));
      lines.push(ev.length ? 'Termine: ' + ev.map((e) => hhmm(e.t) + ' ' + e.country + ' ' + e.title).join(', ') + '. 15 Min davor und danach keine neuen Trades.' : 'Keine wichtigen Termine heute.');
      lines.push(op.length ? 'Offen: ' + op.join(', ') + '.' : 'Keine offenen Positionen.');
      if (yd.length) lines.push('Letzter Handelstag: ' + yd.length + ' Signal' + (yd.length > 1 ? 'e' : '') + ', ' + (yr >= 0 ? '+' : '−') + Math.abs(yr).toFixed(1).replace('.', ',') + ' R' + (eurR ? ' (' + (yr >= 0 ? '+' : '−') + Math.round(Math.abs(yr) * eurR) + ' €)' : '') + '.');
      lines.push('Ablauf: Scanner ab 08:00 (London) und 14:30 (New York), IBS-Check 21:45.');
      t.briefs['m:' + dayKey] = 1; t.brief = { kind: 'm', day: dayKey, at: nowMs, lines }; dirty = true;
      await send('bm:' + dayKey, { title: 'Morgen-Briefing', body: lines.join(' '), tag: 'brief', url: './' });
    }
    if (clk.min >= 22 * 60 + 15 && clk.min < 22 * 60 + 30 && !t.briefs['e:' + dayKey]) {
      const td = (t.trackLog || []).filter((x) => berlinDay(x.t) === dayKey), done = td.filter((x) => x.r != null), sr = done.reduce((a, x) => a + x.r, 0), win = done.filter((x) => x.r > 0).length;
      const ib = (t.ibsPos || []).filter((p) => p.day === dayKey), ibx = (t.ibsPos || []).filter((p) => p.state !== 'offen' && p.exitAt && berlinDay(p.exitAt) === dayKey && p.pct != null);
      const tomorrow = Date.parse(dayKey + 'T22:00:00Z') + 2 * 3600e3, ev = await highs(tomorrow, tomorrow + 24 * 3600e3), op = openPos();
      const lines = [];
      lines.push(done.length ? 'Heute: ' + done.length + ' Signal' + (done.length > 1 ? 'e' : '') + ' abgeschlossen, ' + win + ' im Plus, zusammen ' + (sr >= 0 ? '+' : '−') + Math.abs(sr).toFixed(1).replace('.', ',') + ' R' + (eurR ? ' (' + (sr >= 0 ? '+' : '−') + Math.round(Math.abs(sr) * eurR) + ' € bei ' + Math.round(eurR) + ' € Risiko je Trade)' : '') + '.' : 'Heute kein Intraday-Signal abgeschlossen. Kein Signal ist auch ein Ergebnis: die Regeln haben nichts Gutes gesehen.');
      if (ibx.length) lines.push('Verkauft: ' + ibx.map((p) => p.name + ' ' + pct(p.pct)).join(', ') + '.');
      if (ib.length) lines.push('Neu gekauft (IBS): ' + ib.map((p) => p.name).join(', ') + '.');
      if (!done.length && !ib.length) { const rd = t.radar && t.radar.day === dayKey ? t.radar : null, low = rd && rd.items.filter((x) => x.up)[0];
        lines.push('Warum nichts kam: ' + (rd && rd.vix != null ? 'VIX ' + String(rd.vix).replace('.', ',') + (rd.vix < 20 ? ' (die Intraday-Stufe braucht 20)' : '') + '. ' : '') + (low ? 'Kein US-Markt schloss im unteren Fünftel, am nächsten war ' + low.nm + ' mit IBS ' + low.ibs.toFixed(2).replace('.', ',') + ' um ' + hhmm(rd.at) + ' Uhr.' : 'Kein Markt hat die Regeln erfüllt.') + ' Die Regeln kaufen Schwäche: In ruhig steigenden Märkten ist Stille normal.'); }
      lines.push(op.length ? 'Über Nacht offen: ' + op.join(', ') + '.' : 'Nichts über Nacht offen.');
      lines.push(ev.length ? 'Morgen wichtig: ' + ev.map((e) => hhmm(e.t) + ' ' + e.country + ' ' + e.title).join(', ') + '.' : 'Morgen keine wichtigen Termine.');
      if (done.length) lines.push('Trag in der App unter Tagebuch ein, welche du wirklich gehandelt hast.');
      t.briefs['e:' + dayKey] = 1; t.brief = { kind: 'e', day: dayKey, at: nowMs, lines }; dirty = true;
      await send('be:' + dayKey, { title: 'Abend-Bilanz', body: lines.join(' '), tag: 'brief', url: './' });
    }
    for (const k of Object.keys(t.briefs)) if (k.slice(2) < berlinDay(nowMs - 5 * 86400e3)) { delete t.briefs[k]; dirty = true; }
  }
  // 12) Wochenbericht Sonntag 18:00: Ergebnis der Woche je Strategie, beste und schwaechste Trades, Termine der neuen Woche
  if (clk.wd === 'Sun' && t.brief !== false && clk.min >= 18 * 60 && clk.min < 18 * 60 + 15) {
    t.briefs = t.briefs || {};
    if (!t.briefs['w:' + dayKey]) {
      const eurR = t.acct > 0 && t.riskP > 0 ? t.acct * t.riskP / 100 : 0, wk = (t.trackLog || []).filter((x) => x.r != null && nowMs - x.t < 7 * 86400e3 && x.t < nowMs);
      const grp = (c) => /Swing/.test(c) ? 'Swing' : /IBS/.test(c) ? 'IBS' : /B\+|B grün/.test(c) ? 'B+' : 'Crème', g = {};
      wk.forEach((x) => { const k = grp(x.cls || ''); g[k] = g[k] || { n: 0, r: 0, w: 0 }; g[k].n++; g[k].r += x.r; if (x.r > 0) g[k].w++; });
      const sr = wk.reduce((a, x) => a + x.r, 0), fr = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(1).replace('.', ',');
      const lines = [];
      lines.push(wk.length ? 'Woche: ' + wk.length + ' Signale, ' + wk.filter((x) => x.r > 0).length + ' Gewinner, ' + fr(sr) + ' R' + (eurR ? ' (' + (sr >= 0 ? '+' : '−') + Math.round(Math.abs(sr) * eurR) + ' €)' : '') + '.' : 'Diese Woche keine abgeschlossenen Signale.');
      const gk = Object.keys(g); if (gk.length > 1) lines.push('Je Strategie: ' + gk.map((k) => k + ' ' + g[k].n + '× ' + fr(g[k].r) + ' R').join(', ') + '.');
      if (wk.length > 2) { const so = wk.slice().sort((a, b) => b.r - a.r); lines.push('Bester: ' + so[0].name + ' ' + fr(so[0].r) + ' R, schwächster: ' + so[so.length - 1].name + ' ' + fr(so[so.length - 1].r) + ' R.'); }
      let c = cal; if (!c) { try { c = (await getCalendar(env, nowMs)).data; } catch (e) { c = []; } }
      const ev = (c || []).filter((e) => e.impact === 'High' && (!t.ccys || !t.ccys.length || t.ccys.includes(e.country))).map((e) => Object.assign({}, e, { t: Date.parse(e.date) })).filter((e) => e.t > nowMs && e.t < nowMs + 6 * 86400e3);
      if (ev.length) { const wd = new Intl.DateTimeFormat('de-DE', { weekday: 'short', timeZone: 'Europe/Berlin' }); lines.push('Neue Woche: ' + ev.slice(0, 6).map((e) => wd.format(new Date(e.t)) + ' ' + hhmm(e.t) + ' ' + e.country + ' ' + e.title).join(', ') + '.'); }
      // Schatten-Bot, Live-Pruefung, Strategiesuche
      const sh = TL.shadowRun(t.trackLog || [], { cap: t.shadowCap || 1000, riskP: t.riskP || 1, fee: t.fee != null ? t.fee : 1, heat: t.heat || 5 });
      if (sh.n) { const wkN = sh.trades.filter((o) => !o.skip && nowMs - o.x < 7 * 86400e3), wkE = wkN.reduce((a, o) => a + o.net, 0), eu = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(0) + ' €';
        lines.push('Schatten-Bot: Woche ' + eu(wkE) + ' (' + wkN.length + ' Trades), seit Start ' + eu(sh.net) + ' auf ' + Math.round(sh.cap) + ' € Kapital, davon Gebühren und Spread −' + Math.round(sh.fees + sh.spread + sh.fin) + ' €.'); }
      const lcq = ((t.lc && t.lc.groups) || []).filter((q) => q.status === 'warnung' || q.status === 'beobachten');
      lines.push(lcq.length ? 'Live-Prüfung: ' + lcq.map((q) => q.name + (q.status === 'warnung' ? ' pausiert' : ' unter Beobachtung')).join(', ') + '.' : 'Live-Prüfung: alle Strategien mit genug Trades liegen im erwarteten Bereich.');
      const qa = await autoCfg(env, nowMs);
      if (qa.week) lines.push('Strategiesuche (' + qa.week + '): ' + qa.batch + ' neue Regeln geprüft, ' + (qa.found && qa.found.length ? qa.found.length + ' bestanden: ' + qa.found.slice(0, 3).map((f) => f.name).join(', ') : 'keine hat alle Hürden genommen') + '. In Bewährung: ' + ((qa.live || []).length || 'keine') + '.');
      lines.push('Ein Wochenergebnis sagt wenig, entscheidend ist der Schnitt über viele Trades. Bleib bei den Regeln.');
      t.briefs['w:' + dayKey] = 1; t.brief = { kind: 'w', day: dayKey, at: nowMs, lines }; dirty = true;
      await send('bw:' + dayKey, { title: 'Wochenbericht', body: lines.join(' '), tag: 'brief', url: './' });
    }
  }
  // 13) Live gegen Rueckrechnung: je Strategie die echten Ergebnisse gegen die Erwartung der Rueckrechnung.
  // Deutlich darunter (z unter -2,5, mind. 15 Trades): Strategie pausiert, ihre Signale kommen als „Pausiert“. Wieder im Rahmen: Pause aufgehoben.
  const tlog = t.trackLog || [];
  if (t.lcN !== tlog.length || !t.lc) {
    t.lcN = tlog.length; dirty = true;
    const lc = TL.liveCheck(tlog), pc = (v) => v == null ? '–' : Math.round(v * 100) + ' %', mu = (v, u) => v == null ? '–' : (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2).replace('.', ',') + (u === 'R' ? ' R' : ' %');
    t.lc = Object.assign({ paused: {} }, t.lc || {}, { at: nowMs, groups: lc });
    for (const q of lc) {
      if (q.status === 'warnung' && !t.lc.paused[q.g]) { t.lc.paused[q.g] = nowMs;
        await send('lc:' + q.g.slice(0, 60) + ':' + dayKey, { title: '⚠️ Strategie pausiert · ' + q.name, body: q.name + ' liegt live deutlich unter der Rückrechnung: ' + q.nt + ' Trades, ' + pc(q.win) + ' Gewinner statt erwartet ' + pc(q.expWin) + (q.mean != null ? ', Ø ' + mu(q.mean, q.unit) + ' statt ' + mu(q.expMean, q.unit) : '') + '. Mit normalem Pech ist das kaum zu erklären. Ab jetzt kommen ihre Signale mit „Pausiert“: nicht handeln. Der Schatten-Bot verfolgt sie weiter, ist sie wieder im Rahmen, melde ich mich.', tag: 'lc', url: './' }); }
      else if (t.lc.paused[q.g] && q.status === 'ok') { delete t.lc.paused[q.g];
        await send('lcok:' + q.g.slice(0, 60) + ':' + dayKey, { title: '✅ Wieder im Rahmen · ' + q.name, body: q.name + ' liegt live wieder im erwarteten Bereich: ' + q.nt + ' Trades, ' + pc(q.win) + ' Gewinner, erwartet ' + pc(q.expWin) + '. Die Pause ist aufgehoben.', tag: 'lc', url: './' }); }
    }
  }
  // 14) Waechter: Kursdaten, GitHub und Herzschlag. Stille soll nie heissen, dass der Dienst stillsteht.
  t.wd = t.wd || {};
  // Gegenprobe mit einem verlaesslichen Kurs: wenn alle Abrufe scheitern, oder in der Handelszeit alle 10 Min, falls sonst nichts abgefragt wurde
  const mh = weekday && clk.min >= 8 * 60 && clk.min < 22 * 60 + 30;
  if (ds.ok === 0 && (ds.fail > 0 || (mh && nowMs - (t.wd.probeAt || 0) > 10 * 60e3))) { t.wd.probeAt = nowMs; await candlesOf('ES=F', '1d', '5d'); }
  if (ds.ok + ds.fail >= 1) {
    if (ds.ok === 0) { if (!t.wd.dataSince) { t.wd.dataSince = nowMs; dirty = true; } }
    else if (t.wd.dataSince) { const was = t.wd.dataSent; t.wd.dataSince = null; t.wd.dataSent = null; dirty = true;
      if (was) await send('wd:dataok:' + was, { title: '✅ Kursdaten wieder da', body: 'Der Dienst bekommt wieder Kurse, die Signale laufen normal.', tag: 'wd', url: './' }); }
  }
  if (t.wd.dataSince && !t.wd.dataSent && nowMs - t.wd.dataSince > 30 * 60e3 && mh) { t.wd.dataSent = nowMs; dirty = true;
    await send('wd:data:' + t.wd.dataSince, { title: '⚠️ Dienst: Kursdaten fehlen', body: 'Seit ' + hhmm(t.wd.dataSince) + ' Uhr bekommt der Dienst keine Kurse. Solange können Signale ausbleiben: Stille heißt gerade nicht „kein Signal“. Ich melde mich, sobald es wieder läuft.', tag: 'wd', url: './' }); }
  if (nowMs - (t.wd.ghAt || 0) > 3 * 3600e3) {
    t.wd.ghAt = nowMs; dirty = true;
    try {
      const r = await fetch('https://api.github.com/repos/' + (env.GH_REPO || 'jb19244/Value-Slip-Handy-') + '/actions/runs?per_page=40', { headers: { 'User-Agent': 'TradeCheck-Waechter', Accept: 'application/vnd.github+json' } });
      if (r.ok) {
        const runs = ((await r.json()).workflow_runs || []), seen = {}, bad = [];
        for (const w of runs) { if (seen[w.name]) continue;
          if (w.status === 'completed') { seen[w.name] = 1; if (['failure', 'startup_failure', 'timed_out'].includes(w.conclusion) && nowMs - Date.parse(w.updated_at) < 36 * 3600e3) bad.push({ id: w.id, name: w.name, c: w.conclusion, at: Date.parse(w.updated_at) }); }
          else if (nowMs - Date.parse(w.created_at) > 2 * 3600e3) { seen[w.name] = 1; bad.push({ id: w.id, name: w.name, c: 'hängt', at: Date.parse(w.created_at) }); } }
        t.wd.gh = bad; t.wd.ghSent = t.wd.ghSent || {};
        const ghName = (n) => /pages build/i.test(n) ? 'Website (App-Updates)' : n;
        const ghWhy = (n) => /pages build/i.test(n) ? 'Neue App-Versionen und frische Daten kommen gerade nicht an, die App läuft mit dem letzten Stand weiter.' : /Push-Dienst/.test(n) ? 'Eine neue Version des Push-Dienstes wurde nicht aktiviert, die bisherige läuft weiter.' : 'Die Rückrechnung „' + n + '“ wurde nicht aktualisiert, die App rechnet mit dem letzten Stand.';
        for (const w of bad) { if (t.wd.ghSent[w.id]) continue; t.wd.ghSent[w.id] = nowMs;
          await send('wd:gh:' + w.id, { title: '⚠️ GitHub: ' + ghName(w.name) + (w.c === 'hängt' ? ' hängt' : ' fehlgeschlagen'), body: ghWhy(w.name) + ' Meist liegt das an GitHub selbst und löst sich von allein. Deine Signale laufen über den Push-Dienst bei Cloudflare normal weiter.', tag: 'wd', url: './' }); }
        for (const k of Object.keys(t.wd.ghSent)) if (nowMs - t.wd.ghSent[k] > 7 * 86400e3) delete t.wd.ghSent[k];
      }
    } catch (e) { /* GitHub nicht erreichbar: beim naechsten Mal */ }
  }
  // Erreichbarkeit der Ist-Werte fuer Termin-Ergebnisse alle 6 Stunden pruefen
  if (t.newsRes !== false && nowMs - (t.wd.tvAt || 0) > 6 * 3600e3) { t.wd.tvAt = nowMs; dirty = true; try { const r0 = await tvCalendar(env, nowMs, t.ccys && t.ccys.length ? t.ccys : ['USD', 'EUR']); t.wd.tv = Array.isArray(r0.data) ? 'ok' : 'leer'; } catch (e) { t.wd.tv = String(e && e.message || 'Fehler').slice(0, 40); } }
  t.hb = nowMs; if (nowMs - (t.hbSaved || 0) > 25 * 60e3) { t.hbSaved = nowMs; dirty = true; }
  // Aufraeumen: alte Sendungen vergessen
  for (const k of Object.keys(t.sent)) if (nowMs - t.sent[k] > 3 * 86400e3) { delete t.sent[k]; dirty = true; }
  if (dirty) await env.VS.put('trade', JSON.stringify(t));
  return rep;
}

export default {
  async fetch(request, env) {
    const allowed = originOf(env);
    if (!/^https:\/\/[^/]+$/.test(allowed)) {
      return json(500, 'ALLOWED_ORIGIN fehlt oder ist ungueltig (Beispiel: https://deinname.github.io)', {});
    }
    const headers = cors(allowed);
    // Nur Anfragen aus deiner App (Browser setzen Origin bei diesen Abrufen immer)
    if ((request.headers.get('Origin') || '') !== allowed) return json(403, 'Origin not allowed', headers);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (new URL(request.url).pathname.startsWith('/push/')) return push(request, headers, env, Date.now());
    if (new URL(request.url).pathname.startsWith('/op/')) return opProxy(request, headers);
    if (new URL(request.url).pathname.startsWith('/mkt/')) return mkt(request, headers, env, Date.now());
    if (new URL(request.url).pathname.startsWith('/trade/')) return tradeRoute(request, headers, env, Date.now());
    return proxy(request, headers, env);
  },
  async scheduled(event, env, ctx) {
    const at = event && event.scheduledTime ? event.scheduledTime : Date.now();
    // Value Slip (Sportwetten) ist abgeschaltet, nur noch Trade Check
    ctx.waitUntil(runTrade(env, at).catch(() => null));
  }
};
