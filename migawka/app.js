/* Migawka — zdalna migawka między telefonem a tabletem.
 *
 * Jak to działa:
 *  1. Dwa urządzenia dzielą jeden tajny kod (QR). Z kodu liczone są ich adresy
 *     na publicznym serwerze PeerJS, który służy tylko do odnalezienia się.
 *     Gdy połączenie bezpośrednie się nie udaje, relay.js przenosi te same wiadomości
 *     przez publiczne serwery MQTT, zaszyfrowane kluczem z kodu (AES-GCM).
 *  2. Dalej wszystko idzie bezpośrednio między urządzeniami (WebRTC, szyfrowane):
 *     polecenia i pliki kanałem danych, podgląd osobnym połączeniem wideo.
 *     Gdy wideo nie rusza, podgląd idzie kanałem danych jako kolejne zdjęcia JPEG.
 *  3. Jedno urządzenie ma rolę "cam" (aparat), drugie "remote" (pilot).
 */
(() => {
'use strict';

const V = 5;                                  // wersja protokołu; oba urządzenia muszą mieć tę samą
const BUILD = 6;                              // numer wydania, tylko do opisu stanu
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => { throw new Error('timeout'); })]);

/* ------------------------------------------------------------ pamięć */

const store = {
  get(k, d) { try { const v = localStorage.getItem('migawka3.' + k) ?? localStorage.getItem('migawka.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('migawka3.' + k, JSON.stringify(v)); } catch { /* tryb prywatny */ } },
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
if (!pair || !validCode(pair.code)) pair = { code: newCode(), side: 'a', paired: false };
store.set('pair', pair);

let role = store.get('role', { r: null, rev: 0 });
let settings = Object.assign(
  { saveCam: true, saveRemote: false, full: true, sound: true, mic: true, timer: 0, mode: 'photo', fps: 30, rev: 0 },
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

/* ------------------------------------------------------------ jedna aktywna karta */

/* Każde zeskanowanie kodu otwiera nową kartę. Działa zawsze najnowsza,
 * starsze puszczają aparat i połączenie, żeby jej nie przeszkadzać. */
const page = newCode();
let dormant = false;
const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('migawka3') : null;
if (tabs) {
  tabs.onmessage = e => { if (e.data && e.data.page && e.data.page !== page) sleepTab(); };
  tabs.postMessage({ page });
}
function sleepTab() {
  if (dormant) return;
  dormant = true;
  link.gen++; clearTimeout(link.restartT);
  link.ready = false; link.conn = null;
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  frames(false); countdownStop(); closeVideo(); closeCamera();
  if (link.peer) { try { link.peer.destroy(); } catch { /* */ } link.peer = null; }
  relayStop();
  show('dormant');
}

/* ------------------------------------------------------------ łącze */

/* Strona "a" (ta, która pokazała kod) czeka pod jednym z kilku adresów, strona "b"
 * dzwoni pod wszystkie. Gdy adres trzyma jeszcze stare, martwe połączenie, "a" bierze
 * następny, zamiast czekać, aż serwer je zwolni. "b" ma za każdym razem nowy adres. */
const PEER_OPTS = window.MIGAWKA_PEER || {};
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] };
const SLOTS = 4;

const link = { gen: 0, peer: null, conn: null, tries: new Map(), ready: false, seen: 0, ids: null, restartT: 0, since: 0, slot: 0, server: false, rounds: 0, answered: false, waitFrom: Date.now() };

async function derive(code) {
  const te = new TextEncoder(), sub = crypto.subtle;
  let m = store.get('master', null);
  if (!m || m.code !== code) {                // raz na kod; celowo wolne, żeby kodu nie dało się zgadywać hurtem
    const k = await sub.importKey('raw', te.encode(code), 'PBKDF2', false, ['deriveBits']);
    const bits = await sub.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode('migawka5'), iterations: 300000 }, k, 256);
    m = { code, bits: [...new Uint8Array(bits)] };
    store.set('master', m);
  }
  const hk = await sub.importKey('raw', new Uint8Array(m.bits), 'HKDF', false, ['deriveBits']);
  const get = async (info, n) => new Uint8Array(await sub.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te.encode(info) }, hk, n * 8));
  const hex = u => [...u].map(b => b.toString(16).padStart(2, '0')).join('');
  const [id, topic, pa, pb, key] = await Promise.all([get('id', 16), get('topic', 16), get('proof-a', 16), get('proof-b', 16), get('key', 32)]);
  const a = pair.side === 'a';
  return { base: 'migawka-' + hex(id), topic: 'migawka/' + hex(topic), myProof: hex(a ? pa : pb), otherProof: hex(a ? pb : pa),
    key: await sub.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']) };
}

