import { localizeHtml } from '@/i18n';
import { scriptJson } from './scriptJson';

/**
 * The page that tracks a barbell plate through a video, run in a WebView: Expo Go has no native module that hands
 * JavaScript the pixels of a video frame, but a web page can draw the frame into a canvas and read it back.
 *
 * The athlete drags a circle over the plate on the first frame and it snaps to the plate's rim as an ellipse: a
 * plate filmed a little off square-on looks narrower than it is tall, and one off to the side of the picture leans.
 * Its height in the picture (the ellipse's chord straight down through its centre) is the 45 cm of up-and-down bar
 * travel, so that is the scale. The ellipse is also the template: every later frame is searched near the predicted position
 * for the patch that best matches it (normalised cross-correlation inside the ellipse, so the background behind the
 * plate doesn't count), refined to a fraction of a pixel. The template stays the first frame's plate, turned as far as
 * the plate has turned on the sleeve, so the tracked point can't wander over the set. Each frame is stamped with its
 * own media time where the browser reports it (requestVideoFrameCallback), so a variable frame rate video keeps its
 * real timing. The page posts the plate centre for every frame; the app does the rest.
 *
 * Messages to the app (`ReactNativeWebView.postMessage`, JSON):
 * - `{ type: 'ready', duration, width, height }` once the first frame is on screen;
 * - `{ type: 'progress', done }` while tracking, 0–1;
 * - `{ type: 'done', samples: [t, x, y, c][], diameter, axes: { rx, ry, tilt }, lost }` with video-pixel positions and
 *   match quality (below 0.5 for a frame the tracker didn't trust, including one whose best match was at the edge of
 *   the search window), and the plate's height in the picture as `diameter` (the ellipse's vertical chord), fixed when tracking starts;
 * - `{ type: 'error', message }`.
 * The app starts tracking with `window.startTrack(fps)`, fps being the file's frame rate if it is known by then.
 */
export type TrackerOptions = {
  /** Video URL relative to the page, or absolute. */
  video: string;
  /** Frame rate of the file, from the player; 0 when unknown. */
  fps: number;
  accent: string;
  bg: string;
  text: string;
  muted: string;
  /** When true, automatically detects the moving barbell plate and starts tracking as soon as the video loads. */
  autoTrack?: boolean;
  /** When true, automatically detects the moving barbell plate, seeks to the pre-rep setup frame, and pauses for confirmation. */
  autoDetect?: boolean;
};

