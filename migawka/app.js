/* Migawka — zdalna migawka między telefonem a tabletem.
 *
 * Jak to działa:
 *  1. Dwa urządzenia dzielą jeden tajny kod (QR). Z kodu liczone są ich adresy
 *     na publicznym serwerze PeerJS, który służy tylko do odnalezienia się.
 *  2. Dalej wszystko idzie bezpośrednio między urządzeniami (WebRTC, szyfrowane):
 *     polecenia i pełne zdjęcia kanałem danych, podgląd osobnym połączeniem wideo.
 *  3. Jedno urządzenie ma rolę "cam" (aparat), drugie "remote" (pilot).
 */
(() => {
'use strict';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => { throw new Error('timeout'); })]);

/* ------------------------------------------------------------ pamięć */

const store = {
  get(k, d) { try { const v = localStorage.getItem('migawka.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('migawka.' + k, JSON.stringify(v)); } catch { /* tryb prywatny */ } },
};

const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'; // bez 0/O, 1/I/L, U
const CODE_LEN = 10;

function newCode() {
  let s = '';
  while (s.length < CODE_LEN) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) {
      if (b < 240 && s.length < CODE_LEN) s += ALPHABET[b % 30];
    }
  }
  return s;
}
const cleanCode = s => String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
const validCode = s => s.length === CODE_LEN && [...s].every(c => ALPHABET.includes(c));
const showCode = s => s.slice(0, 5) + ' ' + s.slice(5);

let pair = store.get('pair', null);          // {code, side:'a'|'b', paired}
if (!pair || !validCode(pair.code)) { pair = { code: newCode(), side: 'a', paired: false }; store.set('pair', pair); }

let token = store.get('token', null);        // pozwala odzyskać ten sam adres po odświeżeniu
if (!token) { token = newCode() + newCode(); store.set('token', token); }

let role = store.get('role', { r: null, rev: 0 });
let settings = Object.assign(
  { saveCam: true, saveRemote: false, full: true, sound: true, timer: 0, rev: 0 },
  store.get('settings', {}));

const myKind = Math.min(screen.width, screen.height) >= 600 ? 'tablet' : 'telefon';
let otherKind = store.get('otherKind', myKind === 'tablet' ? 'telefon' : 'tablet');

/* ------------------------------------------------------------ widoki */

let forceCode = false;

function show(view) {
  if (document.body.dataset.view === view) return;
  document.body.dataset.view = view;
  document.querySelector('meta[name=theme-color]').content = view === 'main' ? '#000000' : '#cfd2cf';
}

function showIdle() {                         // ekran, gdy nie ma połączenia
  if (document.body.dataset.view === 'main' && !forceCode) { renderMain(); return; }
  if ((pair.paired || pair.side === 'b') && !forceCode) {
    $('waitTitle').textContent = pair.paired ? 'Czekam na drugie urządzenie' : 'Łączę z drugim urządzeniem';
    $('waitLead').textContent = pair.paired ? 'Otwórz na nim Migawkę. Połączą się same.' : 'Zostaw na nim otwartą Migawkę z kodem.';
    $('showCode').hidden = pair.side !== 'a';
    show('wait');
  } else { renderPair(); show('pair'); }
}

function renderPair() {
  $('code').textContent = showCode(pair.code);
  const q = qrcode(0, 'M');
  q.addData(location.href.split('#')[0] + '#p=' + pair.code);
  q.make();
  const n = q.getModuleCount();
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
  $('qr').innerHTML = `<svg viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><path d="${d}"/></svg>`;
}

function net(text, bad) {
  document.querySelectorAll('[data-net]').forEach(e => { e.textContent = text; e.classList.toggle('bad', !!bad); });
}

let toastT;
function toast(text, ms = 3500) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { $('toast').hidden = true; }, ms);
}

/* ------------------------------------------------------------ łącze */

const PEER_OPTS = window.MIGAWKA_PEER || {};
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  ...peerjs.util.defaultConfig.iceServers.slice(1)] };

const link = { gen: 0, peer: null, conn: null, pending: null, ready: false, seen: 0, ids: null, restartT: 0, since: 0 };

async function derive(code) {
  const h = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('migawka1:' + s + ':' + code)))]
    .map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  const [ia, ib, pa, pb] = await Promise.all(['id-a', 'id-b', 'proof-a', 'proof-b'].map(h));
  return pair.side === 'a'
    ? { me: 'migawka-' + ia, other: 'migawka-' + ib, myProof: pa, otherProof: pb }
    : { me: 'migawka-' + ib, other: 'migawka-' + ia, myProof: pb, otherProof: pa };
}