async function startLink() {
  if (dormant) return;
  const gen = ++link.gen;
  clearTimeout(link.restartT); link.restartT = 0;
  if (link.peer) { const p = link.peer; link.peer = null; try { p.destroy(); } catch { /* już zamknięte */ } }
  link.conn = null; link.tries.clear(); link.ready = link.server = false; link.since = Date.now();

  const ids = await derive(pair.code);
  if (gen !== link.gen) return;
  link.ids = ids;
  relayStart(ids);
  if (!navigator.onLine) net('To urządzenie nie ma internetu. Włącz Wi-Fi albo dane komórkowe.', true);

  const me = pair.side === 'a' ? `${ids.base}-${link.slot}` : `${ids.base}-b-${newCode()}`;
  const peer = link.peer = new Peer(me, { debug: 0, config: ICE, ...PEER_OPTS });
  const live = () => gen === link.gen;
  setTimeout(() => { if (live() && !link.server && !link.ready) { nextSlot(); restartLink(0); } }, 8000); // serwer milczy

  peer.on('open', () => {
    if (!live()) return;
    link.server = true;
    if (!link.ready) waitingText();
    if (pair.side === 'b') dialAll(gen);
  });
  peer.on('connection', c => { if (live() && pair.side === 'a') bind(c, gen); else c.close(); });
  peer.on('disconnected', () => {
    if (!live()) return;
    link.server = false;
    if (!link.ready) return restartLink(1500);
    setTimeout(() => { if (live() && link.ready && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 4000);
  });
  peer.on('error', e => {
    if (!live()) return;
    if (e.type === 'peer-unavailable') {      // pod tym adresem nikogo nie ma
      for (const c of [...link.tries.keys()]) if (String(e.message).includes(c.peer)) { link.tries.delete(c); c.close(); }
      return;
    }
    if (link.ready) return;
    if (e.type === 'unavailable-id') { nextSlot(); return restartLink(200); }
    if (e.type === 'browser-incompatible') return net('Ta przeglądarka nie obsługuje połączeń między urządzeniami. Użyj Chrome.', true);
    net('Nie mogę się połączyć z internetem. Próbuję dalej…', true);
    restartLink(3000);
  });
}

/* Niektóre przeglądarki (Brave) ukrywają adres urządzenia w sieci domowej.
 * Bez niego dwa urządzenia nie połączą się wprost, więc sprawdzamy to od razu. */
let reach = 'nieznane';                       // 'lokalny' | 'ukryty' | 'brak'
async function checkReach() {
  if (dormant || link.ready) return;
  let host = false, pub = false;
  try {
    const pc = new RTCPeerConnection(ICE);
    pc.createDataChannel('x');
    const done = new Promise(ok => {
      pc.onicecandidate = e => {
        if (!e.candidate) return ok();
        const c = e.candidate.candidate;
        if (/ typ host/.test(c) && / udp /i.test(c)) { host = true; ok(); }
        if (/ typ srflx/.test(c)) pub = true;
      };
    });
    await pc.setLocalDescription(await pc.createOffer());
    await Promise.race([done, sleep(3500)]);
    pc.onicecandidate = null; pc.close();
  } catch { /* WebRTC wyłączone */ }
  reach = host ? 'lokalny' : pub ? 'ukryty' : 'brak';
  renderReach();
}
function renderReach() {
  const bad = reach === 'ukryty' || reach === 'brak', brave = !!navigator.brave;
  document.querySelectorAll('[data-fix]').forEach(box => {
    box.hidden = !bad;
    box.querySelector('[data-brave]').hidden = !brave;
    box.querySelector('[data-fixtitle]').textContent = (brave ? 'Brave' : 'Ta przeglądarka') + ' ukrywa to urządzenie w sieci domowej, dlatego połączenie może się nie udać.';
    const a = box.querySelector('[data-chrome]');
    a.hidden = !/Android/.test(navigator.userAgent);
    // przy dzwoniącym urządzeniu przenosimy też kod, żeby nie skanować od nowa
    a.href = `intent://${location.host}${location.pathname}${pair.side === 'b' ? '#p=' + pair.code : ''}#Intent;scheme=https;package=com.android.chrome;end`;
  });
}

function nextSlot() { link.slot = (link.slot + 1) % SLOTS; }

function waitingText() {
  net(pair.paired ? 'Szukam drugiego urządzenia…' : pair.side === 'a' ? 'Kod gotowy. Czekam na drugie urządzenie…' : 'Łączę…');
}

function restartLink(ms) {
  if (link.restartT || dormant) return;
  link.restartT = setTimeout(() => { link.restartT = 0; startLink(); }, ms);
}

function dialAll(gen) {
  if (gen !== link.gen || (link.ready && !link.conn.relay) || !link.peer || link.peer.disconnected || link.peer.destroyed) return;
  clearTimeout(link.dialT);
  // połączeni przez internet: co jakiś czas próbujemy przejść na bezpośrednie, ale nie w trakcie nagrania
  link.dialT = setTimeout(() => dialAll(gen), link.ready ? 25000 : 4000);
  if (rec || recState || counting || busy) return;
  link.rounds++;
  const busyIds = new Set([...link.tries.keys()].map(c => c.peer));
  for (let i = 0; i < SLOTS; i++) {
    const id = `${link.ids.base}-${i}`;
    if (busyIds.has(id)) continue;
    const c = link.peer.connect(id, { serialization: 'raw', reliable: true });
    if (c) bind(c, gen);
  }
}

function bind(c, gen) {
  let authed = false;
  const live = () => gen === link.gen;
  link.tries.set(c, Date.now());
  const drop = () => { link.tries.delete(c); c.close(); };
  const waiting = () => live() && link.tries.has(c);
  const answered = () => c.peerConnection && c.peerConnection.remoteDescription;
  setTimeout(() => { if (waiting() && !answered()) drop(); }, 3500);  // nikt nie odebrał, dzwonimy jeszcze raz
  setTimeout(() => {
    if (!waiting()) return;
    if (!authed) {                            // odebrał, a mimo to nie ma połączenia
      link.answered = true;
      explain(c.peerConnection).then(t => { link.why = t; }).finally(drop);
    } else drop();
  }, 15000);
  const hello = () => raw(c, { t: 'hello', v: V, page, proof: link.ids.myProof, kind: myKind, role, settings });
  c.on('open', () => { if (live()) hello(); });
  c.on('data', d => {
    if (!live()) return;
    if (authed) { if (link.conn === c) { link.seen = Date.now(); onData(d); } return; }
    let m; try { m = JSON.parse(d); } catch { return c.close(); }
    if (m.t !== 'hello' || m.proof !== link.ids.otherProof) return c.close();
    if ((m.v || 1) !== V) {
      const older = (m.v || 1) < V;
      net(older ? 'Na drugim urządzeniu jest starsza wersja. Odśwież tam stronę.' : 'Jest nowsza wersja. Odśwież tę stronę.', true);
      if (document.body.dataset.view === 'main') toast(older ? 'Odśwież stronę na drugim urządzeniu' : 'Odśwież tę stronę', 6000);
      setTimeout(() => c.close(), 300);
      return;
    }
    if (link.ready && link.conn && !link.conn.relay && link.conn !== c && Date.now() - link.seen < 3000 && m.page === link.otherPage) { link.tries.delete(c); return c.close(); } // drugi raz to samo
    authed = true; link.otherPage = m.page;
    const old = link.conn;
    link.conn = c; link.tries.delete(c); link.seen = Date.now();
    if (old && old !== c) try { old.close(); } catch { /* */ }
    for (const x of link.tries.keys()) x.close();
    link.tries.clear();
    onReady(m);
  });
  const gone = () => {
    if (!live()) return;
    if (link.conn === c) return lost(true);
    link.tries.delete(c);
  };
  c.on('close', gone);
  c.on('error', gone);
}

// co wiadomo o nieudanym połączeniu: rodzaje adresów po obu stronach i stan prób
async function explain(pc) {
  try {
    const kind = a => !a ? 'ukryty' : /\.local$/.test(a) ? 'nazwa' : /:/.test(a) ? 'ip6' : /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) ? 'lan' : 'pub';
    const st = await withTimeout(pc.getStats(), 1500), mine = new Set(), theirs = new Set(), pairs = {};
    st.forEach(x => {
      if (x.type === 'local-candidate') mine.add(kind(x.address));
      if (x.type === 'remote-candidate') theirs.add(kind(x.address));
      if (x.type === 'candidate-pair') pairs[x.state] = (pairs[x.state] || 0) + 1;
    });
    return `ja ${[...mine].join('+') || '-'}, on ${[...theirs].join('+') || '-'}, pary ${Object.entries(pairs).map(([k, n]) => k + ' ' + n).join(' ') || '-'}`;
  } catch { return '?'; }
}

let lan = '?';                                // zgoda Chrome na sieć lokalną
async function checkLan() {
  for (const name of ['local-network', 'local-network-access']) {
    try { lan = (await navigator.permissions.query({ name })).state; return; } catch { /* starsza przeglądarka */ }
  }
  lan = 'brak';
}

function raw(c, obj) { try { c.dataChannel.send(JSON.stringify(obj)); return true; } catch { return false; } }
const send = obj => link.ready && raw(link.conn, obj);

function onReady(m) {
  link.ready = true; link.readyAt = Date.now(); forceCode = false; link.answered = false; link.rounds = 0;
  incoming = null;
  if (!pair.paired) { pair.paired = true; store.set('pair', pair); }
  otherKind = m.kind === 'tablet' ? 'tablet' : 'telefon'; store.set('otherKind', otherKind);
  net('');
  store.set('viaRelay', !!link.conn.relay);
  if (!link.conn.relay) items.forEach(p => { if (p.mine && p.kind === 'photo' && !p.got) p.want = true; });
  if ($('joinCode').value) $('joinCode').value = '';

  // nowszy wybór wygrywa; przy remisie decyduje strona "a"
  const wins = (theirs, mine) => theirs > mine || (theirs === mine && pair.side === 'b');
  if (m.settings && wins(m.settings.rev, settings.rev)) takeSettings(m.settings);
  if (m.role && m.role.r && wins(m.role.rev, role.rev)) saveRole(opposite(m.role.r), m.role.rev);

  if (role.r) applyRole(); else { renderPick(); show('pick'); }
  items.forEach(p => { if (p.mine) { announce(p); if (p.want && !p.got) p.sent = false; } });
  if (rec) tellRec();
  pump();
  keepAwake();
}

function lost(clean) {
  link.ready = false; link.conn = null; incoming = null; link.waitFrom = Date.now();
  closeVideo();
  countdownStop();
  if (role.r === 'remote') recState = null;
  showIdle();
  net('Połączenie przerwane. Łączę ponownie…');
  const p = link.peer;
  if (clean && p && !p.disconnected && !p.destroyed) { // druga strona się rozłączyła, serwer nadal nas słyszy
    link.since = Date.now();
    if (pair.side === 'b') dialAll(link.gen);
  } else startLink();
}

setInterval(() => {
  if (link.ready) {
    send({ t: 'ping' });
    if (Date.now() - link.seen > 9000) lost();
  } else if (!dormant && !document.hidden) {
    if (link.peer && !link.tries.size && !link.restartT && Date.now() - link.since > 40000) startLink(); // odśwież gniazdo po długim czekaniu
    waitInfo();
  }
  relayTick();
}, 2000);

// po kilkunastu sekundach mówimy, co konkretnie nie działa
function waitInfo() {
  const s = Math.round((Date.now() - link.waitFrom) / 1000);
  const text = s < 14 ? '' : `wersja ${BUILD}, adres: ${reach}, ${pair.side === 'a' ? 'czeka' : 'dzwoni'}, serwer: ${link.server ? 'jest' : 'brak'}, próby: ${link.rounds}, odpowiedź: ${link.answered ? 'jest' : 'brak'}, pośrednicy: ${relayCount()}, sieć lokalna: ${lan}${link.why ? ', ' + link.why : ''}`;
  document.querySelectorAll('[data-info]').forEach(e => { e.textContent = text; });
  if (s < 14 || !link.server) return;
  if (link.answered) net('Drugie urządzenie odpowiada, ale nie udaje się połączyć ani bezpośrednio, ani przez internet. Odśwież stronę na obu.', true);
  else if (pair.side === 'b') net('Drugie urządzenie nie odpowiada. Otwórz na nim Migawkę albo odśwież tam stronę. Jeśli to nie pomoże, sparuj od nowa.');
}

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (dormant) return;
  if (document.hidden) { hiddenAt = Date.now(); return; }
  keepAwake();
  if (link.ready) { if (Date.now() - link.seen > 5000) setTimeout(() => { if (link.ready && Date.now() - link.seen > 5000) lost(); }, 1500); }
  else { checkReach(); if (Date.now() - hiddenAt > 4000) startLink(); }
  watch.at = Date.now();
  if (role.r === 'cam' && document.body.dataset.view === 'main') {
    if (!cam.track || cam.track.readyState !== 'live' || cam.track.muted) openCamera();
  }
});
addEventListener('online', () => { if (!link.ready) startLink(); });
$('useHere').addEventListener('click', () => location.reload());
addEventListener('pagehide', () => { try { link.peer && link.peer.destroy(); } catch { /* */ } });
addEventListener('pageshow', e => { if (e.persisted) location.reload(); });

