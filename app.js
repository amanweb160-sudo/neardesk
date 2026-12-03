'use strict';
/* NearDesk phone controller. Runs as: a page served by the Mac (Wi‑Fi or internet link),
   an iPhone home-screen app, or inside the Android app (UI bundled in the app, file:// page). */

const $ = s => document.querySelector(s);
const canvas = $('#screen'), ctx = canvas.getContext('2d');
const stage = $('#stage'), statusEl = $('#status'), sheet = $('#sheet'), kbd = $('#kbd'), bar = $('#bar');
// inside the Android app (?nd_app lets us test the app's behaviour in a normal browser)
const IS_APP = location.protocol === 'file:' || /[?&]nd_app\b/.test(location.search);
// Permanent-link page (GitHub Pages) or Android app: the UI is not served by the Mac,
// so the Mac is always found through auto-find.
const IS_STATIC = IS_APP || !!window.ND_STATIC;
const PAGE_ORIGIN = IS_STATIC ? null : location.origin;
const IS_ANDROID = /Android/.test(navigator.userAgent);
const IS_IOS = /iPhone|iPad/.test(navigator.userAgent);
const STANDALONE = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone;
const NTFY = 'https://ntfy.sh';

// Pairing code from the QR code (#code=K7PM2X9Q). The #part never leaves the phone.
const HASH = location.hash;
const QR_CODE = (HASH.match(/code=([A-Za-z0-9]{8})/) || [])[1] || null;
// iPhone: after pairing in Safari, the pairing is carried into the home-screen icon in the
// #k=… part of its address (which stays on the phone), so the icon never asks for a code.
const CARRY = (HASH.match(/[#&]k=([^&]+)/) || [])[1] || null;
if (CARRY) {
  try {
    const c = JSON.parse(decodeURIComponent(CARRY));
    if (c.t) { save('nd_token', c.t); if (c.f) save('nd_find', c.f); if (c.b) save('nd_base', c.b); }
  } catch {}
}
if (HASH && !(CARRY && !STANDALONE)) history.replaceState(null, '', location.pathname + location.search);

// w/q = JPEG fallback;  vw/br = H.264 video width and bitrate (bits per second)
const QUALITY = {
  low:    { w: 1280, fps: 24, q: 0.55, vw: 1600, br: 2_000_000,  label: 'Data saver' },
  medium: { w: 1600, fps: 30, q: 0.72, vw: 2048, br: 4_500_000,  label: 'Balanced' },
  high:   { w: 2048, fps: 30, q: 0.85, vw: 2880, br: 9_000_000,  label: 'Sharp' },
  smooth: { w: 1600, fps: 60, q: 0.70, vw: 2240, br: 10_000_000, label: 'Smooth 60 fps' },
};

/* ---------- H.264 video (hardware decoding with WebCodecs) ----------
   Much sharper and smoother than JPEG at a fraction of the data. Needs a secure page
   (https link or the Android app) and iPhone iOS 16.4+ / Android Chrome. Falls back to JPEG. */
const H264_READY = (async () => {
  try {
    if (!window.isSecureContext || !('VideoDecoder' in window)) return false;
    const r = await VideoDecoder.isConfigSupported({ codec: 'avc1.42E01F', optimizeForLatency: true });
    return !!r.supported;
  } catch { return false; }
})();
let decoder = null, decoderCodec = '', waitKey = true, videoFrames = 0, h264Errors = 0;

function avcCodecString(annexB) {               // "avc1.PPCCLL" from the SPS
  for (let i = 0; i + 7 < annexB.length; i++) {
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1 && (annexB[i + 3] & 0x1f) === 7) {
      const h = b => b.toString(16).padStart(2, '0');
      return 'avc1.' + h(annexB[i + 4]) + h(annexB[i + 5]) + h(annexB[i + 6]);
    }
  }
  return 'avc1.4D401F';
}

function resetDecoder() {
  try { decoder && decoder.state !== 'closed' && decoder.close(); } catch {}
  decoder = null; decoderCodec = ''; waitKey = true;
}

function videoFailed(why) {
  resetDecoder();
  if (++h264Errors < 3) {
    console.warn('H.264 decoder hiccup, requesting keyframe:', why);
    send({ t: 'keyframe' });
    return;
  }
  console.warn('H.264 video failed, using JPEG:', why);
  S.h264 = false;
  send({ t: 'codec', h264: false });
}

function onVideo(bytes) {
  const key = bytes[0] === 1, data = bytes.subarray(1);
  if (key) {
    const codec = avcCodecString(data);
    if (!decoder || codec !== decoderCodec) {
      resetDecoder();
      try {
        decoder = new VideoDecoder({
          output: f => {
            if (canvas.width !== f.displayWidth || canvas.height !== f.displayHeight) {
              canvas.width = f.displayWidth; canvas.height = f.displayHeight;
            }
            ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(f, 0, 0);
            f.close();
            h264Errors = 0;
            videoFrames++;
            if (!S.gotFrame) { S.gotFrame = true; setStatus(''); }
          },
          error: e => videoFailed(e && e.message),
        });
        decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' });
        decoderCodec = codec;
      } catch (e) { return videoFailed(e && e.message); }
    }
  }
  if (!decoder || (waitKey && !key)) return;
  waitKey = false;
  // Phone can't keep up (slow phone/battery saver): skip to the next keyframe instead of lagging.
  if (decoder.decodeQueueSize > 6 && !key) { waitKey = true; send({ t: 'keyframe' }); return; }
  try {
    decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: performance.now() * 1000, data }));
  } catch (e) { waitKey = true; send({ t: 'keyframe' }); }
}

