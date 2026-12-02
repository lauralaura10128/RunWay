require('./core.js');
const C = globalThis.RRCore;
let pass = 0, fail = 0;
const ok = (c, m, x) => c ? (pass++, console.log('  PASS  ' + m))
                          : (fail++, console.log('  FAIL  ' + m + (x !== undefined ? '  -> ' + x : '')));

/* ---------- query string ---------- */
console.log('\nOverpass query');
{
  const q = C.overpassQuery(38.7223, -9.1393, 3040);
  ok(q.startsWith('[out:json][timeout:120];'), 'has json + timeout header');
  ok(q.includes('(around:3040,38.722300,-9.139300)'), 'around clause with rounded radius');
  ok(q.includes('->.w;') && q.includes('.w out body;'), 'assigns and outputs the street set');
  ok(q.includes('node(w.w);out body;'), 'outputs way nodes with tags');
  ok(q.includes('->.g;') && q.includes('.g out geom;'), 'outputs green areas with geometry');
  ok(q.includes('["foot"!~"^(no|private)$"]'), 'excludes foot=no server-side');
  ok(!/motorway|trunk/.test(q), 'never asks for motorway or trunk');
  ok(!q.includes(';;'), 'no empty statements');
  ok((q.match(/\(/g) || []).length === (q.match(/\)/g) || []).length, 'balanced parentheses');
  ok(q.split('"').length % 2 === 1, 'balanced quotes');
}

/* ---------- realistic response fixture ---------- */
const LAT0 = 38.7223, LON0 = -9.1393, N = 15, MID = 7;
const DLAT = 110 / 110574, DLON = 110 / (111320 * Math.cos(LAT0 * Math.PI / 180));
const latOf = r => LAT0 + (r - MID) * DLAT, lonOf = c => LON0 + (c - MID) * DLON;
const nid = (r, c) => 100000 + r * 100 + c;

const elements = [];
/* streets: "out body" shape - nodes array, tags, no geometry */
for (let r = 0; r < N; r++) {
  elements.push({ type: 'way', id: 7000 + r,
    nodes: Array.from({ length: N }, (_, c) => nid(r, c)),
    tags: r === MID ? { highway: 'secondary', maxspeed: '50', lanes: '2', lit: 'yes', surface: 'asphalt' }
                    : { highway: 'residential', surface: 'asphalt', lit: 'yes' } });
}
for (let c = 0; c < N; c++) {
  elements.push({ type: 'way', id: 8000 + c,
    nodes: Array.from({ length: N }, (_, r) => nid(r, c)),
    tags: c === MID ? { highway: 'primary', maxspeed: '50', lanes: '4' }
                    : { highway: 'residential', surface: 'asphalt' } });
}
/* a park path, unpaved and unlit */
elements.push({ type: 'way', id: 8500, nodes: [nid(2, 2), nid(2, 3), nid(3, 3), nid(3, 4)],
  tags: { highway: 'path', surface: 'ground', lit: 'no' } });
/* steps */
elements.push({ type: 'way', id: 8600, nodes: [nid(10, 10), nid(10, 11)],
  tags: { highway: 'steps', step_count: '42' } });
/* excluded ways that Overpass could still return */
elements.push({ type: 'way', id: 8700, nodes: [nid(12, 1), nid(12, 2)],
  tags: { highway: 'residential', access: 'private' } });
elements.push({ type: 'way', id: 8800, nodes: [nid(13, 1)], tags: { highway: 'footway' } });

/* nodes: "out body" shape */
for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
  const n = { type: 'node', id: nid(r, c), lat: latOf(r), lon: lonOf(c) };
  if ((r === MID || c === MID) && (r + c) % 4 === 0) n.tags = { highway: 'traffic_signals' };
  else if (r === 3 && c === 9) n.tags = { highway: 'crossing', crossing: 'traffic_signals' };
  else if (r === 9 && c === 3) n.tags = { highway: 'crossing', 'crossing:signals': 'yes' };
  elements.push(n);
}
elements.push({ type: 'node', id: 999999 }); /* malformed, no coords */