async function startLink() {
  const gen = ++link.gen;
  clearTimeout(link.restartT); link.restartT = 0;
  if (link.peer) { const p = link.peer; link.peer = null; try { p.destroy(); } catch { /* już zamknięte */ } }
  link.conn = link.pending = null; link.ready = false; link.since = Date.now();

  const ids = await derive(pair.code);
  if (gen !== link.gen) return;
  link.ids = ids;
  if (!navigator.onLine) net('To urządzenie nie ma internetu. Włącz Wi-Fi albo dane komórkowe.', true);

  const peer = link.peer = new Peer(ids.me, { debug: 0, token, config: ICE, ...PEER_OPTS });
  const live = () => gen === link.gen;

  peer.on('open', () => {
    if (!live()) return;
    if (!link.ready) net(pair.paired ? 'Szukam drugiego urządzenia…' : 'Kod gotowy. Czekam na drugie urządzenie…');
    if (pair.side === 'b' && !link.ready) dial(gen);
  });
  peer.on('connection', c => { if (live() && pair.side === 'a') bind(c, gen); else c.close(); });
  peer.on('disconnected', () => {
    if (!live()) return;
    if (!link.ready) return restartLink(2000);
    setTimeout(() => { if (live() && link.ready && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 4000);
  });
  peer.on('error', e => {
    if (!live()) return;
    if (e.type === 'peer-unavailable') {
      const c = link.pending; link.pending = null;
      if (c) c.close();
      net(pair.paired ? 'Szukam drugiego urządzenia…' : 'Drugie urządzenie nie odpowiada. Sprawdź kod i czy Migawka jest na nim otwarta.');
      setTimeout(() => { if (live() && !link.ready) dial(gen); }, 2500);
      return;
    }
    if (link.ready) return;
    if (e.type === 'unavailable-id') net('Ten kod jest już używany przez inne urządzenie. Zamknij tam Migawkę albo sparuj od nowa.', true);
    else if (e.type === 'browser-incompatible') return net('Ta przeglądarka nie obsługuje połączeń między urządzeniami. Użyj Chrome.', true);
    else net('Nie mogę się połączyć z internetem. Próbuję dalej…', true);
    restartLink(4000);
  });
}

function restartLink(ms) {
  if (link.restartT) return;
  link.restartT = setTimeout(() => { link.restartT = 0; startLink(); }, ms);
}

function dial(gen) {
  if (gen !== link.gen || link.ready || link.pending || !link.peer || link.peer.disconnected) return;
  const c = link.peer.connect(link.ids.other, { serialization: 'raw', reliable: true });
  if (!c) return restartLink(1500);
  bind(c, gen);
  setTimeout(() => {                          // ani odmowy, ani połączenia — zaczynamy od zera
    if (gen === link.gen && !link.ready && link.pending === c) restartLink(0);
  }, 12000);
}

function bind(c, gen) {
  let authed = false;
  const live = () => gen === link.gen;
  link.pending = c;
  if (pair.side === 'a') setTimeout(() => { if (live() && link.pending === c) link.pending = null; }, 12000);
  const hello = () => raw(c, { t: 'hello', proof: link.ids.myProof, kind: myKind, role, settings });
  c.on('open', () => { if (live()) hello(); });
  c.on('data', d => {
    if (!live()) return;
    if (authed) { if (link.conn === c) { link.seen = Date.now(); onData(d); } return; }
    let m; try { m = JSON.parse(d); } catch { return c.close(); }
    if (m.t !== 'hello' || m.proof !== link.ids.otherProof) return c.close();
    authed = true;
    const old = link.conn;
    link.conn = c; link.pending = null; link.seen = Date.now();
    if (old && old !== c) try { old.close(); } catch { /* */ }
    onReady(m);
  });
  const gone = () => {
    if (!live()) return;
    if (link.conn === c) return lost();
    if (link.pending !== c) return;
    link.pending = null;
    if (pair.side === 'b') setTimeout(() => dial(gen), 2500);
  };
  c.on('close', gone);
  c.on('error', gone);
}

function raw(c, obj) { try { c.dataChannel.send(JSON.stringify(obj)); return true; } catch { return false; } }
const send = obj => link.ready && raw(link.conn, obj);

function onReady(m) {
  link.ready = true; forceCode = false;
  incoming = null;
  if (!pair.paired) { pair.paired = true; store.set('pair', pair); }
  otherKind = m.kind === 'tablet' ? 'tablet' : 'telefon'; store.set('otherKind', otherKind);
  net('');
  if ($('joinCode').value) $('joinCode').value = '';

  // nowszy wybór wygrywa; przy remisie decyduje strona "a"
  const wins = (theirs, mine) => theirs > mine || (theirs === mine && pair.side === 'b');
  if (m.settings && wins(m.settings.rev, settings.rev)) takeSettings(m.settings);
  if (m.role && m.role.r && wins(m.role.rev, role.rev)) saveRole(opposite(m.role.r), m.role.rev);

  if (role.r) applyRole(); else { renderPick(); show('pick'); }
  photos.forEach(p => { if (p.mine && !p.got) p.sent = false; });
  pump();
  keepAwake();
}

function lost() {
  link.ready = false; link.conn = null; incoming = null;
  closeVideo();
  countdownStop();
  showIdle();
  net('Połączenie przerwane. Łączę ponownie…');
  startLink();
}

setInterval(() => {
  if (link.ready) {
    send({ t: 'ping' });
    if (Date.now() - link.seen > 9000) lost();
  } else if (link.peer && !link.pending && !link.restartT && Date.now() - link.since > 45000 && !document.hidden) {
    startLink();                              // odśwież uśpione gniazdo po długim czekaniu
  }
}, 2000);

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  keepAwake();
  if (link.ready) { if (Date.now() - link.seen > 5000) setTimeout(() => { if (link.ready && Date.now() - link.seen > 5000) lost(); }, 1500); }
  else if (Date.now() - hiddenAt > 4000) startLink();
  if (role.r === 'cam' && document.body.dataset.view === 'main') {
    if (!cam.track || cam.track.readyState !== 'live' || cam.track.muted) openCamera();
  }
});
addEventListener('online', () => { if (!link.ready) startLink(); });
addEventListener('pagehide', () => { try { link.peer && link.peer.destroy(); } catch { /* */ } });
addEventListener('pageshow', e => { if (e.persisted) location.reload(); });