function onBinary(buf) {
  if (rtcUp) return;                  // video is arriving peer-to-peer instead
  sendWS({ t: 'a' });                   // "got it" – the Mac never queues more than a few frames, so no lag build-up
  const bytes = new Uint8Array(buf);
  if (bytes[0] === 0xff) drawFrame(new Blob([bytes], { type: 'image/jpeg' }));   // JPEG fallback
  else if (bytes[0] === 1 || bytes[0] === 2) onVideo(bytes);
}

const S = {
  ws: null, retry: 0, paired: false, gotFrame: false,
  token: load('nd_token'),
  mode: load('nd_mode') || 'touch',            // 'touch' = tap where you want; 'trackpad' = move a cursor
  quality: load('nd_quality') || 'medium',
  base: null,                                  // the Mac's address currently in use
  displays: 1, display: 0, macName: 'Mac',
  zoom: 1, panX: 0, panY: 0,
  openSheet: null,
};

// Android app: settings live in the app (NativeStore); browsers/iPhone: localStorage.
function load(k) {
  try { return window.NativeStore ? (NativeStore.get(k) || null) : localStorage.getItem(k); } catch { return null; }
}
function save(k, v) {
  try {
    if (window.NativeStore) v == null ? NativeStore.remove(k) : NativeStore.set(k, String(v));
    else v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  } catch {}
}
const normCode = v => (v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const buzz = () => { try { navigator.vibrate && navigator.vibrate(8); } catch {} };

function deviceName() {
  const u = navigator.userAgent;
  if (/iPhone/.test(u)) return 'iPhone';
  if (/iPad/.test(u)) return 'iPad';
  if (/Android/.test(u)) return 'Android phone';
  return 'Browser';
}

/* ---------------- connection ----------------
   Where is the Mac?  1) the address that worked last time  2) the address this page came from
   3) auto-find: read the Mac's newest internet link from its secret ntfy.sh channel.        */

// Controls go peer-to-peer (WebRTC data channel) when available, otherwise over the WebSocket.
function send(o) {
  if (rtcUp && dc && dc.readyState === 'open' && !String(o.t).startsWith('rtc_')) { dc.send(JSON.stringify(o)); return; }
  sendWS(o);
}
function sendWS(o) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(o)); }

/* ---------------- WebRTC: peer-to-peer video + controls over UDP ----------------
   Same technology as Google Meet / Discord. The Mac's helper (Pion WebRTC) offers a video
   track and a control channel; congestion control keeps the stream at what the network can
   carry. If peer-to-peer can't connect (some mobile networks), the WebSocket link keeps working. */
const RTC_OK = 'RTCPeerConnection' in window;
let pc = null, dc = null, rtcVideo = null, rtcUp = false;

function rtcStop() {
  rtcUp = false;
  try { dc && dc.close(); } catch {}
  try { pc && pc.close(); } catch {}
  pc = null; dc = null;
  if (rtcVideo) { try { rtcVideo.srcObject = null; } catch {} }
}