let wake = null;
async function keepAwake() {
  if (!('wakeLock' in navigator) || document.hidden || !link.ready) return;
  try { if (!wake || wake.released) wake = await navigator.wakeLock.request('screen'); } catch { /* oszczędzanie baterii */ }
}

/* ------------------------------------------------------------ droga zapasowa przez internet */

const relay = { ids: null, cl: [], seen: new Set(), seq: 0, chain: Promise.resolve(), queued: 0, from: 0 };

function relayStart(ids) {
  if (relay.ids && relay.ids.topic === ids.topic) return;
  relayStop();
  relay.ids = ids;
  relay.from = Date.now() + (store.get('viaRelay', false) ? 0 : 4000); // zwykle nie jest potrzebna
  if (relay.from <= Date.now()) relayTick();
}
function relayStop() { relay.cl.forEach(c => c.stop()); relay.cl = []; relay.ids = null; relay.seen.clear(); }
const relayCount = () => relay.cl.filter(c => c.up).length + '/' + relay.cl.length;

function relayTick() {
  if (!relay.ids || dormant || Date.now() < relay.from) return;
  if (link.ready && !link.conn.relay) {       // bezpośrednio jest dobrze: pośrednicy niepotrzebni
    if (relay.cl.length && Date.now() - link.readyAt > 20000) { relay.cl.forEach(c => c.stop()); relay.cl = []; }
    return;
  }
  if (!relay.cl.length) {
    const inT = relay.ids.topic + '/' + (pair.side === 'a' ? 'b' : 'a');
    relay.cl = MigawkaRelay.servers().map(s => new MigawkaRelay.Client(s, inT, onRelay, () => { if (!link.ready) relayHello(true); }));
  }
  if (!link.ready) relayHello(true);
}

function relayHello(need, only) {
  const m = { t: 'hello', v: V, page, need, proof: link.ids.myProof, kind: myKind, role, settings };
  relayPut('*'.repeat(CODE_LEN), JSON.stringify(m), only ? [only] : relay.cl);
}

// koperta: od kogo, do kogo, numer, rodzaj, treść — w całości zaszyfrowana
function relayPut(to, data, clients) {
  const ids = relay.ids; if (!ids) return;
  const isText = typeof data === 'string', body = isText ? new TextEncoder().encode(data) : new Uint8Array(data);
  const u = new Uint8Array(25 + body.length), te = new TextEncoder();
  u.set(te.encode(page), 0); u.set(te.encode(to), 10); new DataView(u.buffer).setUint32(20, ++relay.seq); u[24] = isText ? 1 : 0; u.set(body, 25);
  relay.queued += u.length;
  relay.chain = relay.chain.then(async () => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const enc = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, ids.key, u));
    const out = new Uint8Array(12 + enc.length); out.set(iv); out.set(enc, 12);
    clients.forEach(c => c.publish(ids.topic + '/' + pair.side, out));
  }).catch(() => {}).finally(() => { relay.queued -= u.length; });
}