export function barTrackerHtml(o: TrackerOptions): string {
  const config = scriptJson(o);
  return localizeHtml(`<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>
  html, body { margin: 0; height: 100%; background: ${o.bg}; color: ${o.text}; font: 13px -apple-system, system-ui, sans-serif; overflow: hidden; -webkit-user-select: none; user-select: none; }
  #wrap { display: flex; flex-direction: column; height: 100%; }
  #stage { position: relative; flex: 1; min-height: 0; touch-action: none; }
  #view { position: absolute; inset: 0; width: 100%; height: 100%; }
  video { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
  .row { display: flex; align-items: center; gap: 10px; padding: 8px 4px 0; }
  .row label { color: ${o.muted}; min-width: 64px; flex: none; }
  input[type=range] { flex: 1; accent-color: ${o.accent}; height: 28px; }
  #busy { position: absolute; left: 12px; right: 12px; bottom: 12px; height: 6px; border-radius: 3px; background: rgba(255,255,255,0.15); display: none; }
  #bar { height: 100%; width: 0; border-radius: 3px; background: ${o.accent}; }
  #msg { position: absolute; left: 0; right: 0; top: 10px; text-align: center; color: ${o.muted}; pointer-events: none; }
</style></head>
<body><div id="wrap">
  <div id="stage"><canvas id="view"></canvas><div id="msg">正在载入视频…</div><div id="busy"><div id="bar"></div></div></div>
  <div class="row" id="seekRow"><label>起始画面</label><input id="seek" type="range" min="0" max="1" step="0.001" value="0"></div>
  <div class="row" id="sizeRow"><label>圈的大小</label><input id="size" type="range" min="0.03" max="0.5" step="0.001" value="0.15"></div>
</div>
<video id="video" playsinline muted preload="auto"></video>
<script>
(function () {
  var CFG = ${config};
  var RP = 28;            // plate radius in processing pixels
  var SEARCH = 13;        // search ± this many processing pixels around the prediction
  var MASK = 0.92;        // share of the radius used for matching: leave out the background around the rim
  var HUB = 0.3;          // share of the radius that doesn't turn with the plate: the hub and the sleeve
  var TURN = Math.PI / 90; // a plate turning on the sleeve is looked for in steps of 2°
  var LOST_FRAMES = 8;    // this many unsure frames in a row and the plate is lost
  var SURE = 0.5;
  var FRAME_WAIT = 250;   // ms to wait for the browser to say which frame a seek showed

  var video = document.getElementById('video');
  var view = document.getElementById('view');
  var vctx = view.getContext('2d');
  var stage = document.getElementById('stage');
  var seek = document.getElementById('seek');
  var size = document.getElementById('size');
  var msg = document.getElementById('msg');
  var work = document.createElement('canvas');
  var wctx = work.getContext('2d', { willReadFrequently: true });

  var W = 0, H = 0, duration = 0, startTime = 0, busy = false;
  var circle = { x: 0, y: 0, rx: 0, ry: 0, tilt: 0 };   // ellipse in video pixels: centre, semi-axes, and the turn (rad) of the ry axis from vertical
  var fit = { s: 1, ox: 0, oy: 0 };   // video → view canvas

  function post(m) {
    var s = JSON.stringify(m);
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(s);
    else if (window.onTrackerMessage) window.onTrackerMessage(m);
  }

  // Resolves with the media time of the frame now showing as the browser reports it; null where it can't say, and
  // 'same' where it does report frames but no new one came, i.e. the seek showed the frame that was already up.
  var hasFrameTimes = typeof video.requestVideoFrameCallback === 'function', frameTimesSeen = 0, frameTimesMissed = 0;
  function seekTo(t) {
    return new Promise(function (resolve) {
      var seeked = false, frameAt = null, done = false;
      function finish() {
        if (done) return; done = true;
        video.removeEventListener('seeked', onSeeked);
        if (frameAt != null) frameTimesSeen++; else frameTimesMissed++;
        // A browser that never reports frames for seeks: stop waiting for it.
        if (frameTimesSeen === 0 && frameTimesMissed >= 3) hasFrameTimes = false;
        resolve(frameAt != null ? frameAt : hasFrameTimes && frameTimesSeen > 0 ? 'same' : null);
      }
      function onSeeked() { seeked = true; if (!hasFrameTimes || frameAt != null) finish(); else setTimeout(finish, FRAME_WAIT); }
      video.addEventListener('seeked', onSeeked);
      if (hasFrameTimes) video.requestVideoFrameCallback(function (now, meta) { frameAt = meta.mediaTime; if (seeked) finish(); });
      setTimeout(finish, 4000);
      video.currentTime = Math.max(0, Math.min(duration, t));
    });
  }

  // ---- set-up view: the frame, the circle, dragging and pinching ----
  function layout() {
    var dpr = window.devicePixelRatio || 1;
    var cw = stage.clientWidth, ch = stage.clientHeight;
    view.width = Math.round(cw * dpr); view.height = Math.round(ch * dpr);
    if (!W) return;
    var s = Math.min(cw / W, ch / H);
    fit = { s: s * dpr, ox: (cw - W * s) / 2 * dpr, oy: (ch - H * s) / 2 * dpr };
    draw();
  }

  function draw() {
    if (!W) return;
    vctx.fillStyle = '#000'; vctx.fillRect(0, 0, view.width, view.height);
    vctx.drawImage(video, 0, 0, W, H, fit.ox, fit.oy, W * fit.s, H * fit.s);
    if (busy) return;
    var cx = fit.ox + circle.x * fit.s, cy = fit.oy + circle.y * fit.s, crx = circle.rx * fit.s, cr = verticalDiameter(circle) / 2 * fit.s;
    var dpr = window.devicePixelRatio || 1;
    vctx.lineWidth = 3 * dpr; vctx.strokeStyle = CFG.accent;
    vctx.beginPath(); vctx.ellipse(cx, cy, crx, circle.ry * fit.s, circle.tilt || 0, 0, Math.PI * 2); vctx.stroke();
    vctx.lineWidth = 1.5 * dpr;
    vctx.beginPath(); vctx.moveTo(cx - 10 * dpr, cy); vctx.lineTo(cx + 10 * dpr, cy); vctx.moveTo(cx, cy - 10 * dpr); vctx.lineTo(cx, cy + 10 * dpr); vctx.stroke();
    // The top and bottom of the plate set the scale: mark them.
    vctx.beginPath(); vctx.moveTo(cx - 18 * dpr, cy - cr); vctx.lineTo(cx + 18 * dpr, cy - cr); vctx.moveTo(cx - 18 * dpr, cy + cr); vctx.lineTo(cx + 18 * dpr, cy + cr); vctx.stroke();
  }

  var pointers = {}, gesture = null;
  function toVideo(e) {
    var dpr = window.devicePixelRatio || 1, rect = view.getBoundingClientRect();
    return { x: ((e.clientX - rect.left) * dpr - fit.ox) / fit.s, y: ((e.clientY - rect.top) * dpr - fit.oy) / fit.s };
  }
  function startGesture() {
    var ids = Object.keys(pointers);
    if (ids.length === 1) {
      var p = pointers[ids[0]];
      gesture = { kind: 'move', from: p, cx: circle.x, cy: circle.y };
    } else if (ids.length >= 2) {
      var a = pointers[ids[0]], b = pointers[ids[1]];
      gesture = { kind: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y) || 1, r: circle.ry };
    }
  }
  stage.addEventListener('pointerdown', function (e) {
    if (busy || !W) return;
    stage.setPointerCapture(e.pointerId);
    pointers[e.pointerId] = toVideo(e); startGesture();
  });
  stage.addEventListener('pointermove', function (e) {
    if (!(e.pointerId in pointers) || !gesture) return;
    pointers[e.pointerId] = toVideo(e);
    var ids = Object.keys(pointers);
    if (gesture.kind === 'move' && ids.length === 1) {
      var p = pointers[ids[0]];
      circle.x = gesture.cx + p.x - gesture.from.x; circle.y = gesture.cy + p.y - gesture.from.y;
    } else if (gesture.kind === 'pinch' && ids.length >= 2) {
      var a = pointers[ids[0]], b = pointers[ids[1]];
      setRadius(gesture.r * Math.hypot(a.x - b.x, a.y - b.y) / gesture.d);
    }
    draw();
  });
  function lift(e) {
    // Only a drag or pinch that started on the set-up view snaps: a tap while tracking must not move the scale.
    if (busy || !(e.pointerId in pointers)) { pointers = {}; gesture = null; return; }
    delete pointers[e.pointerId];
    startGesture();
    if (Object.keys(pointers).length === 0 && W) snap();
  }
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);

  function setRadius(r) {
    var m = Math.min(W, H);
    circle.rx = circle.ry = Math.max(m * 0.03, Math.min(m * 0.5, r));
    circle.tilt = 0;
    size.value = String(circle.ry / m);
  }
  size.addEventListener('input', function () { circle.rx = circle.ry = Number(size.value) * Math.min(W, H); circle.tilt = 0; draw(); });
  size.addEventListener('change', function () { snap(); });
  seek.addEventListener('input', function () {
    startTime = Number(seek.value) * duration;
    seekTo(startTime).then(draw);
  });

  // ---- snapping the circle to the plate's rim ----
  // The scale is the plate's diameter, so a circle 3 % too big reads every speed 3 % too slow. The patch round the
  // athlete's circle is read in colour, 100 processing pixels to its radius, and the rim found by rimFit (below).
  // When no ring stands out clearly the circle stays where the athlete put it, to be moved or resized by hand.
  function snap() {
    var R0 = 100, k = R0 / Math.max(circle.rx, circle.ry), half = Math.ceil(R0 * 1.6);
    var patch = grabColour(circle.x, circle.y, half, k);
    var r0 = R0 * circle.ry / Math.max(circle.rx, circle.ry);
    var asp0 = circle.rx / circle.ry;
    var e = rimFit(patch, 2 * half + 1, half, r0, 0.4, asp0) || rimFit(patch, 2 * half + 1, half, r0, 0.55, asp0);
    if (e) {
      circle = { x: circle.x + e.x / k, y: circle.y + e.y / k, rx: e.rx / k, ry: e.ry / k, tilt: e.tilt };
      size.value = String(circle.ry / Math.min(W, H));
    }
    draw();
    return !!e;
  }

  // The plate's rim in a colour patch (ch: red, green, blue planes, side x side, centre at (half, half)) round a circle
  // of radius rU: { x, y, rx, ry, tilt } relative to the patch centre, or null.
  // A plate has several rings that step clearly in colour all the way round: the edge, the lighter lip many plates
  // have just inside it, a groove, sometimes a printed band further in. The rim is the outermost of them. Colour, not
  // Hoare's quickselect on the first len items of typed array v (reordered in place): O(N) average, exact k-th element.
  function selectK(v, k, len) {
    var n = len != null ? len : v.length;
    var target = Math.min(n - 1, Math.max(0, k));
    var lo = 0, hi = n - 1;
    while (lo < hi) {
      var pivot = v[(lo + hi) >> 1], i = lo, j = hi;
      while (i <= j) {
        while (v[i] < pivot) i++;
        while (v[j] > pivot) j--;
        if (i <= j) { var t = v[i]; v[i] = v[j]; v[j] = t; i++; j--; }
      }
      if (target <= j) hi = j; else if (target >= i) lo = i; else break;
    }
    return v[target];
  }

  function quantile(v, q, len) {
    var n = len != null ? len : v.length;
    return selectK(v, Math.min(n - 1, Math.floor(n * q)), n);
  }

  // brightness alone: a grey plate in front of a wall just as bright but of another colour still has an edge.
  // ringQ is the quantile of rays a ring must reach (0.4 = 60 % of rays for clean plates; 0.55 = 45 % fallback for
  // dark commercial plates with grip cutouts or partial occlusion).
  function rimFit(ch, side, half, rU, ringQ, aspect0) {
    var Q = ringQ != null ? ringQ : 0.4;
    var asp = aspect0 > 0 ? aspect0 : 1;
    var cr = ch[0], cg = ch[1], cb = ch[2], col = [0, 0, 0];
    var RAYS = 120, DS = 0.25, BAND = 2, LO = 0.6, HI = 1.45, COARSE = 0.25;   // samples DS px apart (COARSE while choosing); BAND px each side of a step
    var cosA = new Float64Array(RAYS), sinA = new Float64Array(RAYS), rhoA = new Float64Array(RAYS);
    for (var a = 0; a < RAYS; a++) {
      cosA[a] = Math.cos(2 * Math.PI * a / RAYS);
      sinA[a] = Math.sin(2 * Math.PI * a / RAYS);
      rhoA[a] = 1 / Math.sqrt((cosA[a] * cosA[a]) / (asp * asp) + sinA[a] * sinA[a]);
    }
    // The colour at (x, y) relative to the patch centre, into col; false off the patch.
    function px(x, y) {
      x += half; y += half;
      var xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
      if (xi < 0 || yi < 0 || xi + 1 >= side || yi + 1 >= side) return false;
      var i = yi * side + xi, w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      col[0] = cr[i] * w00 + cr[i + 1] * w10 + cr[i + side] * w01 + cr[i + side + 1] * w11;
      col[1] = cg[i] * w00 + cg[i + 1] * w10 + cg[i + side] * w01 + cg[i + side + 1] * w11;
      col[2] = cb[i] * w00 + cb[i + 1] * w10 + cb[i + side] * w01 + cb[i + side + 1] * w11;
      return true;
    }
    // Step strength along the ray from (x, y) in direction (dx, dy) at radii r(j) = rho * (u0 + j * du), j < n, with
    // band w samples each side; 0 where the bands run off the patch.
    function steps(x, y, dx, dy, rho, u0, du, n, w) {
      var sr = new Float32Array(n + 1), sg = new Float32Array(n + 1), sb = new Float32Array(n + 1), len = n;
      for (var j = 0; j < n; j++) {
        var r = rho * (u0 + j * du);
        if (!px(x + r * dx, y + r * dy)) { len = j; break; }
        sr[j + 1] = sr[j] + col[0]; sg[j + 1] = sg[j] + col[1]; sb[j + 1] = sb[j] + col[2];
      }
      var s = new Float32Array(n);
      for (j = w; j < len - w; j++) {
        var er = (sr[j + w + 1] - sr[j + 1]) - (sr[j] - sr[j - w]);
        var eg = (sg[j + w + 1] - sg[j + 1]) - (sg[j] - sg[j - w]);
        var eb = (sb[j + w + 1] - sb[j + 1]) - (sb[j] - sb[j - w]);
        s[j] = Math.sqrt(er * er + eg * eg + eb * eb) / w;
      }
      return s;
    }
    function subSample(s, j) {
      if (j < 1 || j >= s.length - 1) return j;
      var l = s[j - 1], m = s[j], r = s[j + 1], den = l - 2 * m + r;
      return j + (den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / den)) : 0);
    }

    // 1. Where the plate is: the ellipse whose edge steps most clearly nearly all the way round (the step 60 % of 60
    //    rays reach, across 4 px), centre within 16 % of rU of the athlete's, vertical radius 0.72 to 1.33 rU.
    var NA = 60, plate = { s: -1, x: 0, y: 0 }, v60 = new Float32Array(NA), RLO = 0.72 * rU, NR = Math.round(0.61 * rU / 2) + 1, prof = [];
    var line = new Float32Array(3 * (NR + 5));
    for (var cx = -0.16 * rU * asp; cx <= 0.16 * rU * asp + 1e-9; cx += 0.04 * rU * asp) {
      for (var cy = -0.16 * rU; cy <= 0.16 * rU + 1e-9; cy += 0.04 * rU) {
        for (a = 0; a < NA; a++) {
          var dx = cosA[2 * a], dy = sinA[2 * a], rho0 = rhoA[2 * a], row = new Float32Array(NR), len = 0;
          for (var j = 0; j < NR + 2; j++, len++) {
            var radJ = (RLO + 2 * (j - 1)) * rho0;
            if (!px(cx + radJ * dx, cy + radJ * dy)) break;
            line[3 * j] = col[0]; line[3 * j + 1] = col[1]; line[3 * j + 2] = col[2];
          }
          for (j = 0; j + 2 < len; j++) {
            var R = line[3 * j + 6] - line[3 * j], G = line[3 * j + 7] - line[3 * j + 1], B = line[3 * j + 8] - line[3 * j + 2];
            row[j] = Math.sqrt(R * R + G * G + B * B);
          }
          prof[a] = row;
        }
        for (j = 1; j < NR - 1; j++) {
          for (a = 0; a < NA; a++) v60[a] = prof[a][j];
          var sc = quantile(v60, Q);
          if (sc > plate.s) plate = { s: sc, x: cx, y: cy };
        }
      }
    }
    if (!(plate.s > 0)) return null;
    // A first outline: from the centre of that ellipse, rays lined up by the initial ellipse { x: plate.x, y: plate.y, rx: asp * rU, ry: rU, tilt: 0 }
    // from 0.6 to 1.45, so every ray's sample j is the exact same concentric ring on an angled plate too!
    var initE = { x: plate.x, y: plate.y, rx: asp * rU, ry: rU, tilt: 0 };
    var initMean = Math.sqrt(initE.rx * initE.ry);
    var polar = rays(initE, LO, HI, COARSE);
    var NP = polar[0].s.length;
    function firstOutline(lo, hi) {
      var j0 = Math.round((lo - LO) * initMean / COARSE), NJ = Math.min(NP - j0, Math.round((hi - lo) * initMean / COARSE) + 1), D = Math.round(1 / COARSE), w = [], all = new Float32Array(RAYS * Math.ceil(NJ / 4)), na = 0;
      for (var a = 0; a < RAYS; a++) {
        var mx = 0, row = new Float32Array(NJ);
        for (var j = 0; j < NJ; j++) if (polar[a].s[j0 + j] > mx) mx = polar[a].s[j0 + j];
        for (j = 0; j < NJ; j++) { row[j] = mx > 0 ? polar[a].s[j0 + j] / mx : 0; if (!(j & 3)) all[na++] = row[j]; }
        w.push(row);
      }
      var LAMBDA = 0.05 * COARSE / 0.25 * quantile(all.subarray(0, na), 0.9);
      var prev = new Float32Array(NJ), from = [];
      for (var t = 0; t < 2 * RAYS; t++) {
        var m = w[t % RAYS], cur = new Float32Array(NJ), back = new Int16Array(NJ);
        for (j = 0; j < NJ; j++) {
          var best = -1e9, bj = j;
          for (var d = -D; d <= D; d++) {
            var jj = j + d;
            if (jj < 0 || jj >= NJ) continue;
            var v = prev[jj] - LAMBDA * (d < 0 ? -d : d);
            if (v > best) { best = v; bj = jj; }
          }
          cur[j] = (t ? best : 0) + m[j]; back[j] = bj;
        }
        from.push(back); prev = cur;
      }
      var end = 0;
      for (j = 1; j < NJ; j++) if (prev[j] > prev[end]) end = j;
      var path = new Int16Array(2 * RAYS);
      for (t = 2 * RAYS - 1; t >= 0; t--) { path[t] = end; end = from[t][end]; }
      var pts = [];
      for (t = RAYS >> 1; t < RAYS + (RAYS >> 1); t++) {
        a = t % RAYS;
        var q = polar[a];
        var r = q.rho * (q.u0 + subSample(q.s, j0 + path[t]) * q.du);
        pts.push([plate.x + r * cosA[a], plate.y + r * sinA[a]]);
      }
      var qFit = fitConic(pts, true);
      return qFit && conicEllipse(qFit);
    }

    // 2. Rays lined up by ellipse e from u0 to u1 (shares of the way out to e): sample j is the same ring on every ray.
    function rays(e, u0, u1, ds) {
      var ct = Math.cos(e.tilt), st = Math.sin(e.tilt), out = [], mean = Math.sqrt(e.rx * e.ry);
      var n = Math.round((u1 - u0) * mean / ds) + 1, du = ds / mean;
      for (var a = 0; a < RAYS; a++) {
        var u = cosA[a] * ct + sinA[a] * st, v = -cosA[a] * st + sinA[a] * ct, rho = 1 / Math.sqrt((u * u) / (e.rx * e.rx) + (v * v) / (e.ry * e.ry));
        // Samples a fixed share of the ellipse apart, so 2 px is a few samples more or less where it is wide or narrow.
        out.push({ rho: rho, u0: u0, du: du, s: steps(e.x, e.y, cosA[a], sinA[a], rho, u0, du, n, Math.max(2, Math.round(BAND / ds * mean / rho))) });
      }
      out.ds = ds;
      return out;
    }
    // The noise: the median step anywhere on the rays.
    function noise(rs) {
      var n = rs[0].s.length, v = new Float32Array(RAYS * Math.ceil(n / 6)), m = 0;
      for (var a = 0; a < RAYS; a += 2) for (var j = 0; j < n; j += 3) v[m++] = rs[a].s[j];
      return quantile(v.subarray(0, m), 0.5);
    }
    // How clearly each ring steps (the step 60 % of the rays reach), as rs.ring; returns the index of the outermost
    // clear ring, or of the clearest when none is clear yet (the rays are lined up by an outline still far off).
    function outerRing(rs) {
      var n = rs[0].s.length, ring = new Float32Array(n), v = new Float32Array(RAYS), top = 0, topJ = -1, fl = noise(rs), K = Math.round(1 / rs.ds);
      for (var j = 0; j < n; j++) {
        for (var a = 0; a < RAYS; a++) v[a] = rs[a].s[j];
        ring[j] = quantile(v, Q);
        if (ring[j] > top && j >= K && j < n - K) { top = ring[j]; topJ = j; }
      }
      rs.ring = ring; rs.noise = fl;
      // Outermost first; a ring is a peak over 1 px either side.
      for (j = n - K - 1; j >= K; j--) {
        if (ring[j] < 0.15 * top || ring[j] < 3 * fl) continue;
        var peak = true;
        for (var m = 1; m <= K && peak; m++) peak = ring[j] >= ring[j - m] && ring[j] >= ring[j + m];
        if (peak) return j;
      }
      return topJ;
    }
    // On each ray, the step nearest sample j0 within tol px that is a local peak at least minS strong.
    function edgePoints(e, rs, j0, tol, minS) {
      var pts = [];
      for (var a = 0; a < RAYS; a++) {
        var q = rs[a], s = q.s, W = Math.round(tol / (q.du * q.rho)), bj = -1;
        for (var d = 0; d <= W && bj < 0; d++) {
          for (var sg = -1; sg <= 1 && bj < 0; sg += 2) {
            var j = j0 + sg * d;
            if (j < 2 || j > s.length - 3) continue;
            if (s[j] >= minS && s[j] >= s[j - 1] && s[j] >= s[j + 1] && s[j] >= s[j - 2] && s[j] >= s[j + 2]) bj = j;
          }
        }
        if (bj < 0) continue;
        var r = q.rho * (q.u0 + subSample(s, bj) * q.du);
        pts.push([e.x + r * cosA[a], e.y + r * sinA[a]]);
      }
      return pts;
    }
    var noiseAt = 0, mU = Math.sqrt(asp) * rU;
    function settle(e) {
      var ringS = 0;
      for (var pass = 0; pass < 4; pass++) {
        var m0 = Math.sqrt(e.rx * e.ry), rs, j0;
        if (pass < 2) {
          rs = rays(e, LO * mU / m0, HI * mU / m0, COARSE); j0 = outerRing(rs); noiseAt = rs.noise;
          if (j0 < 0) return pass ? e : null;
          ringS = rs.ring[j0];
        } else {
          rs = rays(e, 0.92, 1.08, DS); rs.noise = noise(rs); j0 = Math.round(0.08 * m0 / DS);
        }
        // A step counts at twice the noise, and while choosing the ring at 30 % of the ring's own step.
        var pts = edgePoints(e, rs, j0, 3, Math.max(2 * rs.noise, pass < 2 ? 0.3 * ringS : 0));
        if (pts.length < RAYS / 3) break;
        var q = fitConic(pts, true), f = q && conicEllipse(q);
        if (!f) break;
        e = f;
      }
      return e;
    }
    // How clearly ellipse e is a ring: the step that 60 % of the rays reach within 1 px of it.
    function clarity(e) {
      var m0 = Math.sqrt(e.rx * e.ry), rs = rays(e, 0.95, 1.05, DS), j0 = Math.round(0.05 * m0 / DS), W = Math.round(1 / DS), v = new Float32Array(RAYS);
      for (var a = 0; a < RAYS; a++) {
        var mx = 0;
        for (var j = j0 - W; j <= j0 + W; j++) if (rs[a].s[j] > mx) mx = rs[a].s[j];
        v[a] = mx;
      }
      return quantile(v, Q);
    }

    // 3. The outermost clear result.
    var found = [];
    [[LO, HI], [0.72, 1.3], [0.95, 1.25]].forEach(function (r) {
      var e0 = firstOutline(r[0], r[1]), e = e0 && settle(e0);
      if (e) found.push({ e: e, s: clarity(e), noise: noiseAt });
    });
    var top = 0;
    found.forEach(function (f) { if (f.s > top) top = f.s; });
    found = found.filter(function (f) { return f.s >= 0.15 * top && f.s >= 3 * f.noise; }).sort(function (p, q) { return q.s - p.s; });
    if (!found.length) return null;
    // Distance from the patch centre along ray a to ellipse e.
    function reach(e, a) {
      var ct = Math.cos(e.tilt), st = Math.sin(e.tilt), ox = -e.x, oy = -e.y;
      var ux = (ox * ct + oy * st) / e.rx, uy = (-ox * st + oy * ct) / e.ry, vx = (cosA[a] * ct + sinA[a] * st) / e.rx, vy = (-cosA[a] * st + sinA[a] * ct) / e.ry;
      var A = vx * vx + vy * vy, B = 2 * (ux * vx + uy * vy), C = ux * ux + uy * uy - 1;
      return (-B + Math.sqrt(Math.max(0, B * B - 4 * A * C))) / (2 * A);
    }
    function encloses(p, q) {
      var n = 0;
      for (var a = 0; a < RAYS; a++) if (reach(p, a) >= reach(q, a) - 0.5) n++;
      return n >= 0.9 * RAYS && p.rx * p.ry > q.rx * q.ry;
    }
    var pick = found[0].e;
    for (var changed = true; changed; ) {
      changed = false;
      found.forEach(function (f) { if (f.e !== pick && encloses(f.e, pick)) { pick = f.e; changed = true; } });
    }
    return pick;
  }

  // Least-squares conic x^2 + b xy + c (y^2 - x^2) + d x + e y + f = 0 through points [x, y] (a + c = 1 keeps it
  // away from the all-zero answer and doesn't favour any direction); robust: refitted five times with each point
  // weighted by how far it lies from the last fit (Tukey's biweight at 3 robust SDs, at least 1 px), so that a few
  // points off the rim don't pull it. Returns { a, b, c, d, e, f } in the points' own coordinates, or null.
  function fitConic(pts, robust) {
    var n = pts.length, mx = 0, my = 0, sc = 0, i;
    for (i = 0; i < n; i++) { mx += pts[i][0]; my += pts[i][1]; }
    mx /= n; my /= n;
    for (i = 0; i < n; i++) sc += Math.hypot(pts[i][0] - mx, pts[i][1] - my);
    sc = sc / n || 1;
    var w = new Float64Array(n), res = new Float64Array(n), q = null;
    for (i = 0; i < n; i++) w[i] = 1;
    for (var it = 0; it < (robust ? 6 : 1); it++) {
      var A = [], B = [0, 0, 0, 0, 0], cI, cJ;
      for (cI = 0; cI < 5; cI++) A.push([0, 0, 0, 0, 0]);
      for (i = 0; i < n; i++) {
        if (!(w[i] > 0)) continue;
        var x = (pts[i][0] - mx) / sc, y = (pts[i][1] - my) / sc, row = [x * y, y * y - x * x, x, y, 1], t = -x * x;
        for (cI = 0; cI < 5; cI++) { B[cI] += w[i] * row[cI] * t; for (cJ = 0; cJ < 5; cJ++) A[cI][cJ] += w[i] * row[cI] * row[cJ]; }
      }
      var sol = solve5(A, B);
      if (!sol) return null;
      // Back to the points' own coordinates: put (x - mx) / sc for x and (y - my) / sc for y, times sc^2.
      var a2 = 1 - sol[1], b2 = sol[0], c2 = sol[1], d2 = sol[2] * sc, e2 = sol[3] * sc, f2 = sol[4] * sc * sc;
      q = {
        a: a2, b: b2, c: c2,
        d: d2 - 2 * a2 * mx - b2 * my, e: e2 - 2 * c2 * my - b2 * mx,
        f: a2 * mx * mx + b2 * mx * my + c2 * my * my - d2 * mx - e2 * my + f2,
      };
      if (!robust) break;
      for (i = 0; i < n; i++) res[i] = conicDistance(q, pts[i][0], pts[i][1]);
      var sorted = Float64Array.from(res).sort();
      var cut = 3 * Math.max(1 / 3, 1.4826 * sorted[n >> 1]);
      for (i = 0; i < n; i++) { var z = res[i] / cut; w[i] = z < 1 ? (1 - z * z) * (1 - z * z) : 0; }
    }
    return q;
  }
  // How far (x, y) is from the conic, to first order (Sampson distance).
  function conicDistance(q, x, y) {
    var val = q.a * x * x + q.b * x * y + q.c * y * y + q.d * x + q.e * y + q.f;
    var gx = 2 * q.a * x + q.b * y + q.d, gy = q.b * x + 2 * q.c * y + q.e;
    return Math.abs(val) / (Math.sqrt(gx * gx + gy * gy) || 1e-12);
  }
  // The conic as { x, y, rx, ry, tilt } (rx along the x axis turned by tilt, ry along the turned y axis,
  // |tilt| <= 45 degrees), or null if it isn't an ellipse.
    function conicEllipse(q) {
      var det = 4 * q.a * q.c - q.b * q.b;
      if (!(det > 0)) return null;
      var x0 = (q.b * q.e - 2 * q.c * q.d) / det, y0 = (q.b * q.d - 2 * q.a * q.e) / det;
      var F0 = q.a * x0 * x0 + q.b * x0 * y0 + q.c * y0 * y0 + q.d * x0 + q.e * y0 + q.f;
      var tilt = 0.5 * Math.atan2(q.b, q.a - q.c);
      while (tilt > Math.PI / 4) tilt -= Math.PI / 2;
      while (tilt <= -Math.PI / 4) tilt += Math.PI / 2;
      function lam(p) { var c = Math.cos(p), s = Math.sin(p); return q.a * c * c + q.b * s * c + q.c * s * s; }
      var lx = lam(tilt), ly = lam(tilt + Math.PI / 2);
      if (!(-F0 / lx > 0 && -F0 / ly > 0)) return null;
      return { x: x0, y: y0, rx: Math.sqrt(-F0 / lx), ry: Math.sqrt(-F0 / ly), tilt: tilt };
    }
  // Solves the 5 x 5 system A s = B by Gaussian elimination with partial pivoting; null if it is singular.
  function solve5(A, B) {
    var n = 5, M = A.map(function (row, i) { return row.concat([B[i]]); });
    for (var c = 0; c < n; c++) {
      var p = c;
      for (var r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null;
      var tmp = M[c]; M[c] = M[p]; M[p] = tmp;
      for (r = c + 1; r < n; r++) { var m = M[r][c] / M[c][c]; for (var j = c; j <= n; j++) M[r][j] -= m * M[c][j]; }
    }
    var s = new Array(n);
    for (r = n - 1; r >= 0; r--) { var v = M[r][n]; for (j = r + 1; j < n; j++) v -= M[r][j] * s[j]; s[r] = v / M[r][r]; }
    return s;
  }

  // The square of side 2·half+1 around (cx, cy) in video pixels, at k processing pixels per video pixel, as red,
  // green and blue planes.
  function grabColour(cx, cy, half, k) {
    var side = 2 * half + 1;
    // A canvas starts at 300 x 150: whatever is drawn past that is lost, and reads back as black.
    if (work.width < side || work.height < side) { work.width = Math.max(work.width, side); work.height = Math.max(work.height, side); }
    var sx = cx - (half + 0.5) / k, sy = cy - (half + 0.5) / k, sw = side / k, sh = side / k;
    wctx.fillStyle = '#000'; wctx.fillRect(0, 0, side, side);
    var x0 = Math.max(0, sx), y0 = Math.max(0, sy), x1 = Math.min(W, sx + sw), y1 = Math.min(H, sy + sh);
    if (x1 > x0 && y1 > y0) wctx.drawImage(video, x0, y0, x1 - x0, y1 - y0, (x0 - sx) * k, (y0 - sy) * k, (x1 - x0) * k, (y1 - y0) * k);
    var d = wctx.getImageData(0, 0, side, side).data, r = new Float32Array(side * side), g = new Float32Array(side * side), b = new Float32Array(side * side);
    for (var i = 0, j = 0; i < r.length; i++, j += 4) { r[i] = d[j]; g[i] = d[j + 1]; b[i] = d[j + 2]; }
    return [r, g, b];
  }

  // The plate's height in the picture: the ellipse's chord straight down through its centre. Bar travel is up and
  // down, so this, not the long axis of a leaning ellipse, is how many pixels 45 cm of travel takes.
  function verticalDiameter(e) {
    var c = Math.cos(e.tilt || 0), s = Math.sin(e.tilt || 0);
    return 2 / Math.sqrt((c * c) / (e.ry * e.ry) + (s * s) / (e.rx * e.rx));
  }

  // ---- automatic full-frame plate detection ----
  // Finds the barbell plate without asking the athlete to place the circle first:
  // 1. Samples several frames across the clip at low resolution (120 px wide) to measure which regions actually move.
  // 2. On the starting frame, runs an oriented colour-gradient circle Hough transform across plausible plate radii
  //    (6–30 % of the short side) to find circular/elliptical discs, plus a hub/sleeve-core contrast bonus so
  //    commercial 3-hole or dark rubber plates stand out from square racks.
  // 3. Scores each candidate by whether it moves vertically in later frames (eliminating stationary plates sitting
  //    on a weight tree in the background), then snaps the winner's rim at full resolution with rimFit.
  function grabFull(sw) {
    var sh = Math.max(16, Math.round(H * sw / W));
    if (work.width < sw || work.height < sh) { work.width = Math.max(work.width, sw); work.height = Math.max(work.height, sh); }
    wctx.fillStyle = '#000'; wctx.fillRect(0, 0, sw, sh);
    wctx.drawImage(video, 0, 0, W, H, 0, 0, sw, sh);
    var d = wctx.getImageData(0, 0, sw, sh).data, n = sw * sh;
    var r = new Float32Array(n), g = new Float32Array(n), b = new Float32Array(n), lum = new Float32Array(n), rg = new Float32Array(n), by = new Float32Array(n);
    for (var i = 0, j = 0; i < n; i++, j += 4) {
      var vr = d[j], vg = d[j + 1], vb = d[j + 2];
      r[i] = vr; g[i] = vg; b[i] = vb;
      lum[i] = 0.299 * vr + 0.587 * vg + 0.114 * vb;
      rg[i] = vr - vg;
      by[i] = vb - 0.5 * (vr + vg);
    }
    return { w: sw, h: sh, r: r, g: g, b: b, lum: lum, rg: rg, by: by };
  }

  function prepareEllipse(fa, w, h, cx, cy, rx, ry) {
    var x0 = Math.max(0, Math.ceil(cx - rx)), x1 = Math.min(w - 1, Math.floor(cx + rx));
    var y0 = Math.max(0, Math.ceil(cy - ry)), y1 = Math.min(h - 1, Math.floor(cy + ry));
    var invX = 1 / (rx * rx), invY = 1 / (ry * ry);
    var maxCnt = Math.max(0, (x1 - x0 + 1) * (y1 - y0 + 1));
    var px = new Int16Array(maxCnt), py = new Int16Array(maxCnt), idx = new Int32Array(maxCnt);
    var al = new Float32Array(maxCnt), arg = new Float32Array(maxCnt), aby = new Float32Array(maxCnt);
    var fal = fa.lum, farg = fa.rg, faby = fa.by;
    var cnt = 0, minX = w, maxX = -1, minY = h, maxY = -1;
    var sa = 0, saa = 0, sra = 0, sraa = 0, sba = 0, sbaa = 0;
    for (var y = y0; y <= y1; y++) {
      var dy = y - cy, dy2 = dy * dy * invY;
      for (var x = x0; x <= x1; x++) {
        var dx = x - cx;
        if (dx * dx * invX + dy2 > 1) continue;
        var i1 = y * w + x;
        px[cnt] = x; py[cnt] = y; idx[cnt] = i1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        var va = fal[i1], vra = farg[i1], vba = faby[i1];
        al[cnt] = va; arg[cnt] = vra; aby[cnt] = vba;
        sa += va; saa += va * va;
        sra += vra; sraa += vra * vra;
        sba += vba; sbaa += vba * vba;
        cnt++;
      }
    }
    if (cnt < 16) return null;
    var va2 = saa - sa * sa / cnt;
    var vra2 = sraa - sra * sra / cnt;
    var vba2 = sbaa - sba * sba / cnt;
    var chromaVar = (vra2 + vba2) / cnt;
    var hasChroma = chromaVar >= 25;
    var wCh = hasChroma ? Math.min(0.45, (chromaVar - 25) / 250) : 0;
    return {
      cnt: cnt, minX: minX, maxX: maxX, minY: minY, maxY: maxY,
      px: px, py: py, idx: idx, al: al, arg: arg, aby: aby,
      sa: sa, va2: va2, sra: sra, vra2: vra2, sba: sba, vba2: vba2,
      hasChroma: hasChroma, wCh: wCh,
    };
  }

  function ellipseNccPrepared(p, fb, w, h, ox, oy) {
    if (!p) return 0;
    var bl = fb.lum, brg = fb.rg, bby = fb.by;
    var al = p.al, idx = p.idx, cnt = p.cnt;
    if (p.minX + ox >= 0 && p.maxX + ox < w && p.minY + oy >= 0 && p.maxY + oy < h) {
      var shift = oy * w + ox;
      if (!p.hasChroma) {
        var sb = 0, sbb = 0, sab = 0;
        for (var i = 0; i < cnt; i++) {
          var vb = bl[idx[i] + shift];
          sb += vb; sbb += vb * vb; sab += al[i] * vb;
        }
        var vb2 = sbb - sb * sb / cnt;
        return p.va2 > 1e-2 && vb2 > 1e-2 ? (sab - p.sa * sb / cnt) / Math.sqrt(p.va2 * vb2) : 0;
      }
      var arg = p.arg, aby = p.aby;
      var sb1 = 0, sbb1 = 0, sab1 = 0;
      var srb = 0, srbb = 0, srab = 0;
      var sbb2 = 0, sbbb = 0, sbab = 0;
      for (var j = 0; j < cnt; j++) {
        var i2 = idx[j] + shift;
        var vb1 = bl[i2];
        sb1 += vb1; sbb1 += vb1 * vb1; sab1 += al[j] * vb1;
        var vrb = brg[i2];
        srb += vrb; srbb += vrb * vrb; srab += arg[j] * vrb;
        var vbb = bby[i2];
        sbb2 += vbb; sbbb += vbb * vbb; sbab += aby[j] * vbb;
      }
      var vb2c = sbb1 - sb1 * sb1 / cnt;
      var cLum = p.va2 > 1e-2 && vb2c > 1e-2 ? (sab1 - p.sa * sb1 / cnt) / Math.sqrt(p.va2 * vb2c) : 0;
      var vrb2 = srbb - srb * srb / cnt;
      var vbb2 = sbbb - sbb2 * sbb2 / cnt;
      var cRg = p.vra2 > 1 && vrb2 > 1 ? (srab - p.sra * srb / cnt) / Math.sqrt(p.vra2 * vrb2) : cLum;
      var cBy = p.vba2 > 1 && vbb2 > 1 ? (sbab - p.sba * sbb2 / cnt) / Math.sqrt(p.vba2 * vbb2) : cLum;
      return (1 - p.wCh) * cLum + p.wCh * 0.5 * (cRg + cBy);
    }
    var px = p.px, py = p.py, arg2 = p.arg, aby2 = p.aby;
    var n2 = 0, sa = 0, sb0 = 0, saa = 0, sbb0 = 0, sab0 = 0;
    var sra = 0, srb0 = 0, sraa = 0, srbb0 = 0, srab0 = 0;
    var sba = 0, sbb20 = 0, sbaa = 0, sbbb0 = 0, sbab0 = 0;
    for (var k = 0; k < cnt; k++) {
      var x2 = px[k] + ox, y2 = py[k] + oy;
      if (x2 < 0 || x2 >= w || y2 < 0 || y2 >= h) continue;
      var j2 = y2 * w + x2;
      var va = al[k], vb0 = bl[j2];
      sa += va; sb0 += vb0; saa += va * va; sbb0 += vb0 * vb0; sab0 += va * vb0;
      var vra = arg2[k], vrb0 = brg[j2];
      sra += vra; srb0 += vrb0; sraa += vra * vra; srbb0 += vrb0 * vrb0; srab0 += vra * vrb0;
      var vba = aby2[k], vbb0 = bby[j2];
      sba += vba; sbb20 += vbb0; sbaa += vba * vba; sbbb0 += vbb0 * vbb0; sbab0 += vba * vbb0;
      n2++;
    }
    if (n2 < 16) return 0;
    var va2b = saa - sa * sa / n2, vb2b = sbb0 - sb0 * sb0 / n2;
    var cLumb = va2b > 1e-2 && vb2b > 1e-2 ? (sab0 - sa * sb0 / n2) / Math.sqrt(va2b * vb2b) : 0;
    var vra2b = sraa - sra * sra / n2, vrb2b = srbb0 - srb0 * srb0 / n2;
    var vba2b = sbaa - sba * sba / n2, vbb2b = sbbb0 - sbb20 * sbb20 / n2;
    var chromaVarb = (vra2b + vba2b) / n2;
    if (chromaVarb < 25) return cLumb;
    var cRgb = vra2b > 1 && vrb2b > 1 ? (srab0 - sra * srb0 / n2) / Math.sqrt(vra2b * vrb2b) : cLumb;
    var cByb = vba2b > 1 && vbb2b > 1 ? (sbab0 - sba * sbb20 / n2) / Math.sqrt(vba2b * vbb2b) : cLumb;
    var wChb = Math.min(0.45, (chromaVarb - 25) / 250);
    return (1 - wChb) * cLumb + wChb * 0.5 * (cRgb + cByb);
  }

  function hubScore(lum, w, h, cx, cy, rx, ry) {
    // A real barbell plate has a distinct central sleeve/hub contrast inside 0.08..0.28 r against the inner face.
    var inner = 0, inN = 0, ring = 0, rN = 0, mid = 0, mN = 0;
    var RX = Math.ceil(rx * 0.5), RY = Math.ceil(ry * 0.5);
    for (var dy = -RY; dy <= RY; dy++) {
      var y = Math.round(cy + dy);
      if (y < 0 || y >= h) continue;
      for (var dx = -RX; dx <= RX; dx++) {
        var x = Math.round(cx + dx);
        if (x < 0 || x >= w) continue;
        var q = Math.hypot(dx / rx, dy / ry), v = lum[y * w + x];
        if (q < 0.14) { inner += v; inN++; }
        else if (q < 0.29) { ring += v; rN++; }
        else if (q < 0.46) { mid += v; mN++; }
      }
    }
    if (!inN || !rN || !mN) return 0;
    var c1 = Math.abs(ring / rN - inner / inN), c2 = Math.abs(ring / rN - mid / mN);
    return Math.min(1, (c1 + c2) / 130);
  }

  function faceStats(f, w, h, cx, cy, rx, ry) {
    // Measures both: (1) interior luminance std-dev (rejects blank flat walls!), and
    // (2) 4-quadrant colour uniformity between hub (q=0.35) and rim (q=0.82) (rejects white-shirt/black-shorts torsos).
    var qr = [0, 0, 0, 0], qg = [0, 0, 0, 0], qb = [0, 0, 0, 0], qn = [0, 0, 0, 0];
    var sumL = 0, sumLL = 0, cntL = 0;
    var x0 = Math.max(0, Math.floor(cx - rx * 0.85)), x1 = Math.min(w - 1, Math.ceil(cx + rx * 0.85));
    var y0 = Math.max(0, Math.floor(cy - ry * 0.85)), y1 = Math.min(h - 1, Math.ceil(cy + ry * 0.85));
    for (var y = y0; y <= y1; y++) {
      var dy = (y - cy) / ry;
      for (var x = x0; x <= x1; x++) {
        var dx = (x - cx) / rx, q2 = dx * dx + dy * dy;
        if (q2 > 0.68) continue;
        var idx = y * w + x, lv = f.lum[idx];
        sumL += lv; sumLL += lv * lv; cntL++;
        if (q2 < 0.12) continue;
        var qi = (dx >= 0 ? 1 : 0) + (dy >= 0 ? 2 : 0);
        qr[qi] += f.r[idx]; qg[qi] += f.g[idx]; qb[qi] += f.b[idx]; qn[qi]++;
      }
    }
    var std = cntL > 4 ? Math.sqrt(Math.max(0, sumLL / cntL - (sumL / cntL) * (sumL / cntL))) : 0;
    var maxD = 0;
    for (var i = 0; i < 4; i++) {
      if (!qn[i]) return { std: std, unif: 0.5 };
      for (var j = i + 1; j < 4; j++) {
        if (!qn[j]) continue;
        var dr = qr[i] / qn[i] - qr[j] / qn[j];
        var dg = qg[i] / qn[i] - qg[j] / qn[j];
        var db = qb[i] / qn[i] - qb[j] / qn[j];
        var d = Math.hypot(dr, dg, db);
        if (d > maxD) maxD = d;
      }
    }
    var unif = Math.max(0.42, Math.min(1.0, 1.0 - Math.max(0, maxD - 55) / 140));
    return { std: std, unif: unif };
  }

  function rimCompleteness(gx, gy, mag, w, h, cx, cy, rx, ry, edgeThr) {
    // Fraction of 24 evenly-spaced angles on the ellipse rim with a strong gradient aligned with the ellipse normal
    // AND consistent radial polarity (all bright-to-dark or all dark-to-bright), rejecting random clutter circles!
    var posHits = 0, negHits = 0, N = 24;
    for (var i = 0; i < N; i++) {
      var a = (2 * Math.PI * i) / N, ca = Math.cos(a), sa = Math.sin(a);
      var px = Math.round(cx + rx * ca), py = Math.round(cy + ry * sa);
      if (px < 1 || px >= w - 1 || py < 1 || py >= h - 1) continue;
      var nx = ca / rx, ny = sa / ry, nL = Math.hypot(nx, ny) || 1;
      nx /= nL; ny /= nL;
      var bestPos = 0, bestNeg = 0;
      for (var oy = -1; oy <= 1; oy++) {
        for (var ox = -1; ox <= 1; ox++) {
          var idx = (py + oy) * w + (px + ox);
          if (mag[idx] < edgeThr) continue;
          var dot = gx[idx] * nx + gy[idx] * ny;
          if (dot > bestPos) bestPos = dot;
          if (-dot > bestNeg) bestNeg = -dot;
        }
      }
      if (bestPos >= 0.72) posHits++;
      if (bestNeg >= 0.72) negHits++;
    }
    return Math.max(posHits, negHits) / N;
  }

  async function detectPlate() {
    var SW = 144, s = SW / W;
    var userPickedStart = startTime > 0.1;
    var baseStart = userPickedStart ? startTime : 0;
    var totalSpan = Math.max(0.1, duration - baseStart);
    var NS = totalSpan > 0.3 ? Math.min(24, Math.max(10, Math.round(totalSpan * 1.5))) : 1;
    var frames = [], times = [];
    for (var k = 0; k < NS; k++) {
      var t = baseStart + (NS > 1 ? (k / (NS - 1)) * Math.max(0.05, totalSpan - 0.05) : 0);
      t = Math.min(Math.max(0, duration - 0.03), t);
      await seekTo(t);
      frames.push(grabFull(SW));
      times.push(t);
    }
    var w = frames[0].w, h = frames[0].h, n = w * h;

    // 1. Temporal median background & moving-pixel mask across the FULL clip.
    // Static storage plates, rack uprights, signs and overlays have moving[p] === 0 and can never vote as candidates.
    var bgLum = new Float32Array(n), bgRg = new Float32Array(n), bgBy = new Float32Array(n);
    var moving = new Uint8Array(n);
    var vals = new Float32Array(NS);
    var midIdx = NS >> 1;
    for (var pi = 0; pi < n; pi++) {
      for (k = 0; k < NS; k++) vals[k] = frames[k].lum[pi];
      bgLum[pi] = selectK(vals, midIdx, NS);
      for (k = 0; k < NS; k++) vals[k] = frames[k].rg[pi];
      bgRg[pi] = selectK(vals, midIdx, NS);
      for (k = 0; k < NS; k++) vals[k] = frames[k].by[pi];
      bgBy[pi] = selectK(vals, midIdx, NS);
      var maxD = 0;
      for (k = 0; k < NS; k++) {
        var fk = frames[k];
        var d = Math.abs(fk.lum[pi] - bgLum[pi]) + 0.5 * Math.abs(fk.rg[pi] - bgRg[pi]) + 0.5 * Math.abs(fk.by[pi] - bgBy[pi]);
        if (d > maxD) maxD = d;
      }
      if (maxD > 20) moving[pi] = 1;
    }
    // Dilate moving mask by 2 px so the outer rim of a moving plate is always included.
    var movingDil = new Uint8Array(n);
    var movingCount = 0;
    for (var my = 0; my < h; my++) {
      for (var mx = 0; mx < w; mx++) {
        var mp = my * w + mx;
        if (!moving[mp]) continue;
        for (var oy0 = -2; oy0 <= 2; oy0++) {
          var yy = my + oy0;
          if (yy < 0 || yy >= h) continue;
          for (var ox0 = -2; ox0 <= 2; ox0++) {
            var xx = mx + ox0;
            if (xx < 0 || xx >= w) continue;
            if (!movingDil[yy * w + xx]) { movingDil[yy * w + xx] = 1; movingCount++; }
          }
        }
      }
    }
    var useMotionMask = NS > 1 && movingCount >= 80;

    // 2. Temporal activity to pick up to 4 candidate setup frames (earliest-first so we start before Rep 1, not Rep 3!).
    var frameDiff = new Float32Array(NS);
    for (k = 1; k < NS; k++) {
      var a0 = frames[k - 1], a1 = frames[k], sumD = 0;
      for (pi = 0; pi < n; pi++) {
        var dl = Math.abs(a1.lum[pi] - a0.lum[pi]) + 0.5 * Math.abs(a1.rg[pi] - a0.rg[pi]) + 0.5 * Math.abs(a1.by[pi] - a0.by[pi]);
        if (dl > 18) sumD += dl;
      }
      frameDiff[k] = sumD / n;
    }
    var maxDiff = 0;
    for (k = 1; k < NS; k++) if (frameDiff[k] > maxDiff) maxDiff = frameDiff[k];

    var refIndices = [0];
    if (!userPickedStart && NS >= 6 && maxDiff > 1.2) {
      // Find the first active burst and the biggest burst; include frames right before AND right after walkout
      // (a brief 0.5 s stance pause between walkout and Rep 1 can still have large frameDiff from the walkout ending!).
      var actThr = maxDiff * 0.30;
      var firstAct = -1;
      for (k = 1; k < NS - 1; k++) if (frameDiff[k] >= actThr) { firstAct = k; break; }
      if (firstAct > 1 && refIndices.indexOf(firstAct - 1) < 0) refIndices.push(firstAct - 1);
      if (firstAct >= 1 && firstAct + 1 < NS - 2 && refIndices.indexOf(firstAct + 1) < 0) refIndices.push(firstAct + 1);
      for (k = 1; k < NS - 2; k++) {
        if (frameDiff[k] <= maxDiff * 0.45 && (frameDiff[k + 1] >= actThr || (k + 2 < NS && frameDiff[k + 2] >= actThr))) {
          if (refIndices.indexOf(k) < 0) refIndices.push(k);
          if (refIndices.length >= 5) break;
        }
      }
      var peakK = 1;
      for (k = 2; k < NS; k++) if (frameDiff[k] > frameDiff[peakK]) peakK = k;
      for (var bk = 1; bk <= 3 && refIndices.length < 7; bk++) {
        var idxB = peakK - bk;
        if (idxB >= 0 && refIndices.indexOf(idxB) < 0) refIndices.push(idxB);
      }
      refIndices.sort(function (ia, ib) { return ia - ib; });
    }

    var minDim = Math.min(w, h);
    var rMin = Math.max(10, Math.round(minDim * 0.09)), rMax = Math.round(minDim * 0.26);
    var radii = [];
    for (var rr = rMin; rr <= rMax; rr = Math.max(rr + 1, Math.round(rr * 1.10))) radii.push(rr);
    var aspects = [1.0, 0.85, 0.72];

    var gxBuf = new Float32Array(n), gyBuf = new Float32Array(n), magBuf = new Float32Array(n), movMagsBuf = new Float32Array(n);
    var accBuf = new Float32Array(n), integBuf = new Float32Array((w + 1) * (h + 1));

    function candsFromFrame(refK) {
      var f0 = frames[refK];
      gxBuf.fill(0); gyBuf.fill(0); magBuf.fill(0);
      var gx = gxBuf, gy = gyBuf, mag = magBuf;
      var chs = [f0.r, f0.g, f0.b];
      var movMagsLen = 0;
      for (var y = 1; y < h - 1; y++) {
        for (var x = 1; x < w - 1; x++) {
          var idx = y * w + x;
          if (useMotionMask && !movingDil[idx]) continue;
          var bestM = 0, bgx = 0, bgy = 0;
          for (var ci = 0; ci < 3; ci++) {
            var c = chs[ci];
            var dx = (c[idx - w + 1] + 2 * c[idx + 1] + c[idx + w + 1]) - (c[idx - w - 1] + 2 * c[idx - 1] + c[idx + w - 1]);
            var dy = (c[idx + w - 1] + 2 * c[idx + w] + c[idx + w + 1]) - (c[idx - w - 1] + 2 * c[idx - w] + c[idx - w + 1]);
            var m = Math.hypot(dx, dy);
            if (m > bestM) { bestM = m; bgx = dx; bgy = dy; }
          }
          mag[idx] = bestM;
          if (bestM > 0) { gx[idx] = bgx / bestM; gy[idx] = bgy / bestM; movMagsBuf[movMagsLen++] = bestM; }
        }
      }
      if (movMagsLen < 40) return [];
      // Cap edge threshold at 38 so bright shirts or sunlit windows never drown out dark grey/black rubber plate rims!
      var thresh = Math.min(38, Math.max(18, selectK(movMagsBuf, Math.floor(movMagsLen * 0.62), movMagsLen)));
      var edges = [];
      for (y = 1; y < h - 1; y++) for (x = 1; x < w - 1; x++) {
        idx = y * w + x;
        if (mag[idx] >= thresh) edges.push(x, y, gx[idx], gy[idx]);
      }
      if (edges.length < 40) return [];

      var perScale = [];
      var acc = accBuf;
      var integ = integBuf;
      for (var ri = 0; ri < radii.length; ri++) {
        var ry = radii[ri];
        for (var ai = 0; ai < aspects.length; ai++) {
          var asp = aspects[ai], rx = Math.max(8, Math.round(ry * asp));
          acc.fill(0);
          for (var ei = 0; ei < edges.length; ei += 4) {
            var ex = edges[ei], ey = edges[ei + 1], ux = edges[ei + 2], uy = edges[ei + 3];
            var L = Math.hypot(ux * rx, uy * ry) || 1;
            var stepX = (rx * rx * ux) / L, stepY = (ry * ry * uy) / L;
            for (var sg = -1; sg <= 1; sg += 2) {
              var cx = Math.round(ex + sg * stepX), cy = Math.round(ey + sg * stepY);
              if (cx >= 2 && cx < w - 2 && cy >= 2 && cy < h - 2) acc[cy * w + cx] += 1;
            }
          }
          var bw = Math.max(1, Math.round(ry * 0.08));
          var W1 = w + 1;
          integ.fill(0);
          for (y = 0; y < h; y++) {
            var rowSum = 0;
            for (x = 0; x < w; x++) {
              rowSum += acc[y * w + x];
              integ[(y + 1) * W1 + (x + 1)] = integ[y * W1 + (x + 1)] + rowSum;
            }
          }
          var perim = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
          var padX = Math.max(3, Math.floor(rx * 0.45)), padY = Math.max(3, Math.floor(ry * 0.45));
          var scaleHits = [];
          for (y = padY; y < h - padY; y++) {
            var y0b = Math.max(0, y - bw), y1b = Math.min(h, y + bw + 1);
            for (x = padX; x < w - padX; x++) {
              var x0b = Math.max(0, x - bw), x1b = Math.min(w, x + bw + 1);
              var sum = integ[y1b * W1 + x1b] - integ[y0b * W1 + x1b] - integ[y1b * W1 + x0b] + integ[y0b * W1 + x0b];
              var sc = sum / perim;
              if (sc > 0.24) scaleHits.push({ x: x, y: y, rx: rx, ry: ry, aspect: asp, hough: sc, refK: refK });
            }
          }
          scaleHits.sort(function (a, b) { return b.hough - a.hough; });
          var kept = 0;
          for (var hi2 = 0; hi2 < scaleHits.length && kept < 4; hi2++) {
            var sh = scaleHits[hi2], near = false;
            for (var hj = 0; hj < perScale.length; hj++) {
              var p0 = perScale[hj];
              if (p0.refK === refK && Math.abs(p0.ry - sh.ry) <= 3 && Math.abs(p0.aspect - sh.aspect) < 0.10 && Math.hypot(sh.x - p0.x, sh.y - p0.y) < 0.55 * sh.ry) { near = true; break; }
            }
            if (!near) {
              sh.rim = rimCompleteness(gx, gy, mag, w, h, sh.x, sh.y, sh.rx, sh.ry, thresh * 0.80);
              if (sh.rim >= 0.42) { perScale.push(sh); kept++; }
            }
          }
        }
      }
      // Stratify candidates across 3 radius bands (small / medium / large plates) so small clutter never evicts a large plate!
      var bands = [
        perScale.filter(function (c) { return c.ry < minDim * 0.14; }),
        perScale.filter(function (c) { return c.ry >= minDim * 0.14 && c.ry < minDim * 0.22; }),
        perScale.filter(function (c) { return c.ry >= minDim * 0.22; }),
      ];
      var out = [];
      for (var bi = 0; bi < bands.length; bi++) {
        var bList = bands[bi];
        bList.sort(function (a, b) { return (b.hough * (0.3 + b.rim)) - (a.hough * (0.3 + a.rim)); });
        var bKept = 0;
        for (var ci2 = 0; ci2 < bList.length && bKept < 6; ci2++) {
          var cand = bList[ci2], dup = false;
          for (var j2 = 0; j2 < out.length; j2++) {
            if (Math.hypot(cand.x - out[j2].x, cand.y - out[j2].y) < 0.45 * Math.max(cand.ry, out[j2].ry) && Math.abs(cand.ry - out[j2].ry) < 0.22 * Math.max(cand.ry, out[j2].ry) && Math.abs(cand.aspect - out[j2].aspect) < 0.10) {
              dup = true; break;
            }
          }
          if (!dup) { out.push(cand); bKept++; }
        }
      }
      return out;
    }

    var allCands = [];
    for (var rfi = 0; rfi < refIndices.length; rfi++) {
      var sub = candsFromFrame(refIndices[rfi]);
      for (var si = 0; si < sub.length; si++) allCands.push(sub[si]);
    }
    if (!allCands.length) {
      await seekTo(startTime);
      return { found: false };
    }

    // 3. Score every candidate by multi-frame vertical reciprocating motion + rim completeness + face stats + hub contrast.
    var anyMoved = false;
    for (var k2 = 0; k2 < allCands.length; k2++) {
      var c0 = allCands[k2], fRef = frames[c0.refK];
      c0.hub = hubScore(fRef.lum, w, h, c0.x, c0.y, c0.rx, c0.ry);
      var fs = faceStats(fRef, w, h, c0.x, c0.y, c0.rx, c0.ry);
      c0.unif = fs.unif;
      c0.faceStd = fs.std;
      // Verify the interior of the candidate is genuinely part of the moving foreground (rejects static storage plates grazed by the bar!).
      var inTot = 0, inMov = 0;
      for (var iy = Math.max(0, Math.round(c0.y - c0.ry * 0.8)); iy <= Math.min(h - 1, Math.round(c0.y + c0.ry * 0.8)); iy += 2) {
        for (var ix = Math.max(0, Math.round(c0.x - c0.rx * 0.8)); ix <= Math.min(w - 1, Math.round(c0.x + c0.rx * 0.8)); ix += 2) {
          var qx = (ix - c0.x) / c0.rx, qy = (iy - c0.y) / c0.ry;
          if (qx * qx + qy * qy <= 0.64) { inTot++; if (moving[iy * w + ix]) inMov++; }
        }
      }
      c0.movFrac = inTot ? inMov / inTot : 0;

      // Rank all later frames by how much the plate vacated (c0.x, c0.y); test the top 4 so motion-blurred mid-pull frames don't hide a crisp catch/bottom!
      var prep85 = prepareEllipse(fRef, w, h, c0.x, c0.y, c0.rx * 0.85, c0.ry * 0.85);
      var changedKs = [];
      var minStatic = 1;
      for (k = c0.refK + 1; k < NS; k++) {
        var st = ellipseNccPrepared(prep85, frames[k], w, h, 0, 0);
        if (st < minStatic) minStatic = st;
        if (st < 0.82) changedKs.push({ k: k, st: st });
      }
      changedKs.sort(function (a, b) { return a.st - b.st; });
      c0.changed = Math.max(0, 1 - minStatic);
      c0.vertMatch = 0;
      c0.vertDy = 0;
      c0.returned = 0;
      c0.inColumn = false;
      if (changedKs.length && c0.changed > 0.18 && c0.faceStd >= 12 && (!useMotionMask || c0.movFrac >= 0.45)) {
        var prep82 = prepareEllipse(fRef, w, h, c0.x, c0.y, c0.rx * 0.82, c0.ry * 0.82);
        var maxDy = Math.round(h * 0.58), maxDx = Math.max(6, Math.round(w * 0.14));
        var minDy = Math.max(7, Math.round(c0.ry * 0.70));
        var bestM = 0, bestDy = 0, bestAtK = changedKs[0].k, bestDx = 0;
        var nTest = Math.min(4, changedKs.length);
        for (var cki = 0; cki < nTest; cki++) {
          var tk = changedKs[cki].k;
          var fTk = frames[tk];
          var stAtK = changedKs[cki].st;
          // Coarse stride-4 sweep -> refine top 6 peaks at stride-2 for exact match at ~4x fewer evaluations.
          var topPeaks = [];
          for (var dy = -maxDy; dy <= maxDy; dy += 4) {
            if (Math.abs(dy) < minDy) continue;
            if (c0.y + dy < c0.ry * 0.30 || c0.y + dy > h - c0.ry * 0.30) continue;
            var dxLim = Math.min(maxDx, Math.floor(Math.abs(dy) * 0.45));
            for (var dx = -dxLim; dx <= dxLim; dx += 4) {
              if (c0.x + dx < c0.rx * 0.30 || c0.x + dx > w - c0.rx * 0.30) continue;
              var vm0 = ellipseNccPrepared(prep82, fTk, w, h, dx, dy);
              if (vm0 > bestM && vm0 > stAtK + 0.14) { bestM = vm0; bestDy = dy; bestDx = dx; bestAtK = tk; }
              if (topPeaks.length < 6 || vm0 > topPeaks[topPeaks.length - 1].s) {
                topPeaks.push({ dx: dx, dy: dy, s: vm0 });
                topPeaks.sort(function (a, b) { return b.s - a.s; });
                if (topPeaks.length > 6) topPeaks.length = 6;
              }
            }
          }
          for (var pi2 = 0; pi2 < topPeaks.length; pi2++) {
            var pk = topPeaks[pi2];
            for (var rdy = pk.dy - 2; rdy <= pk.dy + 2; rdy += 2) {
              if (rdy < -maxDy || rdy > maxDy || Math.abs(rdy) < minDy) continue;
              if (c0.y + rdy < c0.ry * 0.30 || c0.y + rdy > h - c0.ry * 0.30) continue;
              for (var rdx = pk.dx - 2; rdx <= pk.dx + 2; rdx += 2) {
                if (rdx === pk.dx && rdy === pk.dy) continue;
                if (rdx < -maxDx || rdx > maxDx || Math.abs(rdx) > Math.abs(rdy) * 0.45) continue;
                if (c0.x + rdx < c0.rx * 0.30 || c0.x + rdx > w - c0.rx * 0.30) continue;
                var vm = ellipseNccPrepared(prep82, fTk, w, h, rdx, rdy);
                if (vm > bestM && vm > stAtK + 0.14) { bestM = vm; bestDy = rdy; bestDx = rdx; bestAtK = tk; }
              }
            }
          }
        }
        c0.vertMatch = bestM;
        c0.vertDy = Math.abs(bestDy);
        c0.inColumn = Math.abs(bestDx) <= Math.max(3, c0.rx * 0.30);
        for (k = bestAtK + 1; k < NS; k++) {
          var ret = ellipseNccPrepared(prep82, frames[k], w, h, 0, 0);
          if (ret > c0.returned) c0.returned = ret;
        }
        var holdAfter = c0.refK + 1 < NS ? ellipseNccPrepared(prep82, frames[c0.refK + 1], w, h, 0, 0) : 0;
        var holdBefore = c0.refK > 0 ? ellipseNccPrepared(prep82, frames[c0.refK - 1], w, h, 0, 0) : 0;
        c0.preRepHold = Math.max(holdAfter, holdBefore);
        if (bestM >= 0.48 && c0.vertDy >= Math.max(8, c0.ry * 0.72)) anyMoved = true;
      }
    }

    for (k2 = 0; k2 < allCands.length; k2++) {
      c0 = allCands[k2];
      // Strong prior for real barbell plate proportions (12–23% of frame width) + uniform plate face + polarity-consistent rim + central hub!
      var sizeBonus = Math.min(1.45, Math.max(0.50, c0.ry / (minDim * 0.14)));
      var rimBonus = 0.4 + 1.4 * (c0.rim || 0.5);
      var unifBonus = c0.unif != null ? c0.unif : 0.75;
      var texBonus = c0.faceStd >= 14 ? 1.0 : 0.35;
      var base = c0.hough * sizeBonus * rimBonus * unifBonus * texBonus * (0.75 + 1.15 * c0.hub);
      var movedWell = c0.vertMatch >= 0.48 && c0.vertDy >= Math.max(8, c0.ry * 0.72);
      if (anyMoved) {
        var romBonus = Math.min(1.6, c0.vertDy / Math.max(10, c0.ry));
        var holdBonus = (c0.preRepHold || 0) >= 0.72 ? 1.22 : 1.0;
        var retBonus = (c0.returned >= 0.65 ? 1.50 : c0.returned >= 0.45 ? 1.05 : 0.80) * (c0.inColumn ? 1.35 : 0.75) * holdBonus;
        // Prefer earlier valid pre-rep setup frames so we start before Rep 1 instead of Rep 3!
        var earlyBonus = 1.0 + 0.25 * (1 - c0.refK / Math.max(1, NS - 1));
        c0.score = movedWell
          ? base * (3.0 + 2.5 * c0.vertMatch + 0.8 * romBonus) * retBonus * earlyBonus
          : base * 0.05;
      } else {
        c0.score = base * (1 + 0.4 * c0.changed);
      }
    }
    allCands.sort(function (a, b) { return b.score - a.score; });

    // 4. Snap the top moving candidates at full resolution and pick the best verified rim (allowing inner-ring expansion up to 24% of frame width!).
    var picked = null, pickedRefK = 0, bestPickScore = -1;
    var maxPlateR = Math.min(W, H) * 0.24;
    for (k2 = 0; k2 < Math.min(5, allCands.length); k2++) {
      var cand2 = allCands[k2];
      if (anyMoved && cand2.vertMatch < 0.45) break;
      await seekTo(times[cand2.refK]);
      var vx = cand2.x / s, vy = cand2.y / s, vrx = cand2.rx / s, vry = cand2.ry / s;
      circle = { x: vx, y: vy, rx: vrx, ry: vry, tilt: 0 };
      var snapped = snap();
      var ratioOk = circle.rx / circle.ry >= 0.58 && circle.rx / circle.ry <= 1.12;
      var snapValid = snapped && ratioOk && circle.ry >= vry * 0.90 && circle.ry <= Math.min(maxPlateR, vry * 1.48) && Math.hypot(circle.x - vx, circle.y - vy) <= vry * 0.28;
      if (!snapValid) {
        circle = { x: vx, y: vy, rx: vrx, ry: vry, tilt: 0 };
      }
      var finalScore = cand2.score * (snapValid ? 1.55 : 0.70);
      if ((snapValid || cand2.vertMatch >= 0.48 || (!anyMoved && cand2.hough > 0.55)) && finalScore > bestPickScore) {
        bestPickScore = finalScore;
        pickedRefK = cand2.refK;
        picked = { x: circle.x, y: circle.y, r: verticalDiameter(circle) / 2, rx: circle.rx, ry: circle.ry, tilt: circle.tilt };
      }
    }
    if (picked) {
      circle = { x: picked.x, y: picked.y, rx: picked.rx, ry: picked.ry, tilt: picked.tilt };
      size.value = String(circle.ry / Math.min(W, H));
      if (!userPickedStart && pickedRefK > 0) {
        startTime = times[pickedRefK];
        seek.value = duration > 0 ? String(Math.min(1, startTime / duration)) : '0';
      }
      await seekTo(startTime);
      draw();
      return { found: true, circle: picked, startTime: startTime };
    }
    await seekTo(startTime);
    draw();
    return { found: false };
  }

  // ---- tracking ----
  var step = 1, plate;
  var grabScratch = { n: 0, g: null, rg: null, by: null };

  function grabRect(cx, cy, halfX, halfY, k, reuse) {
    var sideX = 2 * halfX + 1, sideY = 2 * halfY + 1;
    if (work.width < sideX || work.height < sideY) { work.width = Math.max(work.width, sideX); work.height = Math.max(work.height, sideY); }
    var sx = cx - (halfX + 0.5) / k, sy = cy - (halfY + 0.5) / k, sw = sideX / k, sh = sideY / k;
    wctx.fillStyle = '#000'; wctx.fillRect(0, 0, sideX, sideY);
    var x0 = Math.max(0, sx), y0 = Math.max(0, sy), x1 = Math.min(W, sx + sw), y1 = Math.min(H, sy + sh);
    if (x1 > x0 && y1 > y0) wctx.drawImage(video, x0, y0, x1 - x0, y1 - y0, (x0 - sx) * k, (y0 - sy) * k, (x1 - x0) * k, (y1 - y0) * k);
    var d = wctx.getImageData(0, 0, sideX, sideY).data, n = sideX * sideY;
    var g, rg, by;
    if (reuse) {
      if (grabScratch.n < n) {
        grabScratch.n = n;
        grabScratch.g = new Float32Array(n);
        grabScratch.rg = new Float32Array(n);
        grabScratch.by = new Float32Array(n);
      }
      g = grabScratch.g; rg = grabScratch.rg; by = grabScratch.by;
    } else {
      g = new Float32Array(n); rg = new Float32Array(n); by = new Float32Array(n);
    }
    for (var i = 0, j = 0; i < n; i++, j += 4) {
      var r = d[j], gr = d[j + 1], b = d[j + 2];
      g[i] = 0.299 * r + 0.587 * gr + 0.114 * b;
      rg[i] = r - gr;
      by[i] = b - 0.5 * (r + gr);
    }
    g.rg = rg; g.by = by;
    return g;
  }

  function grab(cx, cy, half, reuse) {
    // The square of side 2·half+1 processing pixels around (cx, cy) in video pixels, as grey levels.
    return grabRect(cx, cy, half, half, step, reuse);
  }

  // The plate as the first frame shows it, and where each pixel of the matching mask lies on the plate's face, so
  // the template can be redrawn turned: a plate turns a little on the sleeve during a rep (the bar rolls in the
  // hands), and a template that doesn't turn with it slides its best match towards the logo, a few pixels over a
  // rep and more the further the bar travels. Turning a fixed first-frame template, rather than letting the template
  // drift with the picture, keeps the tracked point the same point of the plate all set long.
  function setUpPlate(cx, cy, ax, ay, tilt) {
    // ax, ay: the ellipse's semi-axes in processing pixels before turning by tilt; the longer one is RP.
    var pad = Math.ceil(RP * 0.1) + 2, refHalf = RP + pad, ref = grab(cx, cy, refHalf, false);
    var c = Math.cos(tilt), s = Math.sin(tilt), mx = [], my = [], pu = [], pv = [], turns = [], cIdx = [];
    for (var y = -RP; y <= RP; y++) for (var x = -RP; x <= RP; x++) {
      var u = (x * c + y * s) / ax, v = (-x * s + y * c) / ay;
      if (u * u + v * v > MASK * MASK) continue;
      var idx = mx.length;
      mx.push(x); my.push(y); pu.push(u); pv.push(v);
      // The hub and the sleeve sticking out of it look the same however the plate turns: leave them as they are.
      turns.push(u * u + v * v >= HUB * HUB);
      if ((x & 1) === 0 && (y & 1) === 0) cIdx.push(idx);
    }
    var cnt = mx.length;
    plate = {
      ref: ref, refRg: ref.rg, refBy: ref.by, refHalf: refHalf,
      mx: mx, my: my, pu: pu, pv: pv, turns: turns, ax: ax, ay: ay, c: c, s: s, cnt: cnt,
      cIdx: new Int32Array(cIdx), cCnt: cIdx.length,
      offs: new Int32Array(cnt), cOffs: new Int32Array(cIdx.length), offsHalf: -1,
      visited: new Uint8Array((2 * SEARCH + 1) * (2 * SEARCH + 1)),
      tmCache: Object.create(null),
    };
  }

  function templateAt(turn) {
    // The first-frame plate turned by turn (radians) about its centre, sampled at the mask's pixels; zero mean.
    var P = plate;
    var cacheKey = Math.round(turn / TURN);
    var cached = P.tmCache[cacheKey];
    if (cached) return cached;
    var side = 2 * P.refHalf + 1, cnt = P.cnt, vals = new Float32Array(cnt), sum = 0;
    var sumRg = 0, sumBy = 0;
    var cr = Math.cos(turn), sr = Math.sin(turn);
    for (var i = 0; i < cnt; i++) {
      var qx = P.mx[i], qy = P.my[i];
      if (P.turns[i]) {
        // Turn on the plate's face (a circle there), then back into the picture through the ellipse.
        var u = P.pu[i] * cr - P.pv[i] * sr, v = P.pu[i] * sr + P.pv[i] * cr;
        qx = u * P.ax * P.c - v * P.ay * P.s; qy = u * P.ax * P.s + v * P.ay * P.c;
      }
      var fx = qx + P.refHalf, fy = qy + P.refHalf, xi = Math.floor(fx), yi = Math.floor(fy), ax = fx - xi, ay = fy - yi, j = yi * side + xi;
      var w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
      vals[i] = P.ref[j] * w00 + P.ref[j + 1] * w10 + P.ref[j + side] * w01 + P.ref[j + side + 1] * w11;
      var rgv = P.refRg[j] * w00 + P.refRg[j + 1] * w10 + P.refRg[j + side] * w01 + P.refRg[j + side + 1] * w11;
      var byv = P.refBy[j] * w00 + P.refBy[j + 1] * w10 + P.refBy[j + side] * w01 + P.refBy[j + side + 1] * w11;
      sum += vals[i]; sumRg += rgv; sumBy += byv;
    }
    var mean = sum / cnt, meanRg = sumRg / cnt, meanBy = sumBy / cnt, ss = 0;
    for (i = 0; i < cnt; i++) { vals[i] -= mean; ss += vals[i] * vals[i]; }
    var sat = Math.hypot(meanRg, meanBy);
    // Precompute subsampled coarse template (~1/4 pixels) for fast pyramid coarse pass in match().
    var cCnt = P.cCnt, cIdx = P.cIdx, cVals = new Float32Array(cCnt), cSum = 0;
    for (i = 0; i < cCnt; i++) { var v0 = vals[cIdx[i]]; cVals[i] = v0; cSum += v0; }
    var cMean = cCnt ? cSum / cCnt : 0, cSs = 0;
    for (i = 0; i < cCnt; i++) { cVals[i] -= cMean; cSs += cVals[i] * cVals[i]; }
    var tm = { vals: vals, norm: Math.sqrt(ss), cVals: cVals, cNorm: Math.sqrt(cSs), turn: turn, meanRg: meanRg, meanBy: meanBy, sat: sat };
    P.tmCache[cacheKey] = tm;
    return tm;
  }

  function ncc(g, half, offs, tm, ox, oy) {
    // Normalised cross-correlation of template tm with the window g, plus a colour-consistency guard when the plate is
    // coloured (green/yellow/red/blue bumper plates), so a bright white ceiling lamp can never match a green plate!
    var side = 2 * half + 1, base = oy * side + ox, vals = tm.vals, cnt = offs.length, a = 0, b = 0, c = 0;
    for (var i = 0; i < cnt; i++) { var v = g[offs[i] + base]; a += vals[i] * v; b += v; c += v * v; }
    var varI = c - b * b / cnt;
    var score = varI > 1e-6 ? a / (tm.norm * Math.sqrt(varI)) : 0;
    if (score > 0.25 && tm.sat > 26 && g.rg && g.by) {
      var srg = 0, sby = 0, n2 = 0, grg = g.rg, gby = g.by;
      for (i = 0; i < cnt; i += 4) { srg += grg[offs[i] + base]; sby += gby[offs[i] + base]; n2++; }
      var mrg = srg / n2, mby = sby / n2, curSat = Math.hypot(mrg, mby);
      // Shadow-invariant hue check: same hue in bright light or shadow has cosHue ≈ 1.0 (zero penalty!);
      // grey/white/opposite-hue distractors (ceiling lamps, shirts, walls) have low curSat or cosHue < 0.65 and are crushed!
      if (curSat < tm.sat * 0.22) score *= 0.35;
      else {
        var cosHue = (mrg * tm.meanRg + mby * tm.meanBy) / (curSat * tm.sat);
        if (cosHue < 0.70) score *= Math.max(0.20, (cosHue + 0.3) / 1.0);
      }
    }
    return score;
  }

  function nccCoarse(g, half, cOffs, tm, ox, oy) {
    var side = 2 * half + 1, base = oy * side + ox, vals = tm.cVals, cnt = cOffs.length, a = 0, b = 0, c = 0;
    for (var i = 0; i < cnt; i++) { var v = g[cOffs[i] + base]; a += vals[i] * v; b += v; c += v * v; }
    var varI = c - b * b / cnt;
    return varI > 1e-6 && tm.cNorm > 1e-6 ? a / (tm.cNorm * Math.sqrt(varI)) : 0;
  }

  var COARSE_GRID = [];
  for (var cg = -SEARCH; cg <= SEARCH; cg += 2) COARSE_GRID.push(cg);
  if (COARSE_GRID[COARSE_GRID.length - 1] !== SEARCH) COARSE_GRID.push(SEARCH);
  var NARROW_SEARCH = 5;
  var NARROW_GRID = [];
  for (var ng = -NARROW_SEARCH; ng <= NARROW_SEARCH; ng += 2) NARROW_GRID.push(ng);
  if (NARROW_GRID[NARROW_GRID.length - 1] !== NARROW_SEARCH) NARROW_GRID.push(NARROW_SEARCH);

  function subpixel2D(g, half, offs, tm, bx, by, best) {
    // Exact 3x3 least-squares 2D quadratic surface fit: f(x,y) = c0 + cx*x + cy*y + cxx*x^2 + cxy*x*y + cyy*y^2.
    // Captures diagonal curvature (tilted/elliptical plates) and reduces sub-pixel jitter vs 1D separable fit.
    var zmm = ncc(g, half, offs, tm, bx - 1, by - 1);
    var z0m = ncc(g, half, offs, tm, bx, by - 1);
    var zpm = ncc(g, half, offs, tm, bx + 1, by - 1);
    var zm0 = ncc(g, half, offs, tm, bx - 1, by);
    var z00 = best;
    var zp0 = ncc(g, half, offs, tm, bx + 1, by);
    var zmp = ncc(g, half, offs, tm, bx - 1, by + 1);
    var z0p = ncc(g, half, offs, tm, bx, by + 1);
    var zpp = ncc(g, half, offs, tm, bx + 1, by + 1);

    var s0 = zmm + z0m + zpm + zm0 + z00 + zp0 + zmp + z0p + zpp;
    var sx2 = zmm + zm0 + zmp + zpm + zp0 + zpp;
    var sy2 = zmm + z0m + zpm + zmp + z0p + zpp;
    var cx = ((zpm + zp0 + zpp) - (zmm + zm0 + zmp)) / 6;
    var cy = ((zmp + z0p + zpp) - (zmm + z0m + zpm)) / 6;
    var cxx = (3 * sx2 - 2 * s0) / 6;
    var cyy = (3 * sy2 - 2 * s0) / 6;
    var cxy = (zmm + zpp - zpm - zmp) / 4;
    var det = 4 * cxx * cyy - cxy * cxy;

    if (cxx < -1e-6 && cyy < -1e-6 && det > 1e-9) {
      var fx = -(2 * cyy * cx - cxy * cy) / det;
      var fy = -(2 * cxx * cy - cxy * cx) / det;
      if (Math.abs(fx) <= 0.75 && Math.abs(fy) <= 0.75) {
        return { fx: Math.max(-0.5, Math.min(0.5, fx)), fy: Math.max(-0.5, Math.min(0.5, fy)) };
      }
    }
    // Fallback to 1D separable parabolic vertex if the 2D Hessian is not strictly concave.
    function vertex(l, m, r) { var den = l - 2 * m + r; return den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / den)) : 0; }
    return { fx: vertex(zm0, z00, zp0), fy: vertex(z0m, z00, z0p) };
  }

  function searchPyramid(g, half, tm, grid, winR, maxPeaks, refineR) {
    var best = -2, bx = 0, by = 0;
    var P = plate, offs = P.offs, cOffs = P.cOffs;
    if (tm.cNorm > 1e-6 && P.cCnt >= 64) {
      var peaks = [];
      for (var gyi = 0; gyi < grid.length; gyi++) {
        var coy = grid[gyi];
        for (var gxi = 0; gxi < grid.length; gxi++) {
          var cox = grid[gxi];
          var cs = nccCoarse(g, half, cOffs, tm, cox, coy);
          if (peaks.length < maxPeaks || cs > peaks[peaks.length - 1].s) {
            peaks.push({ x: cox, y: coy, s: cs });
            peaks.sort(function (a, b) { return b.s - a.s; });
            if (peaks.length > maxPeaks) peaks.length = maxPeaks;
          }
        }
      }
      var spanW = 2 * SEARCH + 1, visited = P.visited;
      visited.fill(0);
      for (var pi = 0; pi < peaks.length; pi++) {
        var px0 = peaks[pi].x, py0 = peaks[pi].y;
        var yLo = Math.max(-winR, py0 - refineR), yHi = Math.min(winR, py0 + refineR);
        var xLo = Math.max(-winR, px0 - refineR), xHi = Math.min(winR, px0 + refineR);
        for (var oy = yLo; oy <= yHi; oy++) {
          var vRow = (oy + SEARCH) * spanW + SEARCH;
          for (var ox = xLo; ox <= xHi; ox++) {
            var vIdx = vRow + ox;
            if (visited[vIdx]) continue;
            visited[vIdx] = 1;
            var score = ncc(g, half, offs, tm, ox, oy);
            if (score > best) { best = score; bx = ox; by = oy; }
          }
        }
      }
    } else {
      for (var oy2 = -winR; oy2 <= winR; oy2++) {
        for (var ox2 = -winR; ox2 <= winR; ox2++) {
          var score2 = ncc(g, half, offs, tm, ox2, oy2);
          if (score2 > best) { best = score2; bx = ox2; by = oy2; }
        }
      }
    }
    return { bx: bx, by: by, best: best };
  }

  function match(g, half, tm, narrowMinScore) {
    // Adaptive narrow-window pyramid NCC when tracking with high confidence (2x–3x faster and resists background
    // distractors), with automatic seamless fallback to the full ±SEARCH window on low score or narrow-edge hit.
    var side = 2 * half + 1;
    var P = plate, cnt = P.cnt, offs = P.offs, cOffs = P.cOffs;
    if (P.offsHalf !== half) {
      for (var i = 0; i < cnt; i++) offs[i] = (P.my[i] + half) * side + P.mx[i] + half;
      for (i = 0; i < P.cCnt; i++) cOffs[i] = offs[P.cIdx[i]];
      P.offsHalf = half;
    }
    var res = null;
    if (narrowMinScore > 0) {
      var nr = searchPyramid(g, half, tm, NARROW_GRID, NARROW_SEARCH, 2, 1);
      if (nr.best >= narrowMinScore && Math.abs(nr.bx) < NARROW_SEARCH && Math.abs(nr.by) < NARROW_SEARCH) {
        res = nr;
      }
    }
    if (!res) {
      res = searchPyramid(g, half, tm, COARSE_GRID, SEARCH, 4, 2);
    }
    var bx = res.bx, by = res.by, best = res.best;
    var edge = Math.abs(bx) === SEARCH || Math.abs(by) === SEARCH;
    if (edge) return { dx: bx, dy: by, score: best, edge: true, tm: tm };
    for (var tries = 0; tries < 2; tries++) {
      var better = null;
      for (var d = -1; d <= 1; d += 2) {
        var tt = templateAt(tm.turn + d * TURN);
        for (var oy = by - 1; oy <= by + 1; oy++) for (var ox = bx - 1; ox <= bx + 1; ox++) {
          if (Math.abs(ox) > SEARCH || Math.abs(oy) > SEARCH) continue;
          var score = ncc(g, half, offs, tt, ox, oy);
          if (score > best && (!better || score > better.score)) better = { tm: tt, score: score, x: ox, y: oy };
        }
      }
      if (!better) break;
      tm = better.tm; best = better.score; bx = better.x; by = better.y;
      if (Math.abs(bx) === SEARCH || Math.abs(by) === SEARCH) return { dx: bx, dy: by, score: best, edge: true, tm: tm };
    }
    var sub = subpixel2D(g, half, offs, tm, bx, by, best);
    return { dx: bx + sub.fx, dy: by + sub.fy, score: best, edge: false, tm: tm };
  }

  function track(fps) {
    var fileFps = fps > 0 ? fps : CFG.fps > 0 ? CFG.fps : 30;
    var rate = Math.min(fileFps, 120);
    // Allow ~1.5 s of brief occlusion (a spotter walking past, severe motion blur) before giving up.
    var maxLost = Math.max(24, Math.round(rate * 1.5));
    // The scale is fixed now: nothing that moves the circle from here on can change it.
    var major = Math.max(circle.rx, circle.ry), diameter = verticalDiameter(circle), axes = { rx: circle.rx, ry: circle.ry, tilt: circle.tilt || 0 };
    step = RP / major;
    setUpPlate(circle.x, circle.y, circle.rx * step, circle.ry * step, circle.tilt || 0);
    var tm = templateAt(0);
    if (!(tm.norm > 1)) return Promise.resolve(post({ type: 'error', message: '圈里几乎是纯色，认不出杠铃片。把圈对准杠铃片再试。' }));
    // Half-resolution coarse template for wide recovery searches (fast 30 fps acceleration or post-occlusion re-acquire).
    var cStep = step / 2, cRP = Math.ceil(RP / 2);
    var cmx = [], cmy = [], cvalsRaw = [], csum = 0;
    for (var ci = 0; ci < plate.cnt; ci++) {
      if ((plate.mx[ci] & 1) !== 0 || (plate.my[ci] & 1) !== 0) continue;
      cmx.push(plate.mx[ci] >> 1); cmy.push(plate.my[ci] >> 1);
      cvalsRaw.push(tm.vals[ci]); csum += tm.vals[ci];
    }
    var ccnt = cmx.length, cmean = ccnt ? csum / ccnt : 0, cvals = new Float32Array(ccnt), css = 0;
    for (ci = 0; ci < ccnt; ci++) { cvals[ci] = cvalsRaw[ci] - cmean; css += cvals[ci] * cvals[ci]; }
    var cNorm = Math.sqrt(css);

    var half = RP + SEARCH, x = circle.x, y = circle.y, vx = 0, vy = 0, lastT = null, lastScore = 0, unsure = 0, lost = false, samples = [], shownT = null;
    // Where the plate was last seen, sure or not: where it stopped when it stopped faster than predicted.
    var seenX = x, seenY = y, startX = x, startY = y;
    // A barbell stays inside a ~60 cm vertical corridor around its starting x (even in a power clean S-pull);
    // clamping coarse recovery to this corridor prevents jumping sideways onto rack storage plates or ceiling lamps.
    var maxColDrift = Math.max(diameter * 1.25, W * 0.22);
    var maxPredDy = Math.max(diameter * 2.0, H * 0.35);
    var span = Math.max(1e-3, duration - startTime);

    // The plate's best match in the window around (px, py), video pixels.
    function look(px, py, narrowMinScore) {
      var m = match(grab(px, py, half, true), half, tm, narrowMinScore || 0);
      m.x = px + m.dx / step; m.y = py + m.dy / step;
      return m;
    }

    var coarseOffs = new Int32Array(ccnt);
    // Wide half-resolution search covering ±rangeX, ±rangeY normal processing pixels around (px, py), refined at full res.
    function coarseLook(px, py, rangeX, rangeY) {
      if (!(cNorm > 1)) return null;
      var rx = Math.ceil(rangeX / 2), ry = Math.ceil(rangeY / 2);
      var hx = cRP + rx, hy = cRP + ry, sideX = 2 * hx + 1;
      var g = grabRect(px, py, hx, hy, cStep, true);
      var offs = coarseOffs;
      for (var i = 0; i < ccnt; i++) offs[i] = (cmy[i] + hy) * sideX + (cmx[i] + hx);
      var best = -2, bx = 0, by = 0;
      for (var oy = -ry; oy <= ry; oy++) {
        for (var ox = -rx; ox <= rx; ox++) {
          var base = oy * sideX + ox, a = 0, b = 0, c = 0;
          for (i = 0; i < ccnt; i++) { var v = g[offs[i] + base]; a += cvals[i] * v; b += v; c += v * v; }
          var varI = c - b * b / ccnt;
          var score = varI > 1e-6 ? a / (cNorm * Math.sqrt(varI)) : 0;
          if (score > best) { best = score; bx = ox; by = oy; }
        }
      }
      if (best < 0.35) return null;
      return look(px + bx / cStep, py + by / cStep);
    }

    // One frame at media time t. Returns false once the plate is lost.
    function frame(t) {
      // Predict from the last two sure positions, in seconds: a variable frame rate video's frames aren't evenly
      // spaced, and its reported frame rate can be well off the rate it was filmed at.
      var dt = lastT == null ? 0 : t - lastT;
      var predDx = Math.max(-maxColDrift, Math.min(maxColDrift, vx * dt));
      var predDy = Math.max(-maxPredDy, Math.min(maxPredDy, vy * dt));
      var px = unsure > 0 ? seenX : x + predDx;
      var py = unsure > 0 ? seenY : y + predDy;
      var narrowThr = unsure === 0 && lastScore >= 0.75 ? Math.max(0.70, lastScore - 0.14) : 0;
      var m = look(px, py, narrowThr);
      // Best at the edge of the window: the plate may be just beyond it (it sped up or braked harder than
      // predicted). Look again around there.
      if (m.edge) { var m2 = look(m.x, m.y, 0); if (m2.score > m.score || !m2.edge) m = m2; }
      // Still unsure: the bar may have stopped dead (a fast rep locking out) while the prediction ran on. Look
      // where the plate was last seen too, and keep the better of the two.
      if ((m.edge || m.score < SURE) && Math.hypot(px - seenX, py - seenY) * step > 1) {
        m2 = look(seenX, seenY, 0);
        if (m2.score > m.score && !m2.edge || m.edge && !m2.edge) m = m2;
      }
      // Still unsure (fast 30 fps acceleration or brief occlusion): run a coarse-to-fine search whose vertical reach grows
      // gradually with consecutive unsure frames so a single blurred frame can NEVER teleport 300 px onto a storage plate!
      if (m.edge || m.score < SURE) {
        var wideY = Math.min(110, 26 + unsure * 20), wideX = Math.min(18, 10 + unsure * 2);
        var anchorX = Math.abs(seenX - startX) > maxColDrift * 0.7 ? startX : seenX;
        var mc = coarseLook(anchorX, seenY, wideX, wideY);
        if (mc && !mc.edge && mc.score >= SURE && Math.abs(mc.x - startX) <= maxColDrift && (mc.score > m.score || m.edge)) m = mc;
        if ((m.edge || m.score < SURE) && unsure >= 5 && Math.hypot(startX - seenX, startY - seenY) * step > 20) {
          var ms = coarseLook(startX, startY, 18, 110);
          if (ms && !ms.edge && ms.score >= SURE && Math.abs(ms.x - startX) <= maxColDrift && (ms.score > m.score || m.edge)) m = ms;
        }
      }
      var nx = m.x, ny = m.y, ok = m.score >= SURE && !m.edge && Math.abs(nx - startX) <= maxColDrift;
      // A match stuck at the edge of the search window is wherever the window ended, not the plate: say it's unsure.
      var c = ok ? m.score : Math.min(m.score, SURE - 0.01);
      samples.push([Math.round(t * 1e6) / 1e6, Math.round(nx * 100) / 100, Math.round(ny * 100) / 100, Math.round(c * 1000) / 1000]);
      if (ok) {
        seenX = nx; seenY = ny;
        // Don't compute velocity across an occlusion gap: wait for the next consecutive sure frame.
        if (lastT != null && dt > 0 && unsure === 0) { vx = (nx - x) / dt; vy = (ny - y) / dt; }
        else { vx = 0; vy = 0; }
        x = nx; y = ny; lastT = t; lastScore = m.score; unsure = 0; tm = m.tm;
      } else {
        // Only nudge seenY vertically during brief motion blur if horizontally aligned with the bar column!
        if (!m.edge && m.score > 0.42 && Math.abs(nx - seenX) * step <= 8) { seenX = nx; seenY = ny; }
        vx *= 0.5; vy *= 0.5; lastScore = 0;
        if (++unsure >= maxLost) { lost = true; return false; }
      }
      if (samples.length % 10 === 0) {
        var done = Math.min(1, (t - startTime) / span);
        document.getElementById('bar').style.width = (100 * done) + '%';
        post({ type: 'progress', done: done });
      }
      if (samples.length % 30 === 0) draw();
      return true;
    }

    function finish(ms) { post({ type: 'done', samples: samples, diameter: diameter, axes: axes, lost: lost, ms: ms }); }

    // Seek to every frame rather than play the video and grab frames as they show: during playback the picture
    // drawn can already be a frame ahead of the time reported for it, and a frame of error is 1/60 s on a rep.
    return bySeeking();

    async function bySeeking() {
      var began = Date.now(), f0 = Math.round(startTime * fileFps);
      // Seek to the middle of each frame on the file's frame grid, so a seek never lands on a boundary between two.
      for (var n = 0; ; n++) {
        var want = (f0 + 0.5 + n * fileFps / rate) / fileFps;
        if (want > duration) break;
        var shown = await seekTo(want);
        // The frame's own time where the browser reports it; the same frame twice (a variable frame rate video
        // holding a frame) is one sample.
        if (shown === 'same') continue;
        var t = shown != null ? shown : want;
        if (shownT != null && Math.abs(t - shownT) < 1e-6) continue;
        shownT = t;
        if (!frame(t)) break;
      }
      finish(Date.now() - began);
    }
  }

  function setBusyUi(on, label) {
    busy = on;
    document.getElementById('busy').style.display = on ? 'block' : 'none';
    document.getElementById('seekRow').style.visibility = on ? 'hidden' : 'visible';
    document.getElementById('sizeRow').style.visibility = on ? 'hidden' : 'visible';
    msg.textContent = label || '';
  }

  window.startTrack = function (fps) {
    if (busy || !W) return post({ type: 'error', message: busy ? '已经在分析了。' : '视频还没载入好，稍等再试。' });
    setBusyUi(true, '正在跟踪杠铃片…');
    track(fps).catch(function (e) { post({ type: 'error', message: String(e && e.message || e) }); }).then(function () {
      setBusyUi(false, '');
      seekTo(startTime).then(draw);
    });
  };
  window.autoDetect = function () {
    if (busy || !W) return post({ type: 'error', message: busy ? '已经在分析了。' : '视频还没载入好，稍等再试。' });
    setBusyUi(true, '正在自动识别杠铃片…');
    post({ type: 'detecting' });
    detectPlate().then(function (res) {
      setBusyUi(false, '');
      draw();
      post({ type: 'detected', found: !!res.found, circle: res.circle || null, startTime: startTime });
    }).catch(function (e) {
      setBusyUi(false, '');
      post({ type: 'error', message: String(e && e.message || e) });
    });
  };
  window.autoDetectAndTrack = function (fps) {
    if (busy || !W) return post({ type: 'error', message: busy ? '已经在分析了。' : '视频还没载入好，稍等再试。' });
    setBusyUi(true, '正在自动识别杠铃片…');
    post({ type: 'detecting' });
    detectPlate().then(function (res) {
      post({ type: 'detected', found: !!res.found, circle: res.circle || null, startTime: startTime });
      if (!res.found) {
        setBusyUi(false, '');
        return seekTo(startTime).then(draw);
      }
      msg.textContent = '正在跟踪杠铃片…';
      return track(fps).then(function () {
        setBusyUi(false, '');
        return seekTo(startTime).then(draw);
      });
    }).catch(function (e) {
      setBusyUi(false, '');
      post({ type: 'error', message: String(e && e.message || e) });
    });
  };
  // For tests: place the circle directly, in video pixels.
  window.setCircle = function (x, y, r, snapIt) { circle = { x: x, y: y, rx: r, ry: r, tilt: 0 }; if (snapIt) snap(); draw(); return { x: circle.x, y: circle.y, r: verticalDiameter(circle) / 2, rx: circle.rx, ry: circle.ry, tilt: circle.tilt }; };
  window.setManualMode = function () { CFG.autoDetect = false; CFG.autoTrack = false; setBusyUi(false, ''); if (W && H) seekTo(startTime).then(draw); };

  video.addEventListener('error', function () { post({ type: 'error', message: '视频打不开：' + (video.error && video.error.message || '格式不支持') }); });
  video.addEventListener('loadedmetadata', function () {
    W = video.videoWidth; H = video.videoHeight; duration = video.duration;
    if (!(W > 0 && H > 0 && Number.isFinite(duration) && duration > 0)) {
      return post({ type: 'error', message: '视频打不开：' + '格式不支持' });
    }
    circle = { x: W / 2, y: H / 2, rx: Math.min(W, H) * 0.15, ry: Math.min(W, H) * 0.15, tilt: 0 };
    seekTo(Math.min(0.05, duration / 2)).then(function () {
      try { grab(circle.x, circle.y, 2); } catch (e) {
        // A file:// video can count as another origin and lock the canvas. Loaded as a blob it is this page's own.
        if (!viaBlob) return reloadAsBlob(e);
        return post({ type: 'error', message: '读不到视频画面（' + e.name + '）' });
      }
      msg.textContent = '';
      layout();
      post({ type: 'ready', duration: duration, width: W, height: H });
      var manualHash = typeof location !== 'undefined' && location.hash === '#manual';
      if (!manualHash && CFG.autoTrack) window.autoDetectAndTrack(CFG.fps);
      else if (!manualHash && CFG.autoDetect) window.autoDetect();
    });
  });
  var viaBlob = false;
  function reloadAsBlob(why) {
    viaBlob = true;
    // A canvas that has drawn another origin's frame stays unreadable for good: start a fresh one.
    work = document.createElement('canvas');
    wctx = work.getContext('2d', { willReadFrequently: true });
    var xhr = new XMLHttpRequest();
    xhr.open('GET', CFG.video);
    xhr.responseType = 'blob';
    xhr.onload = function () { video.src = URL.createObjectURL(xhr.response); video.load(); };
    xhr.onerror = function () { post({ type: 'error', message: '读不到视频画面（' + why.name + '）' }); };
    xhr.send();
  }
  window.addEventListener('resize', layout);
  video.src = CFG.video;
  video.load();
})();
</script></body></html>`);
}