let wake = null;
async function keepAwake() {
  if (!('wakeLock' in navigator) || document.hidden || !link.ready) return;
  try { if (!wake || wake.released) wake = await navigator.wakeLock.request('screen'); } catch { /* oszczędzanie baterii */ }
}

/* ------------------------------------------------------------ wiadomości */

function onData(d) {
  if (typeof d !== 'string') return onChunk(d);
  let m; try { m = JSON.parse(d); } catch { return; }
  switch (m.t) {
    case 'role': if (m.rev > role.rev || (m.rev === role.rev && pair.side === 'b')) { saveRole(opposite(m.r), m.rev); applyRole(); } break;
    case 'set': if (m.s.rev > settings.rev || (m.s.rev === settings.rev && pair.side === 'b')) takeSettings(m.s); break;
    case 'cmd': if (role.r === 'cam') command(m.c, m.v); break;
    case 'cam': if (role.r === 'remote') { camState = m.s; renderMain(); } break;
    case 'count': if (role.r === 'remote') showCount(m.n, m.of); break;
    case 'busy': if (role.r === 'remote') { busy = m.v; renderMain(); } break;
    case 'shot': if (role.r === 'remote') blink(); break;
    case 'fail': toast(m.text); break;
    case 'photo': incoming = { ...m, parts: [], have: 0 }; progress(0); break;
    case 'got': { const p = photos.find(p => p.id === m.id); if (p) p.got = true; break; }
    case 'v-offer': case 'v-answer': case 'v-ice': onVideoSignal(m); break;
  }
}

/* ------------------------------------------------------------ role i ustawienia */

const opposite = r => r === 'cam' ? 'remote' : 'cam';
function saveRole(r, rev) { role = { r, rev }; store.set('role', role); }

function chooseRole(r) {
  if (!link.ready) return;
  saveRole(r, role.rev + 1);
  send({ t: 'role', r, rev: role.rev });
  applyRole();
}

function applyRole() {
  countdownStop();
  busy = false; camState = null;
  closeVideo();
  show('main');
  if (role.r === 'cam') {
    if (cam.track && cam.track.readyState === 'live') { cameraReady(); } else openCamera();
  } else {
    closeCamera();
    $('video').srcObject = null;
  }
  renderMain();
}

function takeSettings(s) { settings = { ...settings, ...s }; store.set('settings', settings); renderSettings(); }
function changeSetting(k, v) {
  settings = { ...settings, [k]: v, rev: settings.rev + 1 };
  store.set('settings', settings); renderSettings();
  send({ t: 'set', s: settings });
}
function renderSettings() {
  document.querySelectorAll('[data-set]').forEach(i => { i.checked = !!settings[i.dataset.set]; });
  document.querySelectorAll('#timer input').forEach(i => { i.checked = +i.value === +settings.timer; });
}

