import type { BarOverlay } from '@/domain/barPath';
import { localizeHtml } from '@/i18n';

import { scriptJson } from './scriptJson';

export type VbtReplayConfig = {
  video: string;
  fileFps: number;
  outFps: number;
  brand: string;
  title: string;
  subtitle: string;
  date: string;
  overlay: BarOverlay;
  colors: { accent: string; rim: string; good: string; warn: string; bg: string };
};

/**
 * Full-frame Metric-VBT-style replay and export page: keeps the video's native aspect ratio, draws the 2D barbell
 * trajectory directly over the barbell plate (eccentric in thin cool grey, concentric in bold speed-graded colour,
 * previous reps faded to prevent clutter), overlays live speed + per-rep MCV / peak velocity / ROM / velocity loss
 * in unobtrusive corner HUD cards, and exports at 1x real speed (or 0.5x) via MediaRecorder.
 *
 * Messages to the app (`ReactNativeWebView.postMessage`, JSON):
 * - `{ type: 'ready' }`
 * - `{ type: 'progress', done, total }`
 * - `{ type: 'file', mime, part, parts, data }`
 * - `{ type: 'cancelled' }` | `{ type: 'unsupported' }` | `{ type: 'error', message }`
 */
export function vbtReplayHtml(c: VbtReplayConfig): string {
  const config = scriptJson(c);
  return localizeHtml(`<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>
  html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
  #out { position: absolute; inset: 0; margin: auto; max-width: 100%; max-height: 100%; display: block; }
</style></head>
<body>
<canvas id="out" width="720" height="1280"></canvas>
<video id="video" playsinline muted preload="auto" style="position:absolute;width:1px;height:1px;opacity:0"></video>
<script>
(function () {
  var C = ${config};
  var O = C.overlay;
  var NUM = '"Avenir Next Condensed","HelveticaNeue-CondensedBold","Arial Narrow",sans-serif';
  var CJK = '-apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif';
  var video = document.getElementById('video');
  var out = document.getElementById('out');
  var g = out.getContext('2d');
  var W = 720, H = 1280, VW = 720, VH = 1280, duration = 0, busy = false, stopAsked = false, exportingNow = false, lastSpeed = 1;
  var acks = {};
  var CHUNK_BYTES = 512 * 1024;

  function post(m) {
    var s = JSON.stringify(m);
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(s);
    else if (window.onVbtReplayMessage) window.onVbtReplayMessage(m);
  }

  function seekTo(t) {
    return new Promise(function (resolve) {
      var done = false;
      function finish() { if (done) return; done = true; video.removeEventListener('seeked', finish); resolve(); }
      video.addEventListener('seeked', finish);
      setTimeout(finish, 4000);
      video.currentTime = Math.max(0, Math.min(duration, t));
    });
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function rr(x, y, w, h, r) {
    g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }
  function text(s, x, y, font, color, align) { g.font = font; g.fillStyle = color; g.textAlign = align || 'left'; g.fillText(s, x, y); }

  // Speed colour ramp for concentric trajectory: slow/sticking point -> warm orange, mid -> gold, fast -> vivid green.
  function speedColor(v) {
    var u = Math.max(0, Math.min(1, v / Math.max(0.4, O.maxV)));
    var r, gg, b;
    if (u < 0.5) {
      var k = u * 2;
      r = Math.round(249 + (250 - 249) * k);
      gg = Math.round(115 + (204 - 115) * k);
      b = Math.round(22 + (21 - 22) * k);
    } else {
      var k2 = (u - 0.5) * 2;
      r = Math.round(250 + (74 - 250) * k2);
      gg = Math.round(204 + (222 - 204) * k2);
      b = Math.round(21 + (128 - 21) * k2);
    }
    return 'rgb(' + r + ',' + gg + ',' + b + ')';
  }

  function stateAt(t) {
    var reps = O.reps || [];
    var activeRep = -1, completedRep = -1, phase = 'idle';
    for (var i = 0; i < reps.length; i++) {
      var r = reps[i];
      if (t >= r.eccStart && t <= r.end) {
        activeRep = i;
        phase = t >= r.start ? 'con' : 'ecc';
      }
      if (t >= r.end) completedRep = i;
    }
    var curPt = null;
    var pts = O.points || [];
    for (var j = 0; j < pts.length; j++) {
      if (pts[j].t <= t + 0.002) curPt = pts[j];
      else break;
    }
    return { activeRep: activeRep, completedRep: completedRep, phase: phase, curPt: curPt };
  }

  function drawTrajectory(t, st) {
    var pts = O.points || [];
    if (!pts.length || !VW || !VH) return;
    var sx = W / VW, sy = H / VH;
    var scale = Math.min(W, H) / 720;
    var focusRep = st.activeRep >= 0 ? st.activeRep : st.completedRep;

    // 1. Previous completed reps drawn subtly so multi-rep sets stay legible without tangling.
    for (var r = 0; r < focusRep; r++) {
      g.save();
      g.lineCap = 'round'; g.lineJoin = 'round';
      g.strokeStyle = 'rgba(255,255,255,0.24)';
      g.lineWidth = Math.max(2, 3 * scale);
      g.beginPath();
      var started = false;
      for (var i = 0; i < pts.length && pts[i].t <= t; i++) {
        if (pts[i].rep !== r) continue;
        var px = pts[i].x * sx, py = pts[i].y * sy;
        if (!started) { g.moveTo(px, py); started = true; } else g.lineTo(px, py);
      }
      if (started) g.stroke();
      g.restore();
    }

    // 2. Active (or most recently finished) rep: thin cool line for descent, bold speed-coloured line for ascent.
    if (focusRep >= 0) {
      g.save();
      g.lineCap = 'round'; g.lineJoin = 'round';
      var prev = null;
      for (var k = 0; k < pts.length && pts[k].t <= t; k++) {
        var p = pts[k];
        if (p.rep !== focusRep) { prev = null; continue; }
        if (prev) {
          var isCon = p.phase === 'con';
          g.beginPath();
          g.moveTo(prev.x * sx, prev.y * sy);
          g.lineTo(p.x * sx, p.y * sy);
          g.strokeStyle = isCon ? speedColor(p.v) : 'rgba(226,232,240,0.72)';
          g.lineWidth = Math.max(2.5, (isCon ? 6.5 : 3) * scale);
          g.stroke();
        }
        prev = p;
      }
      g.restore();
    }

    // 3. Current barbell plate centre marker.
    if (st.curPt) {
      var cx = st.curPt.x * sx, cy = st.curPt.y * sy;
      var col = st.phase === 'con' ? speedColor(st.curPt.v) : '#FFFFFF';
      g.save();
      g.strokeStyle = col;
      g.lineWidth = Math.max(2.5, 3.5 * scale);
      g.beginPath(); g.arc(cx, cy, Math.max(8, 12 * scale), 0, Math.PI * 2); g.stroke();
      g.fillStyle = col;
      g.beginPath(); g.arc(cx, cy, Math.max(3, 4.5 * scale), 0, Math.PI * 2); g.fill();
      g.restore();
    }
  }

  function drawHud(t, st) {
    var scale = Math.min(W, H) / 720;
    var pad = Math.round(24 * scale);
    // Subtle top and bottom scrims so text is always crisp without obscuring the lifter.
    var topGrd = g.createLinearGradient(0, 0, 0, Math.round(170 * scale));
    topGrd.addColorStop(0, 'rgba(10,12,16,0.72)'); topGrd.addColorStop(1, 'rgba(10,12,16,0)');
    g.fillStyle = topGrd; g.fillRect(0, 0, W, Math.round(170 * scale));
    var botH = Math.round(190 * scale);
    var botGrd = g.createLinearGradient(0, H - botH, 0, H);
    botGrd.addColorStop(0, 'rgba(10,12,16,0)'); botGrd.addColorStop(1, 'rgba(10,12,16,0.82)');
    g.fillStyle = botGrd; g.fillRect(0, H - botH, W, botH);

    // Top-left title + phase badge.
    text(C.brand + ' · ' + C.title + ' · ' + C.subtitle, pad, pad + Math.round(26 * scale), '700 ' + Math.round(24 * scale) + 'px ' + CJK, '#FFFFFF');
    text(C.date, pad, pad + Math.round(52 * scale), '500 ' + Math.round(17 * scale) + 'px ' + CJK, 'rgba(255,255,255,0.72)');
    var phaseText = st.phase === 'con' ? '发力' : st.phase === 'ecc' ? '下放' : '准备';
    var repLabel = st.activeRep >= 0 ? '第 ' + (st.activeRep + 1) + ' 次 · ' + phaseText : st.completedRep >= 0 ? '第 ' + (st.completedRep + 1) + ' 次完成' : '准备';
    var badgeCol = st.phase === 'con' ? C.colors.accent : st.phase === 'ecc' ? 'rgba(148,163,184,0.85)' : 'rgba(23,19,14,0.68)';
    g.font = '700 ' + Math.round(20 * scale) + 'px ' + CJK;
    var bw = g.measureText(repLabel).width + Math.round(28 * scale), bh = Math.round(36 * scale), by = pad + Math.round(64 * scale);
    rr(pad, by, bw, bh, Math.round(18 * scale)); g.fillStyle = badgeCol; g.fill();
    text(repLabel, pad + Math.round(14 * scale), by + Math.round(25 * scale), '700 ' + Math.round(20 * scale) + 'px ' + CJK, '#FFFFFF');

    // Top-right live instantaneous speed.
    var liveV = st.curPt ? Math.abs(st.curPt.v) : 0;
    text('实时速率', W - pad, pad + Math.round(22 * scale), '600 ' + Math.round(16 * scale) + 'px ' + CJK, 'rgba(255,255,255,0.72)', 'right');
    var vStr = liveV.toFixed(2);
    var vCol = st.phase === 'con' ? speedColor(liveV) : '#FFFFFF';
    text(vStr, W - pad - Math.round(54 * scale), pad + Math.round(86 * scale), '800 ' + Math.round(68 * scale) + 'px ' + NUM, vCol, 'right');
    text('m/s', W - pad, pad + Math.round(86 * scale), '700 ' + Math.round(22 * scale) + 'px ' + CJK, 'rgba(255,255,255,0.78)', 'right');

    // Bottom metrics card: most recent completed rep (or first rep as preview) + rep strip.
    var reps = O.reps || [];
    var shownIdx = st.completedRep >= 0 ? st.completedRep : st.activeRep >= 0 && st.activeRep > 0 ? st.activeRep - 1 : -1;
    var shown = shownIdx >= 0 ? reps[shownIdx] : null;
    var rowY = H - Math.round(78 * scale);
    if (shown) {
      var cols = [
        { k: '平均速度', v: shown.mv.toFixed(2) + ' m/s', hi: true },
        { k: '峰值速度', v: shown.pv.toFixed(2) + ' m/s' },
        { k: '行程', v: Math.round(shown.romCm) + ' cm' },
        { k: '速度损失', v: Math.round(shown.loss * 100) + '%', warn: shown.loss >= 0.2 },
      ];
      var cw = (W - 2 * pad) / cols.length;
      cols.forEach(function (item, idx) {
        var x = pad + idx * cw;
        text(item.k, x, rowY - Math.round(30 * scale), '600 ' + Math.round(16 * scale) + 'px ' + CJK, 'rgba(255,255,255,0.68)');
        text(item.v, x, rowY + Math.round(8 * scale), '800 ' + Math.round(30 * scale) + 'px ' + NUM, item.warn ? C.colors.warn : item.hi ? '#FFFFFF' : 'rgba(255,255,255,0.9)');
      });
    }
    if (reps.length > 0) {
      var pillW = Math.min(Math.round(96 * scale), (W - 2 * pad - (reps.length - 1) * Math.round(8 * scale)) / reps.length);
      var py = H - Math.round(52 * scale), ph = Math.round(34 * scale);
      reps.forEach(function (r, idx) {
        var px = pad + idx * (pillW + Math.round(8 * scale));
        var isCur = idx === st.activeRep || (st.activeRep < 0 && idx === st.completedRep);
        var done = idx <= st.completedRep;
        rr(px, py, pillW, ph, Math.round(10 * scale));
        g.fillStyle = isCur ? C.colors.accent : done ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.1)';
        g.fill();
        var lbl = done ? r.mv.toFixed(2) : '#' + r.index;
        text(lbl, px + pillW / 2, py + Math.round(24 * scale), '800 ' + Math.round(19 * scale) + 'px ' + NUM, done || isCur ? '#FFFFFF' : 'rgba(255,255,255,0.55)', 'center');
      });
    }
  }

  function draw(t) {
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    if (VW && VH) g.drawImage(video, 0, 0, VW, VH, 0, 0, W, H);
    var st = stateAt(t);
    drawTrajectory(t, st);
    drawHud(t, st);
  }

  function timeline(speed) {
    var sp = speed > 0 ? speed : 1;
    var ts = O.timeScale > 0 ? O.timeScale : 1;
    var start = Math.max(0, O.trimStart || 0);
    var end = Math.min(duration || O.trimEnd || 0, O.trimEnd > start ? O.trimEnd : duration);
    // Real seconds = media seconds * ts. At playback speed sp and outFps frames/s, each output frame advances media time by sp / (outFps * ts).
    var step = sp / (C.outFps * ts);
    var list = [];
    for (var t = start; t <= end + 1e-6; t += step) list.push(Math.min(end, t));
    if (!list.length) list.push(start);
    return list;
  }

  async function run(record, speed) {
    var list = timeline(speed), t0 = performance.now();
    for (var i = 0; i < list.length; i++) {
      if (stopAsked) return false;
      await seekTo(list[i]);
      draw(list[i]);
      if (record) post({ type: 'progress', done: i + 1, total: list.length });
      var due = t0 + ((i + 1) * 1000) / C.outFps - performance.now();
      if (due > 0) await wait(due);
    }
    await wait(record ? 900 : 500);
    return !stopAsked;
  }

  function flushAcks(ok) {
    var keys = Object.keys(acks);
    for (var i = 0; i < keys.length; i++) {
      var fn = acks[keys[i]];
      delete acks[keys[i]];
      fn(ok);
    }
  }

  function ack(part, ok) {
    var fn = acks[part];
    if (fn) {
      delete acks[part];
      fn(ok !== false);
    }
  }

  function blobToBase64(piece) {
    return piece.arrayBuffer().then(function (buf) {
      var u8 = new Uint8Array(buf);
      if (typeof u8.toBase64 === 'function') return u8.toBase64();
      var s = '';
      for (var i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      return btoa(s);
    });
  }

  async function play(speed) {
    lastSpeed = speed || lastSpeed || 1;
    if (busy) { stopAsked = true; flushAcks(false); while (busy) await wait(20); }
    stopAsked = false; busy = true;
    try { await run(false, lastSpeed); } finally { busy = false; }
  }

  function pickType() {
    var types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
    for (var i = 0; i < types.length; i++) if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(types[i])) return types[i];
    return '';
  }

  async function exportVideo(speed) {
    if (typeof MediaRecorder === 'undefined' || !out.captureStream) return post({ type: 'unsupported' });
    if (busy) { stopAsked = true; flushAcks(false); while (busy) await wait(20); }
    stopAsked = false; busy = true; exportingNow = true;
    try {
      var type = pickType();
      var stream = out.captureStream(C.outFps);
      var rec = new MediaRecorder(stream, type ? { mimeType: type, videoBitsPerSecond: 6000000 } : undefined);
      var parts = [];
      rec.ondataavailable = function (e) { if (e.data && e.data.size) parts.push(e.data); };
      var stopped = new Promise(function (r) { rec.onstop = r; });
      draw(O.trimStart || 0);
      rec.start(500);
      var finished = await run(true, speed || 1);
      rec.stop();
      await stopped;
      if (!finished) return post({ type: 'cancelled' });
      var blob = new Blob(parts, { type: rec.mimeType || type || 'video/mp4' });
      parts.length = 0;
      var totalBytes = blob.size;
      var n = Math.max(1, Math.ceil(totalBytes / CHUNK_BYTES));
      for (var i = 0; i < n; i++) {
        if (stopAsked) return post({ type: 'cancelled' });
        var piece = blob.slice(i * CHUNK_BYTES, Math.min(totalBytes, (i + 1) * CHUNK_BYTES));
        var data = await blobToBase64(piece);
        var acked = new Promise(function (resolve) { acks[i] = resolve; });
        post({ type: 'file', mime: blob.type, part: i, parts: n, data: data, totalBytes: totalBytes });
        var ok = await acked;
        if (!ok || stopAsked) return;
      }
    } catch (e) {
      post({ type: 'error', message: String(e && e.message || e) });
    } finally { flushAcks(false); exportingNow = false; busy = false; }
  }

  function updateConfig(next) {
    if (!next) return;
    if (next.title != null) C.title = next.title;
    if (next.subtitle != null) C.subtitle = next.subtitle;
    if (next.date != null) C.date = next.date;
    if (next.brand != null) C.brand = next.brand;
    if (next.fileFps != null) C.fileFps = next.fileFps;
    if (next.outFps != null) C.outFps = next.outFps;
    if (next.colors) C.colors = next.colors;
    if (next.overlay) { C.overlay = next.overlay; O = C.overlay; }
    if (!exportingNow && duration > 0 && VW && VH) {
      play(lastSpeed);
    }
  }

  function cancel() { stopAsked = true; flushAcks(false); }
  window.vbtReplay = { play: play, exportVideo: exportVideo, cancel: cancel, ack: ack, updateConfig: updateConfig };

  video.addEventListener('error', function () { post({ type: 'error', message: '视频打不开：' + (video.error && video.error.message || '格式不支持') }); });
  video.addEventListener('loadedmetadata', function () {
    if (!(video.videoWidth > 0 && video.videoHeight > 0 && Number.isFinite(video.duration) && video.duration > 0)) {
      return post({ type: 'error', message: '视频打不开：' + '格式不支持' });
    }
    VW = video.videoWidth; VH = video.videoHeight; duration = video.duration;
    // Keep original video aspect ratio, capped at 1080 px on the longer edge (even dimensions for H.264 encoders).
    var maxSide = 1080, k = Math.min(1, maxSide / Math.max(VW, VH));
    W = Math.max(2, Math.round(VW * k / 2) * 2);
    H = Math.max(2, Math.round(VH * k / 2) * 2);
    out.width = W; out.height = H;
    var start = Math.max(0, Math.min(duration, O.trimStart || 0));
    seekTo(start).then(function () {
      try { draw(start); out.toDataURL('image/png', 0.1); } catch (e) {
        if (!viaBlob) return reloadAsBlob(e);
        return post({ type: 'error', message: '读不到视频画面（' + e.name + '）' });
      }
      post({ type: 'ready' });
    });
  });
  var viaBlob = false;
  function reloadAsBlob(why) {
    viaBlob = true;
    var xhr = new XMLHttpRequest();
    xhr.open('GET', C.video);
    xhr.responseType = 'blob';
    xhr.onload = function () { video.src = URL.createObjectURL(xhr.response); video.load(); };
    xhr.onerror = function () { post({ type: 'error', message: '读不到视频画面（' + why.name + '）' }); };
    xhr.send();
  }
  video.src = C.video;
  video.load();
})();
</script></body></html>`);
}