/* green: "out geom" shape - geometry AND nodes, no highway tag */
function greenWay(id, tags, r0, c0, r1, c1) {
  const ring = [[r0, c0], [r0, c1], [r1, c1], [r1, c0], [r0, c0]];
  return { type: 'way', id,
    nodes: ring.map((_, i) => 500000 + id * 10 + i),
    geometry: ring.map(([r, c]) => ({ lat: latOf(r), lon: lonOf(c) })),
    tags };
}
elements.push(greenWay(9001, { leisure: 'park', name: 'Parque de Teste' }, 1, 1, 5, 5));
elements.push(greenWay(9002, { natural: 'water', name: 'Tejo' }, 12, 6, 14, 14));
elements.push(greenWay(9003, { landuse: 'forest' }, 1, 10, 4, 14));
/* degenerate green: too few points */
elements.push({ type: 'way', id: 9004, tags: { leisure: 'garden' },
  geometry: [{ lat: latOf(0), lon: lonOf(0) }, { lat: latOf(0), lon: lonOf(1) }] });

const fixture = { version: 0.6, generator: 'Overpass API 0.7.62.1', elements };

console.log('\nParsing a realistic response');
const p = C.parseOverpass(fixture);
ok(p.ways.length === N * 2 + 3, 'routable highway ways kept for the walkability filter (single-node way dropped here)', p.ways.length);
ok(p.nodes.length === N * N, 'malformed node dropped', p.nodes.length);
ok(p.green.length === 3, 'three green polygons, degenerate one dropped', p.green.length);
ok(p.skipped === 3, 'counted the three skipped elements', p.skipped);
ok(!p.ways.some(w => w.id === 9001), 'park NOT misread as a street despite having a nodes array');
ok(!p.green.some(g => g.ring.length === N), 'streets NOT misread as green polygons');
{
  const park = p.green[0];
  ok(park.bbox[0] < park.bbox[2] && park.bbox[1] < park.bbox[3], 'green bbox is well formed');
  ok(C.pointInRing(latOf(3), lonOf(3), park.ring), 'park ring contains its own centre');
  ok(!C.pointInRing(latOf(11), lonOf(11), park.ring), 'park ring excludes a far point');
}

console.log('\nGraph from the parsed response');
const gi = C.buildGreenIndex(p.green);
const g = C.buildGraph({ nodes: p.nodes, ways: p.ways }, gi);
ok(g.nodes.size === N * N, 'graph has every node', g.nodes.size);
ok(g.de.length > 0, 'graph has directed edges', g.de.length);
{
  const ids = new Set(g.de.map(e => e.wayId));
  ok(!ids.has(8700), 'access=private way excluded from the graph');
  ok(!ids.has(8800), 'single-node way produced no edges');
  ok(ids.has(8500), 'park path included');
  ok(ids.has(8600), 'steps included (penalised, not removed)');
}
{
  let sig = 0;
  g.nodes.forEach(n => { if (n.signal) sig++; });
  ok(sig > 5, 'signals detected across all three tagging schemes', sig);
  ok(g.nodes.get(nid(3, 9)).signal, 'crossing=traffic_signals recognised');
  ok(g.nodes.get(nid(9, 3)).signal, 'crossing:signals=yes recognised');
}
{
  const greenEdges = g.de.filter(e => e.green).length;
  ok(greenEdges > 0, 'some edges fall inside green areas', greenEdges);
  ok(greenEdges < g.de.length, 'not everything is green', greenEdges + '/' + g.de.length);
  const unpaved = g.de.filter(e => e.paved === 0).length;
  ok(unpaved > 0, 'unpaved edges detected', unpaved);
  const unlit = g.de.filter(e => e.lit === false).length;
  ok(unlit > 0, 'lit=no edges detected', unlit);
  const busy = g.de.filter(e => e.busy > 0.7).length;
  ok(busy > 0, 'busy edges detected', busy);
}