/* ------------------------------------------------------------ aparat */

const cam = { stream: null, track: null, facing: store.get('facing', 'environment'), err: null, noStill: false, opening: 0, torch: false, zoom: null, hasTorch: false };
let camState = null;                          // stan aparatu widziany przez pilota
let busy = false;

function closeCamera() {
  cam.opening++;
  if (cam.stream) cam.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
  cam.stream = cam.track = null; cam.torch = false; cam.hasTorch = false; cam.zoom = null;
}

async function openCamera() {
  closeCamera();
  const run = cam.opening;
  cam.err = null; cam.noStill = false;
  tellCam({ opening: true });
  renderMain();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return cameraFailed('Ta przeglądarka nie daje dostępu do aparatu. Otwórz stronę w Chrome przez https.');
  }
  const still = 'ImageCapture' in window;
  const size = { width: { ideal: still ? 1920 : 2560 }, height: { ideal: still ? 1440 : 1920 } };
  const base = { facingMode: { ideal: cam.facing }, ...size, frameRate: { ideal: 30 } };
  const tries = [{ ...base, zoom: true }, base, { facingMode: cam.facing }, true];
  let stream = null, err = null;
  for (const video of tries) {
    try { stream = await navigator.mediaDevices.getUserMedia({ video, audio: false }); break; } catch (e) {
      err = e;
      if (e.name === 'NotAllowedError' || e.name === 'SecurityError' || e.name === 'NotFoundError') break;
      if (e.name === 'NotReadableError' || e.name === 'AbortError') await sleep(500);
    }
    if (run !== cam.opening) return;
  }
  if (run !== cam.opening) { if (stream) stream.getTracks().forEach(t => t.stop()); return; }
  if (!stream) {
    const n = err && err.name;
    return cameraFailed(
      n === 'NotAllowedError' ? 'Brak zgody na aparat. Dotknij ikony obok adresu strony, wejdź w Uprawnienia i włącz Aparat.'
      : n === 'NotFoundError' ? 'Nie znajduję aparatu w tym urządzeniu.'
      : 'Aparat jest zajęty przez inną aplikację. Zamknij ją i spróbuj ponownie.');
  }
  cam.stream = stream; cam.track = stream.getVideoTracks()[0];
  const track = cam.track;
  track.onended = () => { if (track === cam.track && role.r === 'cam' && !document.hidden) openCamera(); };
  const f = track.getSettings && track.getSettings().facingMode;
  if (f === 'user' || f === 'environment') cam.facing = f;
  store.set('facing', cam.facing);
  cameraReady();

  await sleep(600);                           // możliwości obiektywu są znane dopiero po starcie strumienia
  if (track !== cam.track) return;
  try {
    const c = track.getCapabilities ? track.getCapabilities() : {};
    cam.hasTorch = !!c.torch;
    if (c.zoom && c.zoom.max > c.zoom.min) cam.zoom = { min: c.zoom.min, max: c.zoom.max, v: track.getSettings().zoom || c.zoom.min };
  } catch { /* brak danych o obiektywie */ }
  tellCam(); renderMain();
}

function cameraReady() {
  const v = $('video');
  v.srcObject = cam.stream; v.play().catch(() => {});
  tellCam(); sendVideo(); renderMain();
}

function cameraFailed(text) { cam.err = text; tellCam(); renderMain(); }

function tellCam(extra) {
  camState = { err: cam.err, live: !!cam.track, facing: cam.facing, torch: cam.hasTorch ? cam.torch : null, zoom: cam.zoom, ...extra };
  send({ t: 'cam', s: camState });
}

async function command(c, v) {
  if (c === 'shoot') return shoot();
  if (c === 'cancel') return countdownStop(true);
  if (c === 'retry') return openCamera();
  if (c === 'flip') { cam.facing = cam.facing === 'user' ? 'environment' : 'user'; return openCamera(); }
  if (!cam.track) return;
  if (c === 'torch') {
    try { await cam.track.applyConstraints({ advanced: [{ torch: !!v, ...(cam.zoom ? { zoom: cam.zoom.v } : {}) }] }); cam.torch = !!v; } catch { cam.torch = false; }
    tellCam(); renderMain();
  }
  if (c === 'zoom' && cam.zoom) {
    cam.zoom.v = Math.min(cam.zoom.max, Math.max(cam.zoom.min, +v || cam.zoom.min));
    if (cam.zooming) return;                  // pomiń wartości pośrednie, zostaw ostatnią
    cam.zooming = true;
    try {
      let done;
      do { done = cam.zoom.v; await cam.track.applyConstraints({ advanced: [{ zoom: done, ...(cam.torch ? { torch: true } : {}) }] }); } while (cam.zoom && cam.zoom.v !== done);
    } catch { /* obiektyw odmówił */ }
    cam.zooming = false;
    tellCam(); renderMain();
  }
}