async function rtcOffer(sdp) {
  rtcStop();
  try {
    pc = new RTCPeerConnection({ iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] });
    const myPc = pc;
    pc.onicecandidate = e => { if (e.candidate) sendWS({ t: 'rtc_ice', c: e.candidate.toJSON() }); };
    pc.ondatachannel = e => { dc = e.channel; };
    pc.ontrack = e => {
      try { e.receiver.jitterBufferTarget = 0; } catch {}      // show frames as soon as they arrive
      try { e.receiver.playoutDelayHint = 0; } catch {}
      if (!rtcVideo) {
        rtcVideo = document.createElement('video');
        rtcVideo.muted = true; rtcVideo.autoplay = true; rtcVideo.playsInline = true;
        rtcVideo.setAttribute('playsinline', '');
        rtcVideo.className = 'rtcvideo';
        stage.insertBefore(rtcVideo, stage.firstChild);       // decoded by the phone, painted onto the canvas
      }
      rtcVideo.srcObject = (e.streams && e.streams[0]) || new MediaStream([e.track]);
      rtcVideo.play().catch(() => {});
      paintRtc(myPc);
    };
    pc.onconnectionstatechange = () => {
      if (pc === myPc && ['failed', 'closed'].includes(myPc.connectionState)) rtcStop();
    };
    await pc.setRemoteDescription({ type: 'offer', sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendWS({ t: 'rtc_answer', sdp: pc.localDescription.sdp });
  } catch (e) { console.warn('WebRTC setup failed', e); rtcStop(); }
}

function paintRtc(myPc) {
  const v = rtcVideo;
  const paint = () => {
    if (!rtcUp || !v.videoWidth) return;
    if (canvas.width !== v.videoWidth || canvas.height !== v.videoHeight) { canvas.width = v.videoWidth; canvas.height = v.videoHeight; }
    ctx.drawImage(v, 0, 0);
    videoFrames++;
    if (!S.gotFrame) { S.gotFrame = true; setStatus(''); }
  };
  const alive = () => pc === myPc && rtcVideo === v;
  if (v.requestVideoFrameCallback) {
    const loop = () => { paint(); if (alive()) v.requestVideoFrameCallback(loop); };
    v.requestVideoFrameCallback(loop);
  } else {
    const loop = () => { paint(); if (alive()) requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }
}

function candidates() {
  if (!IS_STATIC && location.protocol === 'http:') return [PAGE_ORIGIN];   // opened from the Mac on the same Wi‑Fi
  const list = [], saved = load('nd_base');
  if (saved && !(location.protocol === 'https:' && saved.startsWith('http:'))) list.push(saved);
  if (PAGE_ORIGIN && !list.includes(PAGE_ORIGIN)) list.push(PAGE_ORIGIN);
  return list;
}

let tries = [], tryIdx = 0, pendingCode = null, gen = 0;

function connect(code) {
  clearTimeout(S.retry);
  if (S.ws) { S.ws.onclose = null; try { S.ws.close(); } catch {} S.ws = null; }
  pendingCode = code || null;
  tries = candidates(); tryIdx = 0;
  if (!tries.length && !pendingCode && !load('nd_find')) { showPair(); return; }   // fresh app: wait for a code
  const g = ++gen;
  // Direct mode first (USB cable / same Wi‑Fi): fastest, no internet. Takes ≤2.5 s to rule out.
  probeDirect().then(d => {
    if (g !== gen) return;
    if (d) { tries = [d, ...tries.filter(t => t !== d)]; }
    nextTry(g);
  });
}

/* ---------------- direct mode ----------------
   The Mac tells paired phones its local addresses. If one answers, we connect straight to it.
   https pages (permanent link, iPhone) need the secure port + the one-time certificate setup;
   the Android app can also use the plain port. */
function directCandidates() {
  let d = {};
  try { d = JSON.parse(load('nd_direct') || '{}'); } catch {}
  const tls = d.tls || [], plain = d.plain || [];
  if (IS_APP) return [...plain, ...tls];
  if (location.protocol === 'https:') return tls;
  return [];                                   // page opened from the Mac on Wi‑Fi is already direct
}

function probeDirect() {
  const list = directCandidates();
  if (!list.length) return Promise.resolve(null);
  return new Promise(resolve => {
    let left = list.length, done = false;
    const ctrl = new AbortController();
    const finish = v => { if (!done) { done = true; ctrl.abort(); resolve(v); } };
    setTimeout(() => finish(null), 2500);
    for (const b of list) {
      fetch(b + '/ping', { signal: ctrl.signal, cache: 'no-store' })
        .then(r => (r.ok ? finish(b) : null))
        .catch(() => {})
        .finally(() => { if (--left === 0) setTimeout(() => finish(null), 0); });
    }
  });
}

// While connected through the internet, check every 20 s whether direct mode became possible.
setInterval(async () => {
  if (!S.paired || S.via === 'direct' || !S.ws || S.ws.readyState !== 1 || document.hidden) return;
  const d = await probeDirect();
  if (d && S.via !== 'direct') { toast('⚡ Switching to direct connection…'); connect(); }
}, 20000);

async function nextTry(g) {
  if (g !== gen) return;
  if (tryIdx >= tries.length) {
    const found = await discover(pendingCode);
    if (g !== gen) return;
    if (found && !tries.includes(found)) { tries.push(found); return nextTry(g); }
    unreachable();
    S.retry = setTimeout(() => connect(pendingCode), 5000);
    return;
  }
  openSocket(tries[tryIdx], g);
}

function openSocket(base, g) {
  let opened = false;
  let ws;
  try { ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws'); }
  catch { tryIdx++; return nextTry(g); }
  ws.binaryType = 'arraybuffer';
  S.ws = ws;
  const timer = setTimeout(() => { if (!opened) try { ws.close(); } catch {} }, 7000);
  ws.onopen = async () => {
    opened = true; clearTimeout(timer); S.base = base;
    rtcStop();
    resetDecoder();
    S.h264 = await H264_READY;
    const hello = { t: 'hello', name: deviceName(), h264: S.h264, ack: true };
    if (pendingCode) hello.code = pendingCode;
    else if (S.token) hello.token = S.token;
    else { showPair(); return; }
    send(hello);
  };
  ws.onmessage = e => {
    if (typeof e.data === 'string') { try { onJSON(JSON.parse(e.data)); } catch {} }
    else onBinary(e.data);
  };
  ws.onclose = () => {
    clearTimeout(timer);
    if (S.ws !== ws) return;
    S.ws = null;
    if (!opened) { tryIdx++; return nextTry(g); }               // that address is dead – try the next
    if (S.paired) { setStatus('Reconnecting to your Mac…'); S.retry = setTimeout(() => connect(), 1500); }
    else S.retry = setTimeout(() => connect(pendingCode), 2500);
  };
}

function unreachable() {
  const msg = 'Can’t reach your Mac. Check it is awake and online with NearDesk open (turn on Internet access in NearDesk to connect from anywhere).';
  if (S.paired || S.token) setStatus(msg); else pairMsg(msg);
}

/** Auto-find: newest link the Mac posted to its device channel (or the pairing-code channel). */
async function discover(code) {
  const topics = [];
  const find = load('nd_find'); if (find) topics.push(find);
  if (code) topics.push('ndp-' + (await sha256hex(normCode(code))).slice(0, 32));
  for (const t of topics) {
    try {
      const r = await fetch(`${NTFY}/${t}/json?poll=1&since=all`, { cache: 'no-store' });
      const msgs = (await r.text()).split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } })
        .filter(m => m && m.event === 'message');
      const link = msgs.length ? String(msgs[msgs.length - 1].message || '').trim() : '';
      if (/^https:\/\/[a-z0-9.-]+$/i.test(link)) return link;
    } catch {}
  }
  return null;
}