let relayIn = Promise.resolve();
function onRelay(client, bytes) { relayIn = relayIn.then(() => relayOpen(client, bytes)).catch(() => {}); }

async function relayOpen(client, bytes) {
  const ids = relay.ids; if (!ids || dormant || bytes.length < 53) return;
  let u; try { u = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, ids.key, bytes.slice(12))); } catch { return; } // cudze albo uszkodzone
  if (ids !== relay.ids) return;
  const td = new TextDecoder(), from = td.decode(u.slice(0, 10)), to = td.decode(u.slice(10, 20)), n = new DataView(u.buffer).getUint32(20);
  const tag = from + n;
  if (from === page || relay.seen.has(tag)) return;
  relay.seen.add(tag); if (relay.seen.size > 4000) relay.seen = new Set([...relay.seen].slice(-1500));
  const data = u[24] ? td.decode(u.subarray(25)) : u.slice(25).buffer;
  const cur = link.ready && link.conn.relay && link.conn.page === from;

  if (to !== page) {                          // powitanie
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.t !== 'hello' || m.proof !== link.ids.otherProof || m.v !== V) return;
    if (link.ready && !link.conn.relay) return;
    if (cur) { if (m.need && Date.now() - link.conn.helloAt > 1000) { link.conn.helloAt = Date.now(); relayHello(false, client); } return; }
    const c = link.conn = {
      relay: client, page: from, peer: 'relay', helloAt: Date.now(), peerConnection: null,
      dataChannel: { get bufferedAmount() { return relay.queued + client.buffered(); }, send(d) { relayPut(from, d, [client]); } },
      close() {},
    };
    link.otherPage = from; link.seen = Date.now();
    client.ondown = () => { if (link.conn === c) lost(); };
    relayHello(false, client);
    onReady(m);
    return;
  }
  if (!cur) return;
  link.seen = Date.now();
  onData(data);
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
    case 'rec': if (role.r === 'remote') { recState = m.on ? { t0: Date.now() - m.ms } : null; renderMain(); } break;
    case 'item': addRemoteItem(m.i); break;
    case 'file': incoming = { ...m, parts: [], have: 0 }; progress(0); break;
    case 'want': { const p = items.find(p => p.id === m.id && p.mine); if (p) { p.want = true; p.sent = p.got = false; pump(); } break; }
    case 'got': { const p = items.find(p => p.id === m.id); if (p) p.got = true; break; }
    case 'fa': framesOut = Math.max(0, framesOut - 1); break;
    case 'ack': if (tx && tx.id === m.id) { tx.acked = Math.max(tx.acked, m.have); tx.at = Date.now(); if (tx.wake) tx.wake(); } break;
    case 'frames': if (role.r === 'cam') frames(m.on); break;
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
  busy = false; camState = null; recState = null;
  closeVideo(); frames(false); watchReset();
  show('main');
  if (role.r === 'cam') {
    if (cam.track && cam.track.readyState === 'live' && cam.for === wanted()) { cameraReady(); describeCam(cam.track); } else openCamera();
  } else {
    closeCamera();
    $('video').srcObject = null;
  }
  renderMain();
}

const wanted = () => settings.mode + (settings.mode === 'video' ? settings.fps + (settings.mic ? 'm' : '') : '');
function settingsChanged() {
  store.set('settings', settings); renderSettings(); renderMain();
  if (role.r === 'cam' && cam.for && cam.for !== wanted() && !rec && document.body.dataset.view === 'main') openCamera();
}
function takeSettings(s) { settings = { ...settings, ...s }; settingsChanged(); }
function changeSetting(k, v) {
  settings = { ...settings, [k]: v, rev: settings.rev + 1 };
  send({ t: 'set', s: settings });
  settingsChanged();
}
function renderSettings() {
  document.querySelectorAll('[data-set]').forEach(i => { i.checked = !!settings[i.dataset.set]; });
  document.querySelectorAll('#timer input').forEach(i => { i.checked = +i.value === +settings.timer; });
  document.querySelectorAll('#mode input').forEach(i => { i.checked = i.value === settings.mode; });
  document.querySelectorAll('#fps input').forEach(i => { i.checked = +i.value === +settings.fps; });
}

/* ------------------------------------------------------------ aparat */

const cam = { stream: null, track: null, facing: store.get('facing', 'environment'), err: null, noStill: false, opening: 0, torch: false, zoom: null, hasTorch: false, for: null, mic: null, res: '', fps: 0 };
let camState = null;                          // stan aparatu widziany przez pilota
let busy = false;

function closeCamera() {
  cam.opening++;
  if (rec) stopRec();
  if (cam.mic) { cam.mic.getTracks().forEach(t => t.stop()); cam.mic = null; }
  cam.for = null; cam.res = ''; cam.fps = 0;
  if (cam.stream) cam.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
  cam.stream = cam.track = null; cam.torch = false; cam.hasTorch = false; cam.zoom = null;
}

async function openCamera() {
  closeCamera();
  const run = cam.opening;
  cam.err = null; cam.noStill = false; cam.for = wanted();
  tellCam({ opening: true });
  renderMain();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return cameraFailed('Ta przeglądarka nie daje dostępu do aparatu. Otwórz stronę w Chrome przez https.');
  }
  const film = settings.mode === 'video', still = 'ImageCapture' in window;
  const size = film ? { width: { ideal: 1920 }, height: { ideal: 1080 } }
    : { width: { ideal: still ? 1920 : 2560 }, height: { ideal: still ? 1440 : 1920 } };
  const base = { facingMode: { ideal: cam.facing }, ...size, frameRate: { ideal: film ? +settings.fps : 30 } };
  const tries = [base, { facingMode: cam.facing }, true];
  if (film && +settings.fps === 60) {         // 60 kl./s tylko z tego samego obiektywu, w razie czego w 720p
    const fast = { facingMode: { exact: cam.facing }, frameRate: { min: 50, ideal: 60 } };
    tries.unshift({ ...fast, ...size }, { ...fast, width: { ideal: 1280 }, height: { ideal: 720 } });
  }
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
  if (film && settings.mic) await openMic(run);
  if (run !== cam.opening) return;
  cameraReady();

  await sleep(600);                           // możliwości obiektywu są znane dopiero po starcie strumienia
  if (track !== cam.track) return;
  try {
    const c = track.getCapabilities ? track.getCapabilities() : {};
    cam.hasTorch = !!c.torch;
    if (c.zoom && c.zoom.max > c.zoom.min) cam.zoom = { min: c.zoom.min, max: c.zoom.max, v: track.getSettings().zoom || c.zoom.min };
  } catch { /* brak danych o obiektywie */ }
  await describeCam(track);
}

async function openMic(run) {
  try {
    const m = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
    if (run !== cam.opening) return m.getTracks().forEach(t => t.stop());
    cam.mic = m;
  } catch {
    if (run !== cam.opening) return;
    const text = 'Brak zgody na mikrofon. Film nagra się bez dźwięku.';
    toast(text, 5000); send({ t: 'fail', text });
  }
}