/* --- samowyzwalacz i zdjęcie (zawsze po stronie aparatu) --- */

let counting = 0;

async function shoot() {
  if (counting) return countdownStop(true);
  if (busy || !cam.track) return;
  const total = +settings.timer || 0;
  if (total) {
    const run = counting = Date.now();
    for (let n = total; n > 0; n--) {
      showCount(n, total); send({ t: 'count', n, of: total });
      beep(n <= 3 ? 1320 : 880, .07);
      await sleep(1000);
      if (counting !== run) return;
    }
    counting = 0; showCount(0); send({ t: 'count', n: 0 });
  }
  setBusy(true);
  try {
    const blob = await takePicture();
    blink(); send({ t: 'shot' }); click();
    await addPhoto(blob, true);
  } catch (e) {
    const text = 'Zdjęcie się nie udało. Spróbuj jeszcze raz.';
    toast(text); send({ t: 'fail', text });
    if (role.r === 'cam' && (!cam.track || cam.track.readyState !== 'live')) openCamera();
  }
  setBusy(false);
}

function setBusy(v) { busy = v; send({ t: 'busy', v }); renderMain(); }

function countdownStop(tell) {
  if (counting && tell) send({ t: 'count', n: 0 });
  counting = 0; showCount(0);
}

async function takePicture() {
  const track = cam.track;
  if (settings.full && 'ImageCapture' in window && !cam.noStill) {
    const ic = new ImageCapture(track);
    try {
      const pc = await withTimeout(ic.getPhotoCapabilities(), 3000);
      const opt = {};
      if (pc.imageWidth && pc.imageWidth.max && pc.imageHeight && pc.imageHeight.max) { opt.imageWidth = pc.imageWidth.max; opt.imageHeight = pc.imageHeight.max; }
      const b = await withTimeout(ic.takePhoto(opt), 9000);
      if (b && b.size) return b;
    } catch { /* niektóre telefony odrzucają największy rozmiar */ }
    try {
      const b = await withTimeout(ic.takePhoto(), 6000);
      if (b && b.size) return b;
    } catch { /* zostaje klatka z podglądu */ }
    cam.noStill = true;
    const text = 'Ten aparat nie oddaje pełnej rozdzielczości w przeglądarce. Zapisuję klatkę z podglądu.';
    toast(text, 6000); send({ t: 'fail', text });
  }
  const v = $('video');
  if (!v.videoWidth || !cam.track || cam.track.readyState !== 'live') throw new Error('brak obrazu');
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  return new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('toBlob')), 'image/jpeg', .93));
}

/* --- dźwięk --- */

let ac = null;
addEventListener('pointerdown', () => {
  try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); if (ac.state === 'suspended') ac.resume(); } catch { /* */ }
}, { capture: true });

function beep(freq, len) {
  if (!settings.sound || !ac || ac.state !== 'running') return;
  const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime;
  o.frequency.value = freq; o.connect(g).connect(ac.destination);
  g.gain.setValueAtTime(.25, t); g.gain.exponentialRampToValueAtTime(.001, t + len);
  o.start(t); o.stop(t + len);
}
function click() {
  if (!settings.sound || !ac || ac.state !== 'running') return;
  const n = Math.floor(ac.sampleRate * .09), b = ac.createBuffer(1, n, ac.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < n; i++) { const t = i / n; d[i] = (Math.random() * 2 - 1) * (Math.exp(-t * 26) + .7 * (t > .45 ? Math.exp(-(t - .45) * 30) : 0)); }
  const s = ac.createBufferSource(), g = ac.createGain(); g.gain.value = .5;
  s.buffer = b; s.connect(g).connect(ac.destination); s.start();
}

/* ------------------------------------------------------------ podgląd na żywo */

let vid = null;                               // {pc, sid, queue}
let vidN = 0;

function closeVideo() { if (vid) { vid.pc.onicecandidate = vid.pc.ontrack = vid.pc.onconnectionstatechange = null; vid.pc.close(); vid = null; } }

