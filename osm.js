/* RunWay - OpenStreetMap and elevation access.
   Keyless public APIs, called from the browser. Loaded areas are cached through
   RWStore.areas, which is shared across accounts because it is geographic data,
   not personal data. */
(function (root) {
  'use strict';
  var C = root.RRCore, S = root.RWStore;

  var OVERPASS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.osm.ch/api/interpreter'
  ];
  var NOMINATIM = 'https://nominatim.openstreetmap.org/search';
  var ELEVATION = 'https://api.open-meteo.com/v1/elevation';

  function neededRadius(km) { return Math.min(6500, Math.max(1100, km * 1000 * 0.38)); }
  function covers(a, lat, lon, r) {
    return !!a && C.haversine(a.lat, a.lon, lat, lon) + r <= a.radius + 50;
  }
  function areaKey(lat, lon, r) {
    return lat.toFixed(3) + '_' + lon.toFixed(3) + '_' + Math.round(r / 250) * 250;
  }
  function frame() {
    return new Promise(function (r) { requestAnimationFrame(function () { setTimeout(r, 0); }); });
  }

  /* ---------------- geocoding ---------------- */
  var lastGeo = 0;
  async function geocode(q, limit) {
    var wait = 1100 - (Date.now() - lastGeo);   /* Nominatim asks for 1 req/sec */
    if (wait > 0) await new Promise(function (r) { setTimeout(r, wait); });
    lastGeo = Date.now();
    var res = await fetch(NOMINATIM + '?format=jsonv2&limit=' + (limit || 5) + '&q=' + encodeURIComponent(q),
      { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('Search failed (HTTP ' + res.status + '). Nominatim rate-limits hard — wait a few seconds.');
    var list = await res.json();
    return list.map(function (it) {
      return { lat: parseFloat(it.lat), lon: parseFloat(it.lon),
        label: it.display_name.split(',').slice(0, 2).join(','), full: it.display_name };
    });
  }

  function locate() {
    return new Promise(function (resolve, reject) {
      if (!navigator.geolocation) return reject(new Error('This browser has no geolocation.'));
      if (location.protocol === 'file:') {
        return reject(new Error('Location needs a secure context. Serve the folder over http://localhost instead of opening the file directly.'));
      }
      navigator.geolocation.getCurrentPosition(
        function (p) { resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, label: 'My location' }); },
        function (e) { reject(new Error('Location denied or unavailable: ' + e.message)); },
        { enableHighAccuracy: true, timeout: 12000 });
    });
  }

  /* ---------------- overpass ---------------- */
  /* Overpass mirrors fail by going silent far more often than by refusing.
     The old loop awaited each one with no timeout, so a mirror that accepted
     the connection and never answered stalled the whole request behind it -
     the user just watched "Loading streets" forever. Observed in the wild:
     three of these four hanging at once while the fourth answered in 532 ms.

     So: start one, and if it has not answered within HEDGE_MS start the next
     one alongside it rather than instead of it. First usable response wins and
     the rest are aborted. A healthy first mirror means exactly one request,
     which matters because Overpass counts usage per application across all
     users, not per user. The winner is remembered and tried first next time,
     so a browser that has met a dead mirror does not keep meeting it. */
  var HEDGE_MS = 7000;   /* how long to wait before bringing in the next mirror */
  var HARD_MS = 40000;   /* give up on any single mirror after this */
  var LAST_OK = 'runway.overpass.lastOk';

  function mirrorOrder() {
    var last = null;
    try { last = root.localStorage && root.localStorage.getItem(LAST_OK); } catch (e) { /* private mode */ }
    if (!last || OVERPASS.indexOf(last) < 0) return OVERPASS.slice();
    return [last].concat(OVERPASS.filter(function (m) { return m !== last; }));
  }

  function fetchOverpass(lat, lon, r, onStatus) {
    var body = 'data=' + encodeURIComponent(C.overpassQuery(lat, lon, r));
    var order = mirrorOrder();
    return new Promise(function (resolve, reject) {
      var ctls = [], timers = [], errs = [], started = 0, done = 0, settled = false;

      function cleanup() {
        timers.forEach(clearTimeout);
        ctls.forEach(function (c) { try { c.abort(); } catch (e) { /* already gone */ } });
      }
      function win(url, json) {
        if (settled) return;
        settled = true; cleanup();
        try { root.localStorage && root.localStorage.setItem(LAST_OK, url); } catch (e) { /* private mode */ }
        resolve(json);
      }
      function lose(url, msg) {
        errs.push(host(url) + ' (' + msg + ')');
        try {
          if (root.localStorage && root.localStorage.getItem(LAST_OK) === url) root.localStorage.removeItem(LAST_OK);
        } catch (e) { /* private mode */ }
        done++;
        if (settled) return;
        if (done >= order.length) {
          settled = true; cleanup();
          var allEmpty = errs.length === order.length && errs.every(function (e) { return /empty/.test(e); });
          reject(new Error(allEmpty
            ? 'Every Overpass mirror returned nothing for this area. It may genuinely have no walkable streets, or the servers may be overloaded — try again shortly.'
            : 'No Overpass mirror answered: ' + errs.join(', ')));
        } else if (started < order.length) {
          launch();   /* a failure frees the slot, so bring the next one in now */
        }
      }
      function host(u) { return String(u).split('/')[2] || u; }

      function launch() {
        var i = started++;
        if (i >= order.length) return;
        var url = order[i];
        var ctl = new AbortController();
        ctls.push(ctl);
        if (onStatus) {
          onStatus(i === 0 ? 'Loading streets from OpenStreetMap…'
                           : 'That mirror is slow, trying ' + host(url) + '…');
        }
        var hard = setTimeout(function () { try { ctl.abort(); } catch (e) { /* noop */ } }, HARD_MS);
        timers.push(hard);
        fetch(url, { method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body, signal: ctl.signal })
          .then(function (res) {
            if (res.status === 429 || res.status === 504) throw new Error('busy ' + res.status);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.text();
          })
          .then(function (txt) {
            /* A mirror under load may answer 200 with an HTML error page, or
               with valid JSON holding no elements and a "remark" explaining
               that the query timed out server-side. Both used to be accepted:
               the HTML threw a parse error, but an empty elements array came
               back as a real result and surfaced to the user as "No walkable
               streets found there" - in the middle of Lisbon. Neither is an
               answer, so both count as this mirror failing and we move on. */
            var j;
            try { j = JSON.parse(txt); }
            catch (e) { throw new Error('not JSON (' + txt.trim().slice(0, 24) + '…)'); }
            if (!j || !Array.isArray(j.elements)) throw new Error('no elements array');
            if (!j.elements.length) {
              throw new Error(j.remark ? 'empty: ' + String(j.remark).slice(0, 60) : 'empty result');
            }
            clearTimeout(hard);
            win(url, j);
          })
          .catch(function (e) {
            clearTimeout(hard);
            lose(url, e && e.name === 'AbortError' ? 'no answer' : (e && e.message) || 'failed');
          });

        /* Hedge: if this one is still silent shortly, add the next alongside. */
        if (i + 1 < order.length) {
          timers.push(setTimeout(function () {
            if (!settled && started === i + 1) launch();
          }, HEDGE_MS));
        }
      }
      launch();
    });
  }

  /* ---------------- elevation ---------------- */
  /* Open-Meteo bills by locations requested, not by HTTP calls, and enforces a
     per-minute ceiling. Asking for a few thousand points in one go returns
     429 "Minutely API request limit exceeded" for every batch, and the old
     code recorded those as elevation 0 and carried on - so routes came back
     claiming no ascent at all in genuinely hilly places. The batch stays at
     100 because the request is a GET and the coordinates ride in the URL:
     576 of them makes a ~10 KB URL that simply fails to send.

     So: fewer in flight, and a 429 is waited out rather than discarded. */
  var ELE_BATCH = 100;
  var ELE_CONCURRENCY = 2;
  var ELE_BACKOFF = [1500, 5000];   /* retry delays after a 429 */

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function fetchElevationList(pts, onProg) {
    var eles = new Float64Array(pts.length), queue = [];
    for (var k = 0; k < pts.length; k += ELE_BATCH) queue.push(k);
    var total = queue.length, done = 0, failed = 0, rateLimited = 0;

    async function one(at) {
      var slice = pts.slice(at, at + ELE_BATCH);
      var la = slice.map(function (p) { return p[0].toFixed(5); }).join(',');
      var lo = slice.map(function (p) { return p[1].toFixed(5); }).join(',');
      var url = ELEVATION + '?latitude=' + la + '&longitude=' + lo;
      for (var attempt = 0; ; attempt++) {
        try {
          var res = await fetch(url);
          if (res.status === 429) {
            rateLimited++;
            if (attempt < ELE_BACKOFF.length) { await sleep(ELE_BACKOFF[attempt]); continue; }
            throw new Error('rate limited');
          }
          if (!res.ok) throw new Error('HTTP ' + res.status);
          var arr = (await res.json()).elevation || [];
          for (var m = 0; m < slice.length; m++) {
            var v = arr[m];
            eles[at + m] = (typeof v === 'number' && isFinite(v)) ? v : 0;
          }
          return true;
        } catch (e) {
          if (attempt < ELE_BACKOFF.length && /rate limited/.test(e.message)) continue;
          return false;
        }
      }
    }

    async function worker() {
      while (queue.length) {
        var at = queue.shift();
        var okd = await one(at);
        if (!okd) failed++;
        done++;
        if (onProg) onProg(done, total);
      }
    }
    var workers = [];
    for (var w = 0; w < ELE_CONCURRENCY; w++) workers.push(worker());
    await Promise.all(workers);
    return { eles: eles, failed: failed, total: total, rateLimited: rateLimited };
  }

  /* The grid only weights the router's hill preference; the ascent figure the
     user reads comes from preciseProfile resampling the chosen route at 25 m.
     46x46 was 2,116 points per area, which on its own exceeded the minute
     budget and left the grid empty. 24x24 is 576 - coarser per metre, but
     actual data instead of zeros, and it leaves budget for the profile. */
  var GRID_N = 24;

  async function fetchElevationGrid(latMin, lonMin, latMax, lonMax, onProg) {
    var n = GRID_N, pts = [];
    for (var i = 0; i < n; i++) for (var j = 0; j < n; j++) {
      pts.push([latMin + (latMax - latMin) * i / (n - 1), lonMin + (lonMax - lonMin) * j / (n - 1)]);
    }
    var r = await fetchElevationList(pts, onProg);
    return { latMin: latMin, lonMin: lonMin, latMax: latMax, lonMax: lonMax,
      n: n, eles: r.eles, failed: r.failed, total: r.total };
  }

  function makeSampler(grid) {
    if (!grid || grid.failed >= grid.total) return function () { return 0; };
    var n = grid.n, e = grid.eles;
    return function (lat, lon) {
      var fy = (lat - grid.latMin) / (grid.latMax - grid.latMin) * (n - 1);
      var fx = (lon - grid.lonMin) / (grid.lonMax - grid.lonMin) * (n - 1);
      var y = Math.max(0, Math.min(n - 2, Math.floor(fy))), x = Math.max(0, Math.min(n - 2, Math.floor(fx)));
      var ty = Math.max(0, Math.min(1, fy - y)), tx = Math.max(0, Math.min(1, fx - x));
      return e[y * n + x] * (1 - tx) * (1 - ty) + e[y * n + x + 1] * tx * (1 - ty) +
             e[(y + 1) * n + x] * (1 - tx) * ty + e[(y + 1) * n + x + 1] * tx * ty;
    };
  }

  /* resample the chosen route and read the DEM along it properly */
  async function preciseProfile(coords) {
    var rs = C.resamplePath(coords, 25, 1200);
    if (rs.pts.length < 3) return null;
    var got = await fetchElevationList(rs.pts, null);
    if (got.failed >= got.total) return null;
    var sm = C.smoothProfile(Array.prototype.slice.call(got.eles), rs.step, 100);
    var a = C.profileAscent(sm, 0.75);
    return { eles: sm, cum: rs.cum, total: rs.total, step: rs.step,
      ascentM: a.ascentM, descentM: a.descentM, minM: a.minM, maxM: a.maxM };
  }

  /* ---------------- areas ---------------- */
  function assemble(rec) {
    var gi = C.buildGreenIndex(rec.green);
    var graph = C.buildGraph({ nodes: rec.nodes, ways: rec.ways }, gi);
    C.applyElevation(graph, makeSampler(rec.grid));
    return {
      key: rec.key, lat: rec.lat, lon: rec.lon, radius: rec.radius,
      graph: graph, grid: rec.grid,
      amenIndex: C.buildPointIndex(rec.amenities || []),
      amenities: rec.amenities || [],
      ways: rec.ways.length, greenAreas: rec.green.length,
      edges: graph.nEdges, label: rec.label
    };
  }

  async function loadArea(lat, lon, r, label, onStatus) {
    var metas = [];
    try { metas = await S.areas.allMeta(); } catch (e) { metas = []; }
    for (var i = 0; i < metas.length; i++) {
      if (covers(metas[i], lat, lon, r)) {
        if (onStatus) onStatus('Loading cached area…');
        try {
          var rec = await S.areas.get(metas[i].key);
          if (rec && rec.ways && rec.ways.length) {
            await frame();
            var a = assemble(rec);
            if (a.graph.de.length) { a.fromCache = true; return a; }
          }
        } catch (err) { try { await S.areas.del(metas[i].key); } catch (e2) { /* ignore */ } }
      }
    }
    var raw = await fetchOverpass(lat, lon, r, onStatus);
    var parsed = C.parseOverpass(raw);
    if (!parsed.ways.length) throw new Error('No walkable streets found there — try a different start point.');
    if (onStatus) onStatus('Building the network (' + parsed.ways.length.toLocaleString() + ' ways, ' +
      parsed.green.length.toLocaleString() + ' green areas)…');
    await frame();
    var dLat = r / 110574 * 1.12, dLon = r / (111320 * Math.cos(lat * Math.PI / 180)) * 1.12;
    var grid = await fetchElevationGrid(lat - dLat, lon - dLon, lat + dLat, lon + dLon,
      function (d, t) { if (onStatus) onStatus('Fetching elevation (' + d + '/' + t + ')…'); });
    var rec = {
      key: areaKey(lat, lon, r), lat: lat, lon: lon, radius: r,
      nodes: parsed.nodes, ways: parsed.ways, green: parsed.green,
      amenities: parsed.amenities, grid: grid, ts: Date.now(),
      label: label || (lat.toFixed(3) + ', ' + lon.toFixed(3))
    };
    var area = assemble(rec);
    if (grid.failed) area.eleWarning = grid.failed + ' of ' + grid.total + ' elevation batches failed';
    S.areas.put(rec).then(function () {
      return S.areas.putMeta({ key: rec.key, lat: lat, lon: lon, radius: r, ts: rec.ts,
        ways: parsed.ways.length, label: rec.label });
    }).catch(function () { /* cache is a bonus, never a blocker */ });
    return area;
  }

  /* ---------------- clock check ---------------- */
  /* The device clock is what every date in the app is built on, and a training
     plan is only as right as "how many weeks until the race". A clock that is
     days out produces a confidently wrong plan with nothing on screen to show
     it. This asks a public time service what the real instant is so the app can
     say so. It is a check, never a dependency: the plan is still computed from
     the device clock, and if this fails for any reason the app carries on
     exactly as before. worldtimeapi.org is deliberately not used; it has spent
     most of the past year down. */
  var TIME_API = 'https://time.foo/api/v1/now';
  var clockPromise = null;

  function clockSkewMs(timeoutMs) {
    if (clockPromise) return clockPromise;
    clockPromise = new Promise(function (resolve) {
      var done = false;
      var finish = function (v) { if (!done) { done = true; resolve(v); } };
      var t = setTimeout(function () { finish(null); }, timeoutMs || 5000);
      var sentAt = Date.now();
      fetch(TIME_API, { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          clearTimeout(t);
          var server = j && (j.unix_ms || (j.unix && j.unix * 1000) || (j.utc && Date.parse(j.utc)));
          if (!server || !isFinite(server)) return finish(null);
          /* Charge half the round trip to the response being in flight. */
          var roundTrip = Date.now() - sentAt;
          finish(Math.round(server + roundTrip / 2 - Date.now()));
        })
        .catch(function () { clearTimeout(t); finish(null); });
    });
    return clockPromise;
  }

  root.RWOsm = {
    neededRadius: neededRadius, covers: covers, areaKey: areaKey,
    geocode: geocode, locate: locate, loadArea: loadArea, assemble: assemble,
    fetchElevationList: fetchElevationList, fetchElevationGrid: fetchElevationGrid,
    makeSampler: makeSampler, preciseProfile: preciseProfile, frame: frame,
    clockSkewMs: clockSkewMs,
    _resetClockCheck: function () { clockPromise = null; },
    _fetchOverpass: fetchOverpass, _mirrorOrder: mirrorOrder, _mirrors: OVERPASS,
    _setTimings: function (hedge, hard) { HEDGE_MS = hedge; HARD_MS = hard; },
    _setEleBackoff: function (a) { ELE_BACKOFF = a; }, _gridN: function () { return GRID_N; }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