async function sha256hex(str) {
  if (window.crypto && crypto.subtle) {
    try {
      const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
      return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
    } catch {}
  }
  return sha256js(str);
}
// Tiny SHA-256 for pages where crypto.subtle is unavailable (plain http). Input is ASCII.
function sha256js(ascii) {
  const rr = (v, a) => (v >>> a) | (v << (32 - a));
  const maxWord = 2 ** 32, words = [], bitLen = ascii.length * 8;
  let hash = [], k = [], n = 0; const composite = {};
  for (let c = 2; n < 64; c++) {
    if (!composite[c]) {
      for (let i = 0; i < 313; i += c) composite[i] = c;
      hash[n] = (c ** 0.5 * maxWord) | 0; k[n++] = (c ** (1 / 3) * maxWord) | 0;
    }
  }
  hash = hash.slice(0, 8);
  ascii += '\x80';
  while (ascii.length % 64 - 56) ascii += '\x00';
  for (let i = 0; i < ascii.length; i++) words[i >> 2] |= ascii.charCodeAt(i) << ((3 - i) % 4) * 8;
  words[words.length] = (bitLen / maxWord) | 0;
  words[words.length] = bitLen;
  for (let j = 0; j < words.length;) {
    const w = words.slice(j, j += 16), old = hash;
    hash = hash.slice(0, 8);
    for (let i = 0; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2], a = hash[0], e = hash[4];
      const t1 = hash[7] + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + ((e & hash[5]) ^ (~e & hash[6])) + k[i]
        + (w[i] = i < 16 ? w[i] : (w[i - 16] + (rr(w15, 7) ^ rr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rr(w2, 17) ^ rr(w2, 19) ^ (w2 >>> 10))) | 0);
      const t2 = (rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
      hash = [(t1 + t2) | 0].concat(hash);
      hash[4] = (hash[4] + t1) | 0;
    }
    for (let i = 0; i < 8; i++) hash[i] = (hash[i] + old[i]) | 0;
  }
  let out = '';
  for (let i = 0; i < 8; i++) for (let j = 3; j + 1; j--) { const b = (hash[i] >> (j * 8)) & 255; out += (b < 16 ? '0' : '') + b.toString(16); }
  return out;
}

function onJSON(m) {
  switch (m.t) {
    case 'ok':
      S.token = m.token; save('nd_token', m.token);
      S.via = m.via || 'internet';
      if (m.direct) save('nd_direct', JSON.stringify(m.direct));
      if (S.base && S.via !== 'direct') save('nd_base', S.base);   // remember the internet/Wi‑Fi address, not the cable one
      if (S.via === 'direct' && IS_STATIC) toast('⚡ Direct connection – lowest lag');
      if (m.find) save('nd_find', m.find);
      pendingCode = null;
      S.paired = true; S.macName = m.name || 'Mac';
      S.displays = m.displays || 1; S.display = m.display || 0;
      if (!load('nd_quality')) S.quality = S.via === 'direct' ? 'high' : 'medium';
      showRemote();
      setStatus(S.gotFrame ? '' : `Connected to ${S.macName}. Waiting for screen…`);
      sendQuality();
      if (m.rtc && RTC_OK && S.h264) sendWS({ t: 'rtc_start' });   // try peer-to-peer video
      if (IS_IOS && !STANDALONE && location.protocol === 'https:') {
        history.replaceState(null, '', location.pathname + '#k=' +
          encodeURIComponent(JSON.stringify({ t: m.token, f: m.find, b: S.base })));
        setTimeout(() => toast('Now tap Share → Add to Home Screen. The icon opens already connected.'), 1500);
      }
      break;
    case 'err':
      if (m.reset) { S.token = null; save('nd_token', null); }
      S.paired = false; showPair(); pairMsg(m.m || 'Error');
      break;
    case 'rtc_offer': rtcOffer(m.sdp); break;
    case 'rtc_ice': if (pc && m.c) pc.addIceCandidate(m.c).catch(() => {}); break;
    case 'rtc_up': rtcUp = true; resetDecoder(); toast('⚡ Peer-to-peer video'); break;
    case 'rtc_down': rtcStop(); break;
    case 'displays': S.displays = m.n; S.display = m.i; if (m.n > 1) toast(`Showing display ${m.i + 1} of ${m.n}`); break;
    case 'status': if (!S.gotFrame) setStatus(m.m); else toast(m.m); break;
    case 'toast': toast(m.m); break;
    case 'clip': showClip(m.s); break;
  }
}