function newVideo(sid) {
  closeVideo();
  const pc = new RTCPeerConnection(ICE);
  const me = vid = { pc, sid, queue: [], chain: Promise.resolve() };
  pc.onicecandidate = e => { if (e.candidate) send({ t: 'v-ice', sid, c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => {
    if (vid !== me) return;
    if (pc.connectionState === 'failed' && role.r === 'cam') setTimeout(() => { if (vid === me) sendVideo(); }, 800);
    renderMain();
  };
  return me;
}

async function sendVideo() {
  if (!link.ready || !cam.track) return;
  const me = newVideo(pair.side + (++vidN) + '-' + Date.now());
  const s = cam.track.getSettings ? cam.track.getSettings() : {};
  const long = Math.max(s.width || 0, s.height || 0) || 1920;
  try {
    me.pc.addTransceiver(cam.track, { direction: 'sendonly', streams: [cam.stream],
      sendEncodings: [{ maxBitrate: 5e6, scaleResolutionDownBy: Math.max(1, long / 1280) }] });
    await me.pc.setLocalDescription(await me.pc.createOffer());
    if (vid === me) send({ t: 'v-offer', sid: me.sid, sdp: me.pc.localDescription.sdp });
  } catch { if (vid === me) setTimeout(() => { if (vid === me) sendVideo(); }, 1500); }
}

function onVideoSignal(m) {
  if (m.t === 'v-offer') {
    if (role.r !== 'remote') return;
    const me = newVideo(m.sid);
    me.pc.ontrack = e => {
      const v = $('video');
      v.srcObject = e.streams[0] || new MediaStream([e.track]);
      v.play().catch(() => {});
    };
    me.chain = (async () => {
      await me.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      await me.pc.setLocalDescription(await me.pc.createAnswer());
      if (vid === me) send({ t: 'v-answer', sid: m.sid, sdp: me.pc.localDescription.sdp });
    })().catch(() => {});
    return;
  }
  const me = vid;
  if (!me || me.sid !== m.sid) return;
  me.chain = me.chain.then(async () => {
    if (m.t === 'v-answer') {
      await me.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
      me.answered = true;
      for (const c of me.queue.splice(0)) await me.pc.addIceCandidate(c);
    } else if (role.r === 'cam' && !me.answered) me.queue.push(m.c);
    else await me.pc.addIceCandidate(m.c);
  }).catch(() => {});
}

/* ------------------------------------------------------------ zdjęcia */

const photos = [];                            // {id, name, blob, url, thumb, w, h, mine, sent, got}
let incoming = null, pumping = false, shown = null;

const two = n => String(n).padStart(2, '0');
function photoName(type) {
  const d = new Date();
  const base = `Migawka_${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
  const n = photos.filter(p => p.name.startsWith(base)).length;
  return base + (n ? '_' + (n + 1) : '') + (/png/.test(type) ? '.png' : /webp/.test(type) ? '.webp' : '.jpg');
}

async function addPhoto(blob, mine, meta) {
  const p = { id: meta ? meta.id : newCode(), name: meta ? meta.name : photoName(blob.type), blob, url: URL.createObjectURL(blob), mine, sent: false, got: false, w: 0, h: 0, thumb: '' };
  try {
    const img = new Image(); img.src = p.url; await img.decode();
    p.w = img.naturalWidth; p.h = img.naturalHeight;
    const k = 200 / Math.min(p.w, p.h), c = document.createElement('canvas');
    c.width = Math.round(p.w * k); c.height = Math.round(p.h * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    p.thumb = c.toDataURL('image/jpeg', .8);
  } catch { p.thumb = p.url; }
  photos.push(p);
  if (mine ? settings.saveCam : settings.saveRemote) savePhoto(p);
  if (mine) pump();
  renderMain();
  if ($('gal').open) renderGal();
  return p;
}

function savePhoto(p) {
  const a = document.createElement('a');
  a.href = p.url; a.download = p.name;
  document.body.append(a); a.click(); a.remove();
}

const CHUNK = 64 * 1024;
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const p = photos.find(p => p.mine && !p.sent), c = link.conn;
      if (!p || !link.ready) break;
      p.sent = true;
      raw(c, { t: 'photo', id: p.id, name: p.name, type: p.blob.type, size: p.blob.size });
      for (let o = 0; o < p.blob.size && link.conn === c; o += CHUNK) {
        const buf = await p.blob.slice(o, o + CHUNK).arrayBuffer();
        while (link.conn === c && c.dataChannel.bufferedAmount > 512 * 1024) await sleep(15);
        if (link.conn !== c) break;
        c.dataChannel.send(buf);
      }
    }
  } catch { /* zerwane w trakcie: onReady wyśle jeszcze raz */ }
  pumping = false;
}

async function onChunk(buf) {
  const m = incoming;
  if (!m) return;
  m.parts.push(buf); m.have += buf.byteLength;
  if (m.have < m.size) return progress(m.have / m.size * 100);
  incoming = null; progress(null);
  const known = photos.some(p => p.id === m.id);
  if (!known) await addPhoto(new Blob(m.parts, { type: m.type || 'image/jpeg' }), false, m);
  send({ t: 'got', id: m.id });
}

function progress(v) { $('thumb').style.setProperty('--p', v == null ? 0 : Math.max(4, v)); }

/* --- galeria --- */

const bytes = n => n > 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' MB' : Math.round(n / 1e3) + ' kB';

function renderGal() {
  if (!shown) shown = photos[photos.length - 1];
  $('galImg').src = shown.url;
  $('galInfo').textContent = `${shown.w} × ${shown.h}, ${bytes(shown.blob.size)}`;
  $('galStrip').replaceChildren(...photos.map((p, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.style.backgroundImage = `url(${p.thumb})`;
    b.setAttribute('aria-label', 'Zdjęcie ' + (i + 1)); b.setAttribute('aria-current', p === shown);
    b.onclick = () => { shown = p; renderGal(); };
    return b;
  }));
  const cur = $('galStrip').querySelector('[aria-current=true]');
  if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const file = new File([shown.blob], shown.name, { type: shown.blob.type });
  $('galShare').hidden = !(navigator.canShare && navigator.canShare({ files: [file] }));
}

/* ------------------------------------------------------------ ekran główny */

const DO = { telefon: 'Telefon', tablet: 'Tablet' };
const bothSame = () => myKind === otherKind;

function renderPick() {
  const o = bothSame() ? 'Drugie urządzenie' : DO[otherKind];
  document.querySelector('[data-other-remote]').textContent = o + ' będzie pilotem';
  document.querySelector('[data-other-cam]').textContent = o + ' zrobi zdjęcie';
}

function renderMain() {
  const isCam = role.r === 'cam', s = camState || {}, on = link.ready;
  const v = $('video');
  const other = bothSame() ? 'drugie urządzenie' : otherKind;
  $('who').textContent = !on ? 'Brak połączenia' : isCam ? `Aparat. Steruje ${other}` : `Pilot. Zdjęcia robi ${other}`;
  v.classList.toggle('mirror', isCam && cam.facing === 'user');
  v.classList.toggle('stale', !on);

  let text = '', btn = '', act = null;
  if (!on) text = 'Łączę ponownie. Sprawdź, czy Migawka jest otwarta na drugim urządzeniu.';
  else if (s.err) { text = isCam ? s.err : `Aparat nie działa (${other}): ${s.err}`; btn = 'Spróbuj ponownie'; act = () => isCam ? openCamera() : send({ t: 'cmd', c: 'retry' }); }
  else if (isCam && !cam.track) text = 'Uruchamiam aparat. Jeśli pojawi się pytanie, zezwól na dostęp.';
  else if (!isCam && !s.live) text = `Czekam na obraz. Jeśli ${other} pyta o aparat, zezwól na dostęp.`;
  else if (!isCam && !v.videoWidth) text = 'Łączę obraz…';
  $('msg').hidden = !text; $('msgText').textContent = text;
  $('msgBtn').hidden = !btn; $('msgBtn').textContent = btn; $('msgBtn').onclick = act;

  const ready = on && !!s.live && !s.err;
  $('shutter').disabled = !ready || busy;
  $('shutter').classList.toggle('busy', busy);
  $('flip').disabled = !on || busy; $('swap').disabled = !on || busy;
  $('torch').hidden = s.torch == null; $('torch').setAttribute('aria-pressed', !!s.torch); $('torch').disabled = !ready;

  $('zoomBox').hidden = !(ready && s.zoom);
  if (s.zoom && !zoomHeld) $('zoom').value = Math.log(s.zoom.v / s.zoom.min) / Math.log(s.zoom.max / s.zoom.min);
  if (s.zoom) zoomText(s.zoom.v);

  const last = photos[photos.length - 1];
  $('thumb').style.backgroundImage = last ? `url(${last.thumb})` : '';
  $('thumb').disabled = !last; $('thumbN').textContent = photos.length;
}

let zoomHeld = false;
function zoomText(v) {
  const unit = camState && camState.zoom && camState.zoom.min >= 50 ? 100 : 1; // część telefonów liczy w procentach
  $('zoomOut').textContent = (v / unit).toFixed(1).replace('.', ',') + '×';
}

function showCount(n, of) {
  $('count').hidden = !n; $('count').textContent = n || '';
  $('ringFill').style.strokeDasharray = n ? `${(of - n + 1) / of * 100} 100` : '0 100';
  $('shutter').setAttribute('aria-label', n ? 'Przerwij odliczanie' : 'Zrób zdjęcie');
}

function blink() { const b = $('blink'); b.classList.remove('on'); void b.offsetWidth; b.classList.add('on'); }

/* ------------------------------------------------------------ zdarzenia */

function joinWith(code) {
  if (code === pair.code) {
    if (pair.side === 'b') return startLink();
    $('joinErr').textContent = 'To kod tego urządzenia. Wpisz kod z drugiego.'; return;
  }
  pair = { code, side: 'b', paired: false }; store.set('pair', pair);
  saveRole(null, 0);
  $('joinErr').textContent = '';
  net('Łączę…');
  forceCode = false;
  startLink(); showIdle();
}

function unpair() {
  if (!confirm('Rozłączyć urządzenia? Trzeba będzie zeskanować nowy kod.')) return;
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  closeVideo(); closeCamera();
  pair = { code: newCode(), side: 'a', paired: false }; store.set('pair', pair);
  saveRole(null, 0);
  forceCode = true; net('');
  startLink(); showIdle();
}

$('join').addEventListener('submit', e => {
  e.preventDefault();
  const code = cleanCode($('joinCode').value);
  if (!validCode(code)) { $('joinErr').textContent = 'Kod ma 10 znaków: cyfry i litery, bez 0, 1, I, L, O i U.'; return; }
  $('joinCode').blur(); joinWith(code);
});
$('joinCode').addEventListener('input', () => { $('joinErr').textContent = ''; });

document.querySelectorAll('[data-role]').forEach(b => b.addEventListener('click', () => chooseRole(b.dataset.role)));
document.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => {
  if (b.dataset.act === 'unpair') unpair();
  if (b.dataset.act === 'showcode') { forceCode = true; showIdle(); }
  if (b.dataset.act === 'settings') { renderSettings(); $('set').showModal(); }
}));
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
$('set').addEventListener('click', e => { if (e.target === $('set')) $('set').close(); });

document.querySelectorAll('[data-set]').forEach(i => i.addEventListener('change', () => changeSetting(i.dataset.set, i.checked)));
document.querySelectorAll('#timer input').forEach(i => i.addEventListener('change', () => changeSetting('timer', +i.value)));

const order = (c, v) => { if (role.r === 'cam') command(c, v); else send({ t: 'cmd', c, v }); };
$('shutter').addEventListener('click', () => { if (navigator.vibrate) navigator.vibrate(20); order('shoot'); });
$('flip').addEventListener('click', () => order('flip'));
$('torch').addEventListener('click', () => order('torch', $('torch').getAttribute('aria-pressed') !== 'true'));
$('swap').addEventListener('click', () => chooseRole(opposite(role.r)));
$('zoom').addEventListener('input', () => {
  const z = camState && camState.zoom; if (!z) return;
  zoomHeld = true;
  const v = z.min * Math.pow(z.max / z.min, +$('zoom').value);
  zoomText(v); order('zoom', v);
});
$('zoom').addEventListener('change', () => { setTimeout(() => { zoomHeld = false; }, 400); });
$('video').addEventListener('resize', renderMain);
$('video').addEventListener('loadedmetadata', renderMain);

$('thumb').addEventListener('click', () => { shown = photos[photos.length - 1]; renderGal(); $('gal').showModal(); });
$('galSave').addEventListener('click', () => { savePhoto(shown); toast('Zapisane w folderze Pobrane'); });
$('galShare').addEventListener('click', () => navigator.share({ files: [new File([shown.blob], shown.name, { type: shown.blob.type })] }).catch(() => {}));

/* ------------------------------------------------------------ start */

function fromHash() {
  const m = /[#&]p=([0-9A-Za-z]+)/.exec(location.hash);
  if (!m) return false;
  history.replaceState(null, '', location.pathname + location.search);
  const code = cleanCode(m[1]);
  if (!validCode(code) || code === pair.code) return false;
  joinWith(code);
  return true;
}
addEventListener('hashchange', () => { if (fromHash()) { closeVideo(); closeCamera(); show('start'); showIdle(); } });

renderSettings();
if (!window.isSecureContext) {
  renderPair(); show('pair'); net('Ta strona musi być otwarta przez https, inaczej aparat nie zadziała.', true);
} else {
  const joined = fromHash();
  showIdle();
  if (!joined) startLink();
}
})();