console.log('\nElevation sampler (bilinear over a grid)');
{
  const n = 46, eles = new Float64Array(n * n);
  const latMin = LAT0 - 0.02, latMax = LAT0 + 0.02, lonMin = LON0 - 0.02, lonMax = LON0 + 0.02;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) eles[i * n + j] = j * 2; /* ramp east */
  const grid = { latMin, lonMin, latMax, lonMax, n, eles, failed: 0, total: 22 };
  const sample = (lat, lon) => {
    const fy = (lat - grid.latMin) / (grid.latMax - grid.latMin) * (n - 1);
    const fx = (lon - grid.lonMin) / (grid.lonMax - grid.lonMin) * (n - 1);
    const y = Math.max(0, Math.min(n - 2, Math.floor(fy))), x = Math.max(0, Math.min(n - 2, Math.floor(fx)));
    const ty = Math.max(0, Math.min(1, fy - y)), tx = Math.max(0, Math.min(1, fx - x));
    return eles[y * n + x] * (1 - tx) * (1 - ty) + eles[y * n + x + 1] * tx * (1 - ty) +
           eles[(y + 1) * n + x] * (1 - tx) * ty + eles[(y + 1) * n + x + 1] * tx * ty;
  };
  ok(Math.abs(sample(LAT0, lonMin) - 0) < 0.2, 'west edge samples low');
  ok(Math.abs(sample(LAT0, lonMax) - 90) < 0.6, 'east edge samples high', sample(LAT0, lonMax).toFixed(2));
  ok(sample(LAT0, LON0) > 40 && sample(LAT0, LON0) < 50, 'centre interpolates between', sample(LAT0, LON0).toFixed(2));
  ok(sample(LAT0, lonMax + 1) === sample(LAT0, lonMax), 'clamps outside the grid');
  C.applyElevation(g, sample);
  let nonZero = 0;
  g.nodes.forEach(nn => { if (nn.ele > 0) nonZero++; });
  ok(nonZero > N * N * 0.8, 'elevation applied to the graph', nonZero);
  const e0 = g.de.find(e => e.rise > 0);
  ok(!!e0, 'some edges have positive rise');
  ok(Math.abs(g.de[g.de.indexOf(e0)].rise + g.de[e0.rev].rise) < 1e-9, 'reverse edge has mirrored rise');
}

console.log('\nEnd to end on the fixture');
{
  const startNode = C.nearestNode(g, LAT0, LON0, 400);
  ok(startNode !== null, 'snapped a start node');
  const it = C.generateLoops(g, startNode, 3000,
    { signals: 0.8, green: 0.7, hilly: 0.5, surface: 0, lit: 0.3, busy: 0.8, turns: 0.3, avoidStairs: true },
    { bearings: 8, shapes: [3, 4], want: 3 });
  let r = it.next(), steps = 0;
  while (!r.done) { r = it.next(); steps++; }
  const res = r.value;
  ok(steps === 16, 'yielded progress for every candidate', steps);
  ok(res.routes.length > 0, 'produced routes on realistic data', res.routes.length);
  if (res.routes.length) {
    const st = res.routes[0].st;
    ok(Math.abs(st.lengthM - 3000) / 3000 < 0.2, 'close to the 3km target', (st.lengthM / 1000).toFixed(2) + 'km');
    ok(st.coords.length > 10, 'route has real geometry', st.coords.length + ' points');
    ok(st.eles.length === st.coords.length, 'one elevation per coordinate');
    ok(st.coords.every(c => c[0] > -10 && c[0] < -8 && c[1] > 38 && c[1] < 39), 'coords are lon,lat in order');
    ok(st.stepsM === 0, 'avoid-stairs kept the steps out', st.stepsM);
    const gpx = C.toGPX(st, 'fixture');
    ok(gpx.includes('<trkpt lat="38.'), 'gpx latitudes look right');
    ok((gpx.match(/<trkpt /g) || []).length === st.coords.length, 'gpx point count matches');
  }
}