function showPair() { $('#pair').classList.remove('hidden'); $('#remote').classList.add('hidden'); }
function showRemote() { $('#pair').classList.add('hidden'); $('#remote').classList.remove('hidden'); pairMsg(''); }
function pairMsg(t) { $('#pairMsg').textContent = t; }
function setStatus(t) { statusEl.textContent = t || ''; statusEl.classList.toggle('hidden', !t); }

let toastTimer = 0;
function toast(t) {
  const el = $('#toast'); el.textContent = t; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
}

$('#pairBtn').onclick = () => {
  const code = normCode($('#code').value);
  const addr = $('#addr').value.trim();
  if (addr) {
    try {
      const u = new URL(/^https?:\/\//i.test(addr) ? addr : 'http://' + addr);
      if (u.protocol === 'http:' && !u.port) u.port = '8765';
      save('nd_base', u.origin);
    } catch { pairMsg('That address doesn’t look right. Example: 192.168.1.5'); return; }
  }
  if (code.length !== 8) { pairMsg('The code has 8 letters and numbers, like K7PM-2X9Q.'); return; }
  pairMsg('Finding your Mac…');
  if (S.ws && S.ws.readyState === 1 && !addr) send({ t: 'hello', name: deviceName(), code });
  else connect(code);
};
$('#code').addEventListener('input', e => {
  const v = normCode(e.target.value).slice(0, 8);
  e.target.value = v.length > 4 ? v.slice(0, 4) + '-' + v.slice(4) : v;
  if (v.length === 8) $('#pairBtn').click();
});
$('#code').addEventListener('touchstart', e => e.stopPropagation(), { passive: true });

/* ---------------- screen frames ---------------- */

let drawing = false, pendingBlob = null;
async function drawFrame(blob) {
  if (drawing) { pendingBlob = blob; return; }   // always draw the newest, skip stale ones
  drawing = true;
  try {
    const bmp = await createImageBitmap(blob);
    if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
    ctx.drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();
    if (!S.gotFrame) { S.gotFrame = true; setStatus(''); }
  } catch {}
  drawing = false;
  if (pendingBlob) { const b = pendingBlob; pendingBlob = null; drawFrame(b); }
}

function applyZoom() {
  if (S.zoom <= 1.02) { S.zoom = 1; S.panX = 0; S.panY = 0; }
  canvas.style.transform = `translate(${S.panX}px, ${S.panY}px) scale(${S.zoom})`;
}

/** Phone screen position -> 0..1 position on the Mac screen (works while zoomed). */
function norm(cx, cy) {
  const r = canvas.getBoundingClientRect();
  return { x: clamp((cx - r.left) / r.width, 0, 1), y: clamp((cy - r.top) / r.height, 0, 1) };
}

/* ---------------- batching (one message per animation frame) ---------------- */

const pend = { move: null, rel: { dx: 0, dy: 0 }, scroll: { dx: 0, dy: 0 } };
let raf = 0;
function schedule() { if (!raf) raf = requestAnimationFrame(flush); }
function flush() {
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
  if (pend.move) { send({ t: 'move', ...pend.move }); pend.move = null; }
  if (pend.rel.dx || pend.rel.dy) { send({ t: 'rel', dx: Math.round(pend.rel.dx), dy: Math.round(pend.rel.dy) }); pend.rel = { dx: 0, dy: 0 }; }
  if (pend.scroll.dx || pend.scroll.dy) { send({ t: 'scroll', dx: Math.round(pend.scroll.dx), dy: Math.round(pend.scroll.dy) }); pend.scroll = { dx: 0, dy: 0 }; }
}

/* ---------------- touch gestures ----------------
   Touch mode:    tap = click there · hold = right-click · drag = drag · 2 fingers = scroll · pinch = zoom
   Trackpad mode: slide = move cursor · tap = click · hold then slide = drag · 2-finger tap = right-click */

const T = { start: null, last: null, moved: false, dragging: false, handled: false, longTimer: 0, max: 0, two: null };

function twoInfo(ts) {
  const a = ts[0], b = ts[1];
  return { mx: (a.clientX + b.clientX) / 2, my: (a.clientY + b.clientY) / 2, d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1 };
}

stage.addEventListener('touchstart', e => {
  e.preventDefault(); closeSheet();
  const ts = e.touches;
  if (ts.length === 1) {
    T.max = 1; T.start = T.last = { x: ts[0].clientX, y: ts[0].clientY };
    T.moved = false; T.dragging = false; T.handled = false;
    clearTimeout(T.longTimer);
    T.longTimer = setTimeout(() => {
      if (T.moved || !T.start) return;
      T.handled = true; buzz();
      if (S.mode === 'touch') send({ t: 'click', b: 'right', ...norm(T.start.x, T.start.y) });
      else { flush(); send({ t: 'down' }); T.dragging = true; toast('Dragging – slide, then lift'); }
    }, 500);
  } else if (ts.length === 2) {
    T.max = 2; clearTimeout(T.longTimer);
    if (T.dragging) endDrag();
    const i = twoInfo(ts);
    T.two = { ...i, z0: S.zoom, px0: S.panX, py0: S.panY, lock: null, moved: false, time: Date.now(), lx: i.mx, ly: i.my };
  }
}, { passive: false });

stage.addEventListener('touchmove', e => {
  e.preventDefault();
  const ts = e.touches;
  if (ts.length === 1 && T.start && T.max === 1) {
    const p = { x: ts[0].clientX, y: ts[0].clientY };
    const dx = p.x - T.last.x, dy = p.y - T.last.y;
    if (!T.moved && Math.hypot(p.x - T.start.x, p.y - T.start.y) > 14) {
      T.moved = true;
      if (!T.handled) clearTimeout(T.longTimer);
      if (S.mode === 'touch' && !T.handled) { flush(); send({ t: 'down', ...norm(T.start.x, T.start.y) }); T.dragging = true; }
    }
    if (T.moved) {
      if (S.mode === 'touch') { if (T.dragging) { pend.move = norm(p.x, p.y); schedule(); } }
      else {
        const sp = Math.hypot(dx, dy), acc = 1.3 + Math.min(sp, 40) * 0.09;   // pointer acceleration
        pend.rel.dx += dx * acc; pend.rel.dy += dy * acc; schedule();
      }
    }
    T.last = p;
  } else if (ts.length === 2 && T.two) {
    const n = twoInfo(ts), o = T.two, ratio = n.d / o.d;
    if (!o.lock) {
      if (Math.abs(ratio - 1) > 0.12) o.lock = 'pinch';
      else if (Math.hypot(n.mx - o.mx, n.my - o.my) > 10) o.lock = 'scroll';
    }
    if (o.lock === 'pinch') {
      // keep the point between your fingers fixed while zooming
      const r = stage.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const vx = (o.mx - cx - o.px0) / o.z0, vy = (o.my - cy - o.py0) / o.z0;
      S.zoom = clamp(o.z0 * ratio, 1, 5);
      S.panX = n.mx - cx - S.zoom * vx; S.panY = n.my - cy - S.zoom * vy;
      applyZoom();
    } else if (o.lock === 'scroll') {
      pend.scroll.dx += (n.mx - o.lx) * 2; pend.scroll.dy += (n.my - o.ly) * 2; schedule();
    }
    o.lx = n.mx; o.ly = n.my;
    if (o.lock) o.moved = true;
  }
}, { passive: false });

function touchEnd(e) {
  e.preventDefault();
  const ts = e.touches;
  if (T.two && ts.length < 2) {
    const o = T.two; T.two = null; T.start = null;
    if (!o.moved && Date.now() - o.time < 300) {
      buzz();
      send(S.mode === 'touch' ? { t: 'click', b: 'right', ...norm(o.mx, o.my) } : { t: 'click', b: 'right' });
    }
    flush();
    if (ts.length === 0) T.max = 0;
    return;
  }
  if (ts.length === 0) {
    clearTimeout(T.longTimer);
    if (T.start && T.max === 1) {
      flush();
      if (T.dragging) endDrag();
      else if (!T.handled && !T.moved) {
        send(S.mode === 'touch' ? { t: 'click', b: 'left', ...norm(T.start.x, T.start.y) } : { t: 'click', b: 'left' });
      }
    }
    T.start = null; T.max = 0;
  }
}
stage.addEventListener('touchend', touchEnd, { passive: false });
stage.addEventListener('touchcancel', touchEnd, { passive: false });

function endDrag() {
  flush();
  send(S.mode === 'touch' && T.last ? { t: 'up', ...norm(T.last.x, T.last.y) } : { t: 'up' });
  T.dragging = false;
}

/* mouse support (for testing from a laptop browser) */
let mouseDown = false;
canvas.addEventListener('mousedown', e => {
  if (e.button === 2) { send({ t: 'click', b: 'right', ...norm(e.clientX, e.clientY) }); return; }
  flush(); send({ t: 'down', ...norm(e.clientX, e.clientY) }); mouseDown = true;
});
window.addEventListener('mousemove', e => {
  if (e.target !== canvas && !mouseDown) return;
  pend.move = norm(e.clientX, e.clientY); schedule();
});
window.addEventListener('mouseup', e => { if (!mouseDown) return; mouseDown = false; flush(); send({ t: 'up', ...norm(e.clientX, e.clientY) }); });
canvas.addEventListener('contextmenu', e => e.preventDefault());
stage.addEventListener('wheel', e => { e.preventDefault(); pend.scroll.dx -= e.deltaX; pend.scroll.dy -= e.deltaY; schedule(); }, { passive: false });

/* ---------------- keyboard ---------------- */
// We diff the hidden textarea instead of trusting key events, because phone keyboards
// (autocorrect, swipe typing, emoji, other languages) don't send reliable key events.
let kbPrev = ' ';
function resetKbd() { kbd.value = ' '; kbPrev = ' '; }
kbd.addEventListener('input', () => {
  const v = kbd.value;
  let i = 0;
  while (i < kbPrev.length && i < v.length && kbPrev[i] === v[i]) i++;
  const del = kbPrev.length - i, add = v.slice(i);
  for (let k = 0; k < del; k++) send({ t: 'key', k: 'backspace' });
  if (add) send({ t: 'text', s: add });
  kbPrev = v;
  if (v.length === 0 || v.length > 300) resetKbd();
});
kbd.addEventListener('keydown', e => {
  const map = { Enter: 'enter', Tab: 'tab', Escape: 'esc', ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
  if (map[e.key]) { e.preventDefault(); send({ t: 'key', k: map[e.key] }); }
});
kbd.addEventListener('blur', () => { $('[data-act="keyboard"]').classList.remove('on'); });

/* ---------------- toolbar & sheets ---------------- */

const K = (label, k, mods) => ({ label, msg: { t: 'key', k, mods } });
const SHEETS = {
  keys: () => [
    ['Shortcuts', [
      K('Copy', 'c', ['cmd']), K('Paste', 'v', ['cmd']), K('Cut', 'x', ['cmd']), K('Undo', 'z', ['cmd']),
      K('Select all', 'a', ['cmd']), K('Switch app', 'tab', ['cmd']), K('Close window', 'w', ['cmd']), K('Quit app', 'q', ['cmd']),
      K('New tab', 't', ['cmd']), K('Find', 'f', ['cmd']), K('Save', 's', ['cmd']), K('Refresh', 'r', ['cmd']),
      { label: 'Spotlight', msg: { t: 'action', a: 'spotlight' } }, { label: 'Mission Control', msg: { t: 'action', a: 'mission' } },
      K('Next space', 'right', ['ctrl']), K('Prev space', 'left', ['ctrl']),
    ]],
    ['Keys', [
      K('Esc', 'esc'), K('Tab', 'tab'), K('Enter', 'enter'), K('Delete', 'backspace'),
      K('←', 'left'), K('↑', 'up'), K('↓', 'down'), K('→', 'right'),
      K('Space', 'space'), K('Page ↑', 'pageup'), K('Page ↓', 'pagedown'), K('F11', 'f11'),
    ]],
  ],
  media: () => [
    ['Sound & music', [
      { label: 'Vol −', msg: { t: 'media', k: 'voldown' } }, { label: 'Mute', msg: { t: 'media', k: 'mute' } },
      { label: 'Vol +', msg: { t: 'media', k: 'volup' } }, { label: '⏯ Play', msg: { t: 'media', k: 'play' } },
      { label: '⏮ Prev', msg: { t: 'media', k: 'prev' } }, { label: '⏭ Next', msg: { t: 'media', k: 'next' } },
      { label: 'Bright −', msg: { t: 'media', k: 'brightdown' } }, { label: 'Bright +', msg: { t: 'media', k: 'brightup' } },
    ]],
  ],
  more: () => [
    ['Mac', [
      { label: '🔒 Lock Mac', msg: { t: 'action', a: 'lock' } },
      { label: '🌙 Screen off', msg: { t: 'action', a: 'sleepdisplay' } },
      { label: '📸 Screenshot', msg: { t: 'action', a: 'screenshot' } },
      { label: `🖥 Display ${S.display + 1}/${S.displays}`, fn: nextDisplay },
    ]],
    ['Share', [
      { label: '📤 Send files', fn: () => $('#filePick').click() },
      { label: '📋 Text → Mac', fn: sendClipboard },
      { label: '📥 Mac clipboard', msg: { t: 'clip_get' } },
      { label: '🔍 Reset zoom', fn: () => { S.zoom = 1; applyZoom(); } },
    ]],
    [`Picture quality · ${S.h264 ? 'HD video' : 'basic mode'} · ${rtcUp ? '⚡ peer-to-peer' : (S.via === 'direct' ? '⚡ direct' : 'via internet')}`, Object.entries(QUALITY).map(([k, q]) => ({ label: q.label, sel: S.quality === k, fn: () => setQuality(k) }))],
    ['App', [
      ...(IS_ANDROID && !IS_APP ? [{ label: '🤖 Android app', fn: () => { location.href = 'NearDesk.apk'; } }] : []),
      { label: '⛶ Full screen', fn: fullScreen },
      { label: '⏏ Forget Mac', fn: forget },
    ]],
  ],
};

function renderSheet(name) {
  sheet.innerHTML = '';
  for (const [title, items] of SHEETS[name]()) {
    const h = document.createElement('h3'); h.textContent = title; sheet.appendChild(h);
    const g = document.createElement('div'); g.className = 'grid';
    for (const it of items) {
      const b = document.createElement('button');
      b.textContent = it.label;
      if (it.sel) b.classList.add('sel');
      b.onclick = () => { buzz(); if (it.msg) send(it.msg); if (it.fn) it.fn(); };
      g.appendChild(b);
    }
    sheet.appendChild(g);
  }
}

function openSheet(name) {
  if (S.openSheet === name) return closeSheet();
  S.openSheet = name; renderSheet(name);
  sheet.style.bottom = bar.offsetHeight + 'px';
  sheet.classList.remove('hidden');
  document.querySelectorAll('#bar button').forEach(b => b.classList.toggle('on', b.dataset.act === name));
}
function closeSheet() {
  if (!S.openSheet) return;
  S.openSheet = null; sheet.classList.add('hidden');
  document.querySelectorAll('#bar button').forEach(b => { if (b.dataset.act !== 'mode') b.classList.remove('on'); });
}

function updateModeBtn() {
  const b = $('#modeBtn');
  b.querySelector('span').textContent = S.mode === 'touch' ? '☝︎' : '▭';
  b.querySelector('small').textContent = S.mode === 'touch' ? 'Touch' : 'Trackpad';
}

bar.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const act = b.dataset.act;
  if (act === 'keyboard') {
    closeSheet(); resetKbd(); kbd.focus(); b.classList.add('on');
  } else if (act === 'mode') {
    S.mode = S.mode === 'touch' ? 'trackpad' : 'touch'; save('nd_mode', S.mode); updateModeBtn();
    toast(S.mode === 'touch' ? 'Touch mode: tap exactly where you want to click' : 'Trackpad mode: slide to move the cursor, tap to click');
  } else openSheet(act);
});