// rzeczywista rozdzielczość i liczba klatek, a nie to, o co prosiliśmy
async function describeCam(track) {
  tellCam(); renderMain();
  const v = $('video'), s = track.getSettings ? track.getSettings() : {};
  let fps = Math.round(s.frameRate || 0);
  if (v.requestVideoFrameCallback && settings.mode === 'video') {
    const probe = () => withTimeout(new Promise(ok => v.requestVideoFrameCallback((now, m) => ok([now, m.presentedFrames]))), 1500);
    try {
      const a = await probe(); await sleep(1500); const b = await probe();
      const real = (b[1] - a[1]) / (b[0] - a[0]) * 1000;
      if (real > 5) fps = Math.round(real);
    } catch { /* zostaje wartość deklarowana */ }
  }
  if (track !== cam.track) return;
  const w = v.videoWidth || s.width || 0, h = v.videoHeight || s.height || 0;
  cam.res = w ? Math.min(w, h) + 'p' : '';
  cam.fps = [24, 25, 30, 50, 60].find(n => Math.abs(n - fps) <= 2) || fps;
  tellCam(); renderMain();
}

function cameraReady() {
  const v = $('video');
  v.srcObject = cam.stream; v.play().catch(() => {});
  tellCam(); sendVideo(); renderMain();
}

function cameraFailed(text) { cam.err = text; tellCam(); renderMain(); }

