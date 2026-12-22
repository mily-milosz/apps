/* Droga zapasowa: minimalny klient MQTT 3.1.1 przez WebSocket (QoS 0).
 * Serwery są publiczne i testowe, dlatego app.js wysyła przez nie wyłącznie
 * dane zaszyfrowane kluczem, który znają tylko dwa sparowane urządzenia. */
(() => {
'use strict';

const SERVERS = [
  { url: 'wss://broker.emqx.io:8084/mqtt' },
  { url: 'wss://broker.hivemq.com:8884/mqtt' },
  { url: 'wss://test.mosquitto.org:8081/mqtt' },
  { url: 'wss://public.cloud.shiftr.io/mqtt', user: 'public', pass: 'public' },
];

const te = new TextEncoder(), td = new TextDecoder();
const str = s => { const b = te.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
function packet(head, ...parts) {
  const len = parts.reduce((n, p) => n + p.length, 0), size = [];
  let x = len;
  do { let b = x % 128; x = Math.floor(x / 128); if (x) b |= 128; size.push(b); } while (x);
  const u = new Uint8Array(1 + size.length + len);
  u[0] = head; u.set(size, 1);
  let o = 1 + size.length;
  for (const p of parts) { u.set(p, o); o += p.length; }
  return u;
}

class Client {
  constructor(server, topic, onmsg, onup) {
    this.s = server; this.topic = topic; this.onmsg = onmsg; this.onup = onup;
    this.host = new URL(server.url).host; this.up = false; this.dead = false; this.wait = 1500; this.ondown = null;
    this.open();
  }
  open() {
    if (this.dead) return;
    let ws;
    try { ws = this.ws = new WebSocket(this.s.url, 'mqtt'); } catch { return this.retry(); }
    ws.binaryType = 'arraybuffer';
    this.buf = new Uint8Array(0);
    const giveUp = setTimeout(() => { if (!this.up) ws.close(); }, 10000);
    ws.onopen = () => {
      const id = 'mg' + Math.random().toString(36).slice(2, 14), auth = this.s.user;
      ws.send(packet(0x10, [0, 4, 77, 81, 84, 84, 4, 2 | (auth ? 0xC0 : 0), 0, 60], str(id), auth ? str(this.s.user) : [], auth ? str(this.s.pass) : []));
    };
    ws.onmessage = e => { this.beat = Date.now(); this.feed(new Uint8Array(e.data)); };
    ws.onclose = () => {
      clearTimeout(giveUp); clearInterval(this.ping);
      if (ws !== this.ws) return;
      const was = this.up; this.up = false;
      if (was && this.ondown) this.ondown();
      this.retry();
    };
    ws.onerror = () => {};
  }
  retry() { if (this.dead) return; setTimeout(() => this.open(), this.wait); this.wait = Math.min(30000, this.wait * 2); }
  feed(add) {
    let b = add;
    if (this.buf.length) { b = new Uint8Array(this.buf.length + add.length); b.set(this.buf); b.set(add, this.buf.length); }
    let o = 0;
    while (o + 2 <= b.length) {
      let len = 0, mul = 1, i = o + 1, done = false;
      while (i < b.length && i < o + 5) { const x = b[i++]; len += (x & 127) * mul; mul *= 128; if (!(x & 128)) { done = true; break; } }
      if (!done || i + len > b.length) break;
      this.take(b[o], b.subarray(i, i + len));
      o = i + len;
    }
    this.buf = b.slice(o);
  }
  take(head, body) {
    const kind = head >> 4;
    if (kind === 2) {                         // CONNACK
      if (body[1] !== 0) { this.dead = true; this.ws.close(); return; }
      this.ws.send(packet(0x82, [0, 1], str(this.topic), [0]));
    } else if (kind === 9) {                  // SUBACK
      this.up = true; this.wait = 1500; this.beat = Date.now();
      clearInterval(this.ping);
      this.ping = setInterval(() => {
        if (Date.now() - this.beat > 50000) return this.ws.close();
        if (this.ws.readyState === 1) this.ws.send(new Uint8Array([0xC0, 0]));
      }, 20000);
      this.onup(this);
    } else if (kind === 3) {                  // PUBLISH
      const n = body[0] << 8 | body[1];
      if (td.decode(body.subarray(2, 2 + n)) === this.topic) this.onmsg(this, body.slice(2 + n + (head & 6 ? 2 : 0)));
    }
  }
  publish(topic, bytes) { if (this.up && this.ws.readyState === 1) this.ws.send(packet(0x30, str(topic), bytes)); }
  buffered() { return this.ws ? this.ws.bufferedAmount : 0; }
  stop() { this.dead = true; this.up = false; this.ondown = null; clearInterval(this.ping); if (this.ws) this.ws.close(); }
}

window.MigawkaRelay = { Client, servers: () => window.MIGAWKA_RELAYS || SERVERS };
})();