function sendQuality() {
  const q = QUALITY[S.quality];
  send({ t: 'quality', w: q.w, fps: q.fps, q: q.q, vw: q.vw, br: q.br });
  waitKey = true;
}
function setQuality(k) { S.quality = k; save('nd_quality', k); sendQuality(); renderSheet('more'); toast(`Quality: ${QUALITY[k].label}`); }
function nextDisplay() {
  if (S.displays < 2) { toast('Your Mac has only one display'); return; }
  send({ t: 'display', i: (S.display + 1) % S.displays }); closeSheet();
}
function sendClipboard() {
  const s = prompt('Text to put on your Mac’s clipboard:');
  if (s) send({ t: 'clip_set', s });
}
function showClip(s) {
  S.openSheet = 'clip';
  sheet.innerHTML = '<h3>Mac clipboard</h3>';
  const ta = document.createElement('textarea'); ta.value = s || '(empty)'; ta.readOnly = true;
  const g = document.createElement('div'); g.className = 'grid';
  const copy = document.createElement('button'); copy.textContent = 'Copy';
  copy.onclick = () => { ta.select(); ta.setSelectionRange(0, 1e6); try { document.execCommand('copy'); toast('Copied to phone'); } catch {} };
  const close = document.createElement('button'); close.textContent = 'Close'; close.onclick = closeSheet;
  g.append(copy, close); sheet.append(ta, g);
  sheet.style.bottom = bar.offsetHeight + 'px';
  sheet.classList.remove('hidden');
}
function fullScreen() {
  const d = document.documentElement;
  if (d.requestFullscreen) d.requestFullscreen().catch(() => toast('Use Share → Add to Home Screen for full screen'));
  else toast('Use Share → Add to Home Screen for full screen');
}
function forget() {
  if (!confirm('Forget this Mac? You will need a new code to connect again.')) return;
  S.token = null; save('nd_token', null); save('nd_base', null); save('nd_find', null); S.paired = false;
  if (S.ws) { S.ws.onclose = null; S.ws.close(); S.ws = null; }
  closeSheet(); showPair(); connect();
}