function tellCam(extra) {
  camState = { err: cam.err, live: !!cam.track, facing: cam.facing, torch: cam.hasTorch ? cam.torch : null, zoom: cam.zoom,
    film: settings.mode === 'video', res: cam.res, fps: cam.fps, ...extra };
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
  if (rec) return stopRec();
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
  if (settings.mode === 'video') return startRec();
  setBusy(true);
  try {
    const blob = await takePicture();
    blink(); send({ t: 'shot' }); click();
    await addMine(blob, 'photo');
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

/* --- film --- */

let rec = null;                               // {mr, parts, t0, thumb}
let recState = null;                          // {t0} — nagrywanie widziane przez pilota
const badTypes = new Set();
const TYPES = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4;codecs=avc1.42E01F,opus', 'video/mp4',
  'video/webm;codecs=h264,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];

function tellRec() { send({ t: 'rec', on: !!rec, ms: rec ? Date.now() - rec.t0 : 0 }); }

async function startRec() {
  const fail = () => { const text = 'Nagrywanie się nie udało. Spróbuj jeszcze raz.'; toast(text); send({ t: 'fail', text }); };
  if (!cam.track || cam.track.readyState !== 'live') return fail();
  if (!('MediaRecorder' in window)) { const text = 'Ta przeglądarka nie nagrywa filmów. Użyj Chrome.'; toast(text); return send({ t: 'fail', text }); }
  beep(1320, .12); await sleep(settings.sound ? 180 : 0);
  if (rec || !cam.track) return;

  const type = TYPES.find(t => !badTypes.has(t) && MediaRecorder.isTypeSupported(t));
  const s = cam.track.getSettings ? cam.track.getSettings() : {};
  const px = (s.width || 1920) * (s.height || 1080), rate = px * 30 * .18 * (cam.fps > 40 ? 1.6 : 1);
  const tracks = [cam.track, ...(cam.mic ? cam.mic.getAudioTracks().filter(t => t.readyState === 'live') : [])];
  let mr;
  try { mr = new MediaRecorder(new MediaStream(tracks), { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: Math.min(24e6, Math.max(4e6, rate)), audioBitsPerSecond: 160000 }); }
  catch { if (type) badTypes.add(type); return fail(); }

  const me = rec = { mr, parts: [], t0: Date.now(), thumb: snap($('video'), $('video').videoWidth, $('video').videoHeight) };
  const w = $('video').videoWidth, h = $('video').videoHeight;
  mr.ondataavailable = e => { if (e.data && e.data.size) me.parts.push(e.data); };
  mr.onerror = () => { me.failed = true; if (mr.state !== 'inactive') mr.stop(); };
  mr.onstop = async () => {
    if (rec === me) rec = null;
    tellRec(); renderMain();
    const blob = new Blob(me.parts, { type: (mr.mimeType || type || 'video/webm').split(';')[0] });
    if (blob.size < 1000) { if (type) badTypes.add(type); return fail(); }
    beep(660, .12);
    if (me.failed) { const text = 'Nagranie przerwało się wcześniej. Zapisuję to, co jest.'; toast(text, 5000); send({ t: 'fail', text }); }
    await addMine(blob, 'video', { w, h, thumb: me.thumb, dur: (me.t1 || Date.now()) - me.t0 });
  };
  try { mr.start(1000); } catch { rec = null; if (type) badTypes.add(type); return fail(); }
  tellRec(); renderMain();
}

function stopRec() {
  if (!rec) return;
  rec.t1 = rec.t1 || Date.now();
  if (rec.mr.state !== 'inactive') rec.mr.stop();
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

/* Zapasowy podgląd: pilot pilnuje, czy klatki naprawdę płyną. Jeśli nie,
 * prosi aparat o zwykłe JPEG-i tym samym kanałem, którym idą polecenia. */
const watch = { at: 0, webrtc: false, jpg: false, jpgAt: 0, cb: 0 };

function watchReset() { watch.at = Date.now(); watch.webrtc = watch.jpg = false; watch.jpgAt = 0; $('frames').hidden = true; }

function onFrame() {
  watch.cb = 0;
  if (role.r !== 'remote') return;
  const first = !watch.webrtc;
  watch.at = Date.now(); watch.webrtc = true;
  if (first) renderMain();
  arm();
}
function arm() {
  const v = $('video');
  if (!v.requestVideoFrameCallback) return;
  if (watch.cb) v.cancelVideoFrameCallback(watch.cb);
  watch.cb = v.requestVideoFrameCallback(onFrame);
}
let lastTime = 0;
setInterval(() => {
  if (role.r !== 'remote' || !link.ready || document.hidden || document.body.dataset.view !== 'main') return;
  const v = $('video');
  if (!v.requestVideoFrameCallback && v.currentTime !== lastTime && v.videoWidth) { lastTime = v.currentTime; onFrame(); }
  if (!camState || !camState.live) { watch.at = Date.now(); return; }
  const quiet = Date.now() - watch.at;
  if (quiet > (link.conn.relay ? 900 : 3500) && !watch.jpg) { watch.jpg = true; watch.webrtc = false; send({ t: 'frames', on: true }); renderMain(); }
  else if (quiet < 1500 && watch.jpg) { watch.jpg = false; watch.jpgAt = 0; $('frames').hidden = true; send({ t: 'frames', on: false }); renderMain(); }
  else if (quiet > 3500 && Date.now() - watch.jpgAt > 6000) send({ t: 'frames', on: true });
  if (quiet > 6000) renderMain();
}, 1000);

let framing = 0, framesOut = 0;
async function frames(on) {
  if (!on) { framing = 0; return; }
  if (framing) return;
  framesOut = 0; let sentAt = 0;
  const run = framing = Date.now(), c = document.createElement('canvas'), v = $('video');
  while (framing === run && link.ready && role.r === 'cam') {
    const dc = link.conn.dataChannel, relay = link.conn.relay;
    if (Date.now() - sentAt > 2500) framesOut = 0;             // zgubione potwierdzenia
    if (v.videoWidth && (relay ? framesOut < 3 : !pumping) && dc.bufferedAmount < 96 * 1024) {
      const k = Math.min(1, (relay ? 480 : 720) / Math.max(v.videoWidth, v.videoHeight));
      c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      const b = await new Promise(ok => c.toBlob(ok, 'image/jpeg', relay ? .5 : .6));
      if (b && framing === run && link.ready) try { dc.send(pack(2, await b.arrayBuffer())); framesOut++; sentAt = Date.now(); } catch { /* zaraz spróbuje znowu */ }
    }
    await sleep(80);
  }
  if (framing === run) framing = 0;
}

async function onJpeg(bytes) {
  if (link.conn && link.conn.relay) send({ t: 'fa' });
  if (role.r !== 'remote' || !watch.jpg) return;
  try {
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' })), c = $('frames');
    if (!watch.jpg) return;
    if (c.width !== bmp.width || c.height !== bmp.height) { c.width = bmp.width; c.height = bmp.height; }
    c.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
    const first = !watch.jpgAt;
    watch.jpgAt = Date.now(); c.hidden = false;
    if (first) renderMain();
  } catch { /* uszkodzona klatka */ }
}

const hasPicture = () => watch.webrtc || (watch.jpg && watch.jpgAt > 0);

// krótki opis stanu — do ustawień i na ekran, gdy obrazu długo nie ma
function state() {
  const s = camState || {};
  return `wersja ${BUILD}, aparat: ${s.err ? 'błąd' : s.live ? `działa ${s.res || ''} ${s.fps || ''}`.trim() : 'nie działa'}, wideo: ${vid ? vid.pc.connectionState + '/' + vid.pc.iceConnectionState : 'brak'}, sieć lokalna: ${lan}, podgląd: ${role.r === 'cam' ? (framing ? 'zapasowy' : 'zwykły') : watch.webrtc ? 'zwykły' : watch.jpgAt ? 'zapasowy' : 'brak'}`;
}
async function route() {
  if (link.conn && link.conn.relay) return `, trasa: internet (${link.conn.relay.host})${link.why ? ', bezpośrednio: ' + link.why : ''}`;
  try {
    const st = await link.conn.peerConnection.getStats(); let pairId = null, out = '';
    st.forEach(x => { if (x.type === 'transport' && x.selectedCandidatePairId) pairId = x.selectedCandidatePairId; });
    const cp = pairId && st.get(pairId);
    if (cp) out = `, trasa: ${st.get(cp.localCandidateId).candidateType}/${st.get(cp.remoteCandidateId).candidateType}`;
    return out;
  } catch { return ''; }
}

let vid = null;                               // {pc, sid, queue}
let vidN = 0;
const early = [];                             // kandydaci, którzy wyprzedzili ofertę

function closeVideo() { if (vid) { vid.pc.onicecandidate = vid.pc.ontrack = vid.pc.onconnectionstatechange = null; vid.pc.close(); vid = null; } }

function newVideo(sid) {
  closeVideo();
  const pc = new RTCPeerConnection(ICE);
  const me = vid = { pc, sid, queue: [], chain: Promise.resolve() };
  pc.onicecandidate = e => { if (e.candidate) send({ t: 'v-ice', sid, c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => {
    if (vid !== me) return;
    if (pc.connectionState === 'failed' && role.r === 'cam') setTimeout(() => { if (vid === me) sendVideo(); }, link.conn && link.conn.relay ? 30000 : 800);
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
      sendEncodings: [{ maxBitrate: 5e6, maxFramerate: 30, scaleResolutionDownBy: Math.max(1, long / 1280) }] });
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
      arm();
    };
    me.chain = (async () => {
      await me.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      for (const e of early.splice(0)) if (e.sid === m.sid) await me.pc.addIceCandidate(e.c).catch(() => {});
      await me.pc.setLocalDescription(await me.pc.createAnswer());
      if (vid === me) send({ t: 'v-answer', sid: m.sid, sdp: me.pc.localDescription.sdp });
    })().catch(() => {});
    return;
  }
  const me = vid;
  if (!me || me.sid !== m.sid) { if (m.t === 'v-ice' && role.r === 'remote') early.push(m); return; }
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

const items = [];                             // {id, kind, name, type, size, w, h, dur, thumb, blob, url, mine, want, sent, got}
let incoming = null, pumping = false, shown = null;

const two = n => String(n).padStart(2, '0');
function fileName(type) {
  const d = new Date();
  const base = `Migawka_${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
  const n = items.filter(p => p.name.startsWith(base)).length;
  const ext = /mp4/.test(type) ? '.mp4' : /^video/.test(type) ? '.webm' : /png/.test(type) ? '.png' : /webp/.test(type) ? '.webp' : '.jpg';
  return base + (n ? '_' + (n + 1) : '') + ext;
}

function snap(src, w, h, side = 200) {        // miniatura
  try {
    const k = Math.min(1, side / Math.min(w, h)), c = document.createElement('canvas');
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', .8);
  } catch { return ''; }
}

async function addMine(blob, kind, extra) {
  const p = { id: newCode(), kind, name: fileName(blob.type), type: blob.type, size: blob.size, w: 0, h: 0, dur: 0, thumb: '', ...extra,
    blob, url: URL.createObjectURL(blob), mine: true, want: (kind === 'photo' && !(link.conn && link.conn.relay)) || settings.saveRemote, sent: false, got: false };
  if (kind === 'photo') {
    try { const img = new Image(); img.src = p.url; await img.decode(); p.w = img.naturalWidth; p.h = img.naturalHeight; p.thumb = snap(img, p.w, p.h); if (link.conn && link.conn.relay) p.big = snap(img, p.w, p.h, 720); } catch { /* bez miniatury */ }
  }
  items.push(p);
  if (settings.saveCam) savePhoto(p);
  announce(p); pump();
  renderMain(); if ($('gal').open) renderGal();
}

function announce(p) {
  const { id, kind, name, type, size, w, h, dur, thumb, big } = p;
  send({ t: 'item', i: { id, kind, name, type, size, w, h, dur, thumb, big } });
}

function addRemoteItem(i) {
  if (items.some(p => p.id === i.id)) return;
  items.push({ ...i, blob: null, url: '', mine: false });
  renderMain(); if ($('gal').open) renderGal();
}

function savePhoto(p) {
  const a = document.createElement('a');
  a.href = p.url; a.download = p.name;
  document.body.append(a); a.click(); a.remove();
}

const CHUNK = 64 * 1024;
function pack(kind, buf) { const u = new Uint8Array(buf.byteLength + 1); u[0] = kind; u.set(new Uint8Array(buf), 1); return u.buffer; }

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const p = items.find(p => p.mine && p.want && !p.sent), c = link.conn;
      if (!p || !link.ready || rec) break;    // w trakcie nagrania nie obciążamy telefonu
      p.sent = true;
      raw(c, { t: 'file', id: p.id, size: p.size });
      if (c.relay) { await pushRelay(p, c); continue; }
      for (let o = 0; o < p.size && link.conn === c; o += CHUNK) {
        const buf = await p.blob.slice(o, o + CHUNK).arrayBuffer();
        while (link.conn === c && c.dataChannel.bufferedAmount > 512 * 1024) await sleep(10);
        if (link.conn !== c) break;
        c.dataChannel.send(pack(1, buf));
      }
    }
  } catch { /* zerwane w trakcie: onReady wyśle jeszcze raz */ }
  pumping = false;
}

/* Przez internet kawałki mogą ginąć, więc każdy ma pozycję, a odbiorca potwierdza, ile ma. */
let tx = null;
async function pushRelay(p, c) {
  const PART = 32 * 1024, WINDOW = 256 * 1024;
  const t = tx = { id: p.id, acked: 0, sent: 0, at: Date.now(), wake: null };
  while (t.acked < p.size && link.conn === c && !rec) {
    if (Date.now() - t.at > 5000) { t.sent = t.acked; t.at = Date.now(); } // cisza: wysyłamy od ostatniego potwierdzenia
    if (t.sent < p.size && t.sent - t.acked < WINDOW) {
      const body = new Uint8Array(await p.blob.slice(t.sent, t.sent + PART).arrayBuffer()), u = new Uint8Array(body.length + 7);
      u[0] = 3;                               // rodzaj, potem 6 bajtów pozycji
      new DataView(u.buffer).setUint16(1, Math.floor(t.sent / 4294967296)); new DataView(u.buffer).setUint32(3, t.sent % 4294967296);
      u.set(body, 7); c.dataChannel.send(u.buffer); t.sent += body.length;
    } else await Promise.race([new Promise(ok => { t.wake = ok; }), sleep(300)]);
  }
  if (t.acked < p.size) p.sent = false;
  tx = null;
}

async function onChunk(buf) {
  const kind = new Uint8Array(buf, 0, 1)[0];
  if (kind === 2) return onJpeg(new Uint8Array(buf, 1));
  const m = incoming;
  if (!m) return;
  let body = new Uint8Array(buf, 1);
  if (kind === 3) {
    const v = new DataView(buf), at = v.getUint16(1) * 4294967296 + v.getUint32(3);
    if (at !== m.have) return send({ t: 'ack', id: m.id, have: m.have });
    body = new Uint8Array(buf, 7);
    send({ t: 'ack', id: m.id, have: m.have + body.byteLength });
  }
  m.parts.push(body); m.have += body.byteLength;
  if (m.parts.length > 128) m.parts = [new Blob(m.parts)]; // długie filmy nie zalegają w pamięci
  if (m.have < m.size) return progress(m.have / m.size * 100, m.id);
  incoming = null; progress(null);
  send({ t: 'got', id: m.id });
  const p = items.find(p => p.id === m.id);
  if (!p || p.blob) return;
  p.blob = new Blob(m.parts, { type: p.type }); p.url = URL.createObjectURL(p.blob);
  if (settings.saveRemote || p.saveNow) { savePhoto(p); if (p.saveNow) toast('Zapisane w folderze Pobrane'); }
  p.saveNow = p.asked = false;
  renderMain(); if ($('gal').open) renderGal();
}

function progress(v, id) {
  $('thumb').style.setProperty('--p', v == null ? 0 : Math.max(4, v));
  if ($('gal').open && shown && shown.id === id && !shown.blob) $('galSave').textContent = `Odbieram ${Math.floor(v)}%`;
}

/* --- galeria --- */

const clock = ms => { const s = Math.floor(ms / 1000); return (s >= 3600 ? Math.floor(s / 3600) + ':' : '') + two(Math.floor(s / 60) % 60) + ':' + two(s % 60); };
const bytes = n => n > 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' MB' : Math.round(n / 1e3) + ' kB';

function renderGal() {
  if (!shown) shown = items[items.length - 1];
  const p = shown, film = p.kind === 'video', img = $('galImg'), v = $('galVid');
  const playable = film && p.blob;
  img.hidden = !!playable; v.hidden = !playable;
  if (playable) { if (v.src !== p.url) v.src = p.url; } else { v.removeAttribute('src'); v.load(); img.src = p.url && !film ? p.url : p.big || p.thumb; }
  $('galInfo').textContent = [film ? 'Film ' + clock(p.dur) : '', p.w ? `${p.w} × ${p.h}` : '', bytes(p.size)].filter(Boolean).join(', ');
  $('galStrip').replaceChildren(...items.map((q, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.style.backgroundImage = q.thumb ? `url(${q.thumb})` : '';
    if (q.kind === 'video') { const t = document.createElement('span'); t.textContent = clock(q.dur); b.append(t); }
    b.setAttribute('aria-label', (q.kind === 'video' ? 'Film ' : 'Zdjęcie ') + (i + 1)); b.setAttribute('aria-current', q === p);
    b.onclick = () => { shown = q; renderGal(); };
    return b;
  }));
  const cur = $('galStrip').querySelector('[aria-current=true]');
  if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const waiting = !p.blob && (p.asked || (incoming && incoming.id === p.id));
  $('galSave').textContent = p.blob ? 'Zapisz' : waiting ? 'Odbieram…' : `Pobierz na to urządzenie (${bytes(p.size)})`;
  $('galSave').disabled = !!waiting || (!p.blob && !link.ready);
  const file = p.blob && new File([p.blob], p.name, { type: p.type });
  $('galShare').hidden = !(file && navigator.canShare && navigator.canShare({ files: [file] }));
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
  const film = settings.mode === 'video', running = isCam ? (rec && { t0: rec.t0 }) : recState;
  $('who').textContent = !on ? 'Brak połączenia' : isCam ? `Aparat. Steruje ${other}` : `Pilot. ${film ? 'Nagrywa' : 'Zdjęcia robi'} ${other}`;
  $('spec').textContent = on && film && s.film && s.fps ? `${s.res}, ${s.fps} kl./s` + (+settings.fps === 60 && s.fps < 45 ? '. Ten aparat nie daje tu 60.' : '') : '';
  $('via').hidden = !(on && link.conn.relay);
  $('recTime').hidden = !running; if (running) $('recTime').textContent = clock(Date.now() - running.t0);
  document.body.classList.toggle('film', film); document.body.classList.toggle('recording', !!running);
  document.querySelectorAll('#mode input, #fps input, #timer input').forEach(i => { i.disabled = !!running || busy; });
  v.classList.toggle('mirror', isCam && cam.facing === 'user');
  v.classList.toggle('stale', !on);

  let text = '', btn = '', act = null;
  if (!on) text = 'Łączę ponownie. Sprawdź, czy Migawka jest otwarta na drugim urządzeniu.';
  else if (s.err) { text = isCam ? s.err : `Aparat nie działa (${other}): ${s.err}`; btn = 'Spróbuj ponownie'; act = () => isCam ? openCamera() : send({ t: 'cmd', c: 'retry' }); }
  else if (isCam && !cam.track) text = 'Uruchamiam aparat. Jeśli pojawi się pytanie, zezwól na dostęp.';
  else if (!isCam && !s.live) text = `Czekam na obraz. Jeśli ${other} pyta o aparat, zezwól na dostęp.`;
  else if (!isCam && !hasPicture()) text = 'Łączę obraz…';
  const slow = on && !isCam && text && !s.err && Date.now() - watch.at > 6000;
  $('msgInfo').hidden = !slow; if (slow) $('msgInfo').textContent = state();
  $('msg').hidden = !text; $('msgText').textContent = text;
  $('msgBtn').hidden = !btn; $('msgBtn').textContent = btn; $('msgBtn').onclick = act;

  const ready = on && !!s.live && !s.err;
  $('shutter').disabled = !ready || busy;
  $('shutter').classList.toggle('busy', busy);
  $('flip').disabled = !on || busy || !!running; $('swap').disabled = !on || busy || !!running;
  if ($('count').hidden) $('shutter').setAttribute('aria-label', running ? 'Zatrzymaj nagrywanie' : film ? 'Nagraj film' : 'Zrób zdjęcie');
  $('torch').hidden = s.torch == null; $('torch').setAttribute('aria-pressed', !!s.torch); $('torch').disabled = !ready;

  $('zoomBox').hidden = !(ready && s.zoom);
  if (s.zoom && !zoomHeld) $('zoom').value = Math.log(s.zoom.v / s.zoom.min) / Math.log(s.zoom.max / s.zoom.min);
  if (s.zoom) zoomText(s.zoom.v);

  const last = items[items.length - 1];
  $('thumb').style.backgroundImage = last && last.thumb ? `url(${last.thumb})` : '';
  $('thumb').disabled = !last; $('thumbN').textContent = items.length;
}
setInterval(() => { const r = rec || recState; if (r) $('recTime').textContent = clock(Date.now() - r.t0); }, 500);

let zoomHeld = false;
function zoomText(v) {
  const unit = camState && camState.zoom && camState.zoom.min >= 50 ? 100 : 1; // część telefonów liczy w procentach
  $('zoomOut').textContent = (v / unit).toFixed(1).replace('.', ',') + '×';
}

function showCount(n, of) {
  $('count').hidden = !n; $('count').textContent = n || '';
  $('ringFill').style.strokeDasharray = n ? `${(of - n + 1) / of * 100} 100` : '0 100';
  if (n) $('shutter').setAttribute('aria-label', 'Przerwij odliczanie'); else renderMain();
}

function blink() { const b = $('blink'); b.classList.remove('on'); void b.offsetWidth; b.classList.add('on'); }

/* ------------------------------------------------------------ zdarzenia */

function joinWith(code) {
  if (code === pair.code) {
    if (pair.side === 'b') return startLink();
    $('joinErr').textContent = 'To kod tego urządzenia. Wpisz kod z drugiego.'; return;
  }
  pair = { code, side: 'b', paired: false }; store.set('pair', pair);
  saveRole(null, 0); link.waitFrom = Date.now(); link.answered = false; link.why = '';
  $('joinErr').textContent = '';
  net('Łączę…');
  forceCode = false;
  startLink(); showIdle(); renderReach();
}

function unpair() {
  if (!confirm('Rozłączyć urządzenia? Trzeba będzie zeskanować nowy kod.')) return;
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  closeVideo(); closeCamera();
  pair = { code: newCode(), side: 'a', paired: false }; store.set('pair', pair);
  saveRole(null, 0);
  forceCode = true; net(''); link.waitFrom = Date.now(); link.answered = false;
  startLink(); showIdle(); checkReach();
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
  if (b.dataset.act === 'settings') {
    renderSettings(); $('stateInfo').textContent = 'Stan: ' + state(); $('set').showModal();
    route().then(t => { $('stateInfo').textContent += t; });
    checkLan().then(() => { $('lanTip').hidden = !(link.ready && link.conn.relay && (lan === 'denied' || lan === 'prompt')); });
  }
}));
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
$('set').addEventListener('click', e => { if (e.target === $('set')) $('set').close(); });

document.querySelectorAll('[data-set]').forEach(i => i.addEventListener('change', () => changeSetting(i.dataset.set, i.checked)));
document.querySelectorAll('#timer input').forEach(i => i.addEventListener('change', () => changeSetting('timer', +i.value)));
document.querySelectorAll('#mode input').forEach(i => i.addEventListener('change', () => changeSetting('mode', i.value)));
document.querySelectorAll('#fps input').forEach(i => i.addEventListener('change', () => changeSetting('fps', +i.value)));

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

$('thumb').addEventListener('click', () => { shown = items[items.length - 1]; renderGal(); $('gal').showModal(); });
$('galSave').addEventListener('click', () => {
  if (shown.blob) { savePhoto(shown); toast('Zapisane w folderze Pobrane'); return; }
  if (!send({ t: 'want', id: shown.id })) return;
  shown.asked = shown.saveNow = true; renderGal();
});
$('gal').addEventListener('close', () => $('galVid').pause());
$('galShare').addEventListener('click', () => navigator.share({ files: [new File([shown.blob], shown.name, { type: shown.type })] }).catch(() => {}));

/* ------------------------------------------------------------ start */

/* Link z kodem może podesłać każdy, a zgodę na aparat przeglądarka już pamięta.
 * Dlatego sam link niczego nie zmienia: łączymy dopiero po potwierdzeniu,
 * a do tego czasu działa dotychczasowe sparowanie. */
let asked = null;
function fromHash() {
  const m = /[#&]p=([0-9A-Za-z]+)/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  const code = cleanCode(m[1]);
  if (!validCode(code) || code === pair.code) return;
  asked = code;
  $('askCode').textContent = showCode(code);
  $('askOld').hidden = !pair.paired;
  $('askYes').disabled = true;                // chwila przerwy, żeby nie zatwierdzić przypadkowym stuknięciem
  setTimeout(() => { $('askYes').disabled = false; }, 800);
  if (!$('ask').open) $('ask').showModal();
}
$('askYes').addEventListener('click', () => {
  const code = asked;
  $('ask').close();
  if (!code || dormant) return;
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  frames(false); countdownStop(); closeVideo(); closeCamera();
  show('start');
  joinWith(code);
});
$('ask').addEventListener('close', () => { asked = null; });
addEventListener('hashchange', () => { if (dormant) location.reload(); else fromHash(); });

renderSettings();
if (!window.isSecureContext) {
  renderPair(); show('pair'); net('Ta strona musi być otwarta przez https, inaczej aparat nie zadziała.', true);
} else {
  showIdle();
  startLink();
  fromHash();
  checkReach(); checkLan();
}
})();