(async function () {
  /* ---------- clock check ---------- */
  console.log('\nClock check against a public time service');
  require('./osm.js');
  const O = globalThis.RWOsm;
  const withFetch = async (impl) => {
    O._resetClockCheck();
    const prev = globalThis.fetch;
    globalThis.fetch = impl;
    try { return await O.clockSkewMs(300); } finally { globalThis.fetch = prev; }
  };
  const reply = (body) => () => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

  {
    // Device three days behind the real instant: skew is positive.
    const server = Date.now() + 3 * 86400000;
    const skew = await withFetch(reply({ unix_ms: server }));
    ok(skew !== null && Math.abs(skew - 3 * 86400000) < 5000,
       'reports how far the device clock is behind', skew);

    // Device ahead: skew is negative. The UI keys its wording off this sign.
    const skew2 = await withFetch(reply({ unix_ms: Date.now() - 2 * 86400000 }));
    ok(skew2 !== null && skew2 < 0, 'negative when the device is ahead', skew2);

    // A correct clock reads as a few milliseconds, not a false alarm.
    const skew3 = await withFetch(reply({ unix_ms: Date.now() }));
    ok(skew3 !== null && Math.abs(skew3) < 5000, 'about zero when the clock is right', skew3);

    // The service also returns seconds and an ISO string; both must work.
    const skew4 = await withFetch(reply({ unix: Math.floor(Date.now() / 1000) }));
    ok(skew4 !== null && Math.abs(skew4) < 5000, 'accepts unix seconds', skew4);
    const skew5 = await withFetch(reply({ utc: new Date().toISOString() }));
    ok(skew5 !== null && Math.abs(skew5) < 5000, 'accepts an ISO utc string', skew5);
  }

  {
    // Every failure must be silent and non-blocking: this is a check, not a
    // dependency, and the plan is still computed from the device clock.
    ok(await withFetch(() => Promise.reject(new Error('offline'))) === null, 'null when the request fails');
    ok(await withFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) })) === null,
       'null on a non-200 response');
    ok(await withFetch(reply({ nothing: 'useful' })) === null, 'null when the body has no time in it');
    ok(await withFetch(reply({ unix_ms: 'not a number' })) === null, 'null when the time is not a number');
    ok(await withFetch(() => new Promise(() => {})) === null, 'null when the service never answers');
  }

  {
    // One check per session: the plan form must not refetch on every keystroke.
    O._resetClockCheck();
    let calls = 0;
    const prev = globalThis.fetch;
    globalThis.fetch = () => { calls++; return Promise.resolve({ ok: true, json: () => Promise.resolve({ unix_ms: Date.now() }) }); };
    await O.clockSkewMs(300); await O.clockSkewMs(300); await O.clockSkewMs(300);
    globalThis.fetch = prev;
    ok(calls === 1, 'the result is memoised across calls', calls);
  }

  /* ---------- Overpass failover ---------- */
  console.log('\nOverpass mirrors: hedged failover');
  {
    O._setTimings(60, 400);          // hedge after 60ms, abandon a mirror after 400ms
    const M = O._mirrors;
    const store = {};
    globalThis.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; }, removeItem: k => { delete store[k]; } };

    const prevFetch = globalThis.fetch;
    // behaviour: ms to answer, or 'silent', or 'error', or an http status
    const scenario = (plan) => {
      const hits = [];
      globalThis.fetch = (url, opts) => {
        hits.push(url);
        const how = plan[url];
        return new Promise((resolve, reject) => {
          if (how === 'silent') {
            if (opts && opts.signal) opts.signal.addEventListener('abort', () => {
              const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
            });
            return;                                   // never answers on its own
          }
          if (how === 'error') return setTimeout(() => reject(new Error('refused')), 5);
          if (typeof how === 'number' && how >= 400) {
            return setTimeout(() => resolve({ ok: false, status: how, text: () => Promise.resolve('') }), 5);
          }
          setTimeout(() => resolve({ ok: true, status: 200,
            text: () => Promise.resolve(JSON.stringify({ elements: [{ type: 'way', id: 1 }], from: url })) }), how || 5);
        });
      };
      return hits;
    };

    // A healthy first mirror must cost exactly one request: Overpass counts
    // usage per application across every user, so hedging always would be rude.
    let hits = scenario({ [M[0]]: 5 });
    let got = await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    ok(got.from === M[0], 'uses the first mirror when it answers');
    ok(hits.length === 1, 'and makes exactly one request', hits.length);

    // The bug this replaces: a silent mirror used to block everything behind it.
    delete store['runway.overpass.lastOk'];
    hits = scenario({ [M[0]]: 'silent', [M[1]]: 10 });
    const t0 = Date.now();
    got = await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    const ms = Date.now() - t0;
    ok(got.from === M[1], 'falls through to a live mirror when the first goes silent', got.from);
    ok(ms < 350, 'and does so promptly rather than hanging', ms + 'ms');
    ok(hits.length === 2, 'the silent one is hedged, not waited on', hits.length);

    // An outright failure should not wait for the hedge delay at all.
    delete store['runway.overpass.lastOk'];
    hits = scenario({ [M[0]]: 'error', [M[1]]: 5 });
    const t1 = Date.now();
    got = await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    ok(got.from === M[1], 'a hard failure moves straight on');
    ok(Date.now() - t1 < 60, 'without waiting out the hedge timer', (Date.now() - t1) + 'ms');

    // 429 and 504 are Overpass saying "busy", not a usable answer.
    delete store['runway.overpass.lastOk'];
    scenario({ [M[0]]: 429, [M[1]]: 504, [M[2]]: 5 });
    got = await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    ok(got.from === M[2], 'treats 429 and 504 as failures, not results', got.from);

    // The winner is remembered, so a browser that met a dead mirror stops
    // meeting it first on every subsequent area load.
    delete store['runway.overpass.lastOk'];
    scenario({ [M[0]]: 'error', [M[1]]: 5 });
    await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    ok(store['runway.overpass.lastOk'] === M[1], 'remembers which mirror worked', store['runway.overpass.lastOk']);
    ok(O._mirrorOrder()[0] === M[1], 'and tries it first next time', O._mirrorOrder()[0]);
    hits = scenario({ [M[1]]: 5 });
    await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    ok(hits.length === 1 && hits[0] === M[1], 'so the next load is a single request to the good one', hits);

    // Everything down: one clear error naming what was tried, not a hang.
    delete store['runway.overpass.lastOk'];
    const allDead = {}; M.forEach(m => { allDead[m] = 'silent'; });
    scenario(allDead);
    let err = null;
    try { await O._fetchOverpass(38.7, -9.1, 1200, () => {}); } catch (e) { err = e; }
    ok(err !== null, 'rejects when every mirror is silent');
    ok(/No Overpass mirror answered/.test(err.message), 'with a message that says so', err && err.message.slice(0, 50));
    ok(M.every(m => err.message.includes(m.split('/')[2])), 'naming each mirror tried');

    // A loaded mirror can answer 200 with an HTML error page, or with JSON
    // holding no elements and a remark. Accepting either told the user there
    // were "no walkable streets" in the middle of a city.
    delete store['runway.overpass.lastOk'];
    const page = () => Promise.resolve({ ok: true, status: 200,
      text: () => Promise.resolve('<?xml version="1.0"?><html>at capacity</html>') });
    const empty = (remark) => () => Promise.resolve({ ok: true, status: 200,
      text: () => Promise.resolve(JSON.stringify(remark ? { elements: [], remark } : { elements: [] })) });
    const good = (url) => Promise.resolve({ ok: true, status: 200,
      text: () => Promise.resolve(JSON.stringify({ elements: [{ type: 'way', id: 1 }], from: url })) });

    globalThis.fetch = (url) => (url === M[0] ? page() : good(url));
    got = await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    ok(got.from === M[1], 'an HTML page served as 200 counts as a failure', got.from);

    delete store['runway.overpass.lastOk'];
    globalThis.fetch = (url) => (url === M[0] ? empty('runtime error: Query timed out')() : good(url));
    got = await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    ok(got.from === M[1], 'an empty result with a remark moves to the next mirror', got.from);

    delete store['runway.overpass.lastOk'];
    globalThis.fetch = () => empty()();
    err = null;
    try { await O._fetchOverpass(38.7, -9.1, 1200, () => {}); } catch (e) { err = e; }
    ok(err !== null && /returned nothing for this area/.test(err.message),
       'but every mirror empty is reported as being about the area, not a crash', err && err.message.slice(0, 60));
    ok(/overloaded/.test(err.message), 'while still allowing that the servers may be the cause');

    // A remembered mirror that has started failing must be forgotten, or every
    // later area load keeps trying the broken one first.
    store['runway.overpass.lastOk'] = M[0];
    globalThis.fetch = (url) => (url === M[0] ? page() : good(url));
    await O._fetchOverpass(38.7, -9.1, 1200, () => {});
    ok(store['runway.overpass.lastOk'] === M[1], 'a failing remembered mirror is replaced', store['runway.overpass.lastOk']);

    globalThis.fetch = prevFetch;
    delete globalThis.localStorage;
    O._setTimings(7000, 40000);
  }

  /* ---------- elevation batching ---------- */
  console.log('\nElevation: rate limits are waited out, not recorded as zero');
  {
    O._setEleBackoff([5, 10]);     // keep the test in milliseconds
    const prevFetch = globalThis.fetch;
    const pts = []; for (let i = 0; i < 250; i++) pts.push([38.7 + i * 1e-4, -9.1 + i * 1e-4]);

    // The bug: a 429 used to be swallowed and the points left at 0, so a hilly
    // route reported no ascent at all with nothing to say the data was missing.
    let calls = 0;
    globalThis.fetch = (url) => {
      calls++;
      const n = (url.match(/latitude=([^&]*)/)[1].split(',')).length;
      if (calls <= 2) return Promise.resolve({ ok: false, status: 429, json: () => Promise.resolve({}) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ elevation: new Array(n).fill(137) }) });
    };
    let r = await O.fetchElevationList(pts, () => {});
    ok(r.failed === 0, 'a 429 is retried rather than failing the batch', r.failed);
    ok(r.rateLimited === 2, 'and the rate limiting is counted', r.rateLimited);
    ok(Array.from(r.eles).every(v => v === 137), 'every point ends up with real data');

    // Persistent 429 must be reported, not silently zeroed.
    calls = 0;
    globalThis.fetch = () => Promise.resolve({ ok: false, status: 429, json: () => Promise.resolve({}) });
    r = await O.fetchElevationList(pts, () => {});
    ok(r.failed === r.total, 'gives up after the backoff and reports every batch failed', r.failed + '/' + r.total);
    ok(r.rateLimited > r.total, 'having retried each one', r.rateLimited);

    // A null or missing elevation must not become a silent 0 for other points.
    globalThis.fetch = (url) => {
      const n = (url.match(/latitude=([^&]*)/)[1].split(',')).length;
      const arr = new Array(n).fill(50); arr[3] = null;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ elevation: arr }) });
    };
    r = await O.fetchElevationList(pts, () => {});
    ok(r.failed === 0 && r.eles[0] === 50 && r.eles[3] === 0, 'a null point reads 0 without poisoning its neighbours');

    // Batches stay at 100: the coordinates ride in the URL and a larger batch
    // produces a URL too long to send at all.
    let maxCoords = 0;
    globalThis.fetch = (url) => {
      const n = (url.match(/latitude=([^&]*)/)[1].split(',')).length;
      if (n > maxCoords) maxCoords = n;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ elevation: new Array(n).fill(10) }) });
    };
    await O.fetchElevationList(pts, () => {});
    ok(maxCoords <= 100, 'no batch exceeds 100 coordinates', maxCoords);

    // The grid must stay inside the per-minute budget on its own.
    ok(O._gridN() * O._gridN() <= 600, 'the elevation grid asks for at most 600 points',
       O._gridN() * O._gridN());

    globalThis.fetch = prevFetch;
    O._setEleBackoff([1500, 5000]);
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