/* file upload: phone -> Mac (~/Downloads/NearDesk) */
$('#filePick').addEventListener('change', async e => {
  const files = [...e.target.files]; e.target.value = '';
  closeSheet();
  for (const f of files) {
    await new Promise(res => {
      const x = new XMLHttpRequest();
      x.open('POST', `${S.base || ''}/upload?name=${encodeURIComponent(f.name)}`);
      x.setRequestHeader('X-Token', S.token || '');
      x.upload.onprogress = ev => { if (ev.lengthComputable) toast(`Sending ${f.name}: ${Math.round(ev.loaded / ev.total * 100)}%`); };
      x.onload = () => { toast(x.status === 200 ? `✓ ${f.name} saved to Downloads/NearDesk` : `Failed: ${x.responseText}`); res(); };
      x.onerror = () => { toast(`Failed to send ${f.name}`); res(); };
      x.send(f);
    });
  }
});

/* reconnect quickly when the phone wakes / app comes back */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.paired && (!S.ws || S.ws.readyState > 1)) connect();
});

/* ---------------- start ---------------- */
updateModeBtn();
// A QR link opened while the page is already open only changes the #part – reload to use it.
window.addEventListener('hashchange', () => { if (/code=|k=/.test(location.hash)) location.reload(); });

// Offline shell: lets the iPhone home-screen app open even after the Mac's link changes,
// then auto-find connects it to the new link.
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

// "Get the Android app" (Android browser) / "Add to Home Screen" tip (iPhone Safari)
if (IS_ANDROID && !IS_APP) {
  fetch('NearDesk.apk', { method: 'HEAD' }).then(r => { if (r.ok) $('#getApk').classList.remove('hidden'); }).catch(() => {});
}
if (IS_IOS && !STANDALONE) $('#iosTip').classList.remove('hidden');
if (IS_APP) $('#addrBox').classList.remove('hidden');

if (QR_CODE && IS_ANDROID && !IS_APP) {
  // Android browser after scanning the QR: offer the app (one tap, code passed along).
  // If the app isn't installed, Android downloads it instead.
  showPair();
  $('#code').value = QR_CODE.slice(0, 4) + '-' + QR_CODE.slice(4);
  const apk = new URL('NearDesk.apk', location.href).href;
  $('#openApp').href = `intent://pair?code=${QR_CODE}#Intent;scheme=neardesk;package=com.neardesk.app;` +
    `S.browser_fallback_url=${encodeURIComponent(apk)};end`;
  $('#openApp').classList.remove('hidden');
  $('#pairBtn').textContent = 'Use in browser instead';
  $('#pairBtn').classList.replace('primary', 'ghost');
} else if (QR_CODE) { showRemote(); setStatus('Pairing…'); connect(QR_CODE); }   // scanned the QR: pair instantly
else if (S.token) { showRemote(); setStatus('Connecting…'); connect(); }
else { showPair(); connect(); }
