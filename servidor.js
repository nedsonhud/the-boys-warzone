/* servidor.js: hospeda o jogo e as salas. Sem dependências: basta `node servidor.js` (Node 18+). */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

/* =====================================================================
   sala.js: regras de uma sala online (4 jogadores no Claude, 8 no servidor)
   Módulo puro. No Claude, roda no celular do anfitrião; hospedado, roda no
   servidor. Os clientes mandam posição e tiros; vida, zona e vencedor são
   decididos só aqui.
   ===================================================================== */
const SalaOnline = (() => {
  const MAX = 4, VIDA = 100;
  /* dano máximo de um disparo de cada arma, já com headshot */
  const DANO_MAX = { dart_blaster: 14, gel_blaster: 9, slingshot_sniper: 83, shotgun_toy: 63 };
  const ZONAS = { solar: [25, 60, 4], sunset: [18, 50, 5], night: [15, 44, 6] }; // espera, tempo, dano por segundo
  const HEROIS = ['alicu', 'dr_bolivar', 'japonego', 'dudu_calvocria'];
  const num = (v, a, b, p = 0) => { v = +v; return Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : p; };
  const c2 = v => Math.round(v * 100) / 100;
  const heroi = h => HEROIS.includes(h) ? h : 'alicu';
  const apelido = n => String(n ?? '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 14);

  class Sala {
    /* enviar(id, mensagem): id null manda para todos */
    constructor({ codigo, enviar, max = MAX }) {
      Object.assign(this, { codigo, enviar, max, jogadores: new Map(), anfitriao: null, jogando: false, t: 0, fase: 'solar', acZona: 0, total: 0 });
    }
    publico(p) {
      return { id: p.id, hero: p.hero, nome: p.nome, x: c2(p.x), y: c2(p.y), z: c2(p.z), yaw: c2(p.yaw), crouch: p.crouch, weapon: p.weapon, n: p.n, ay: c2(p.ay), el: c2(p.el), hp: Math.ceil(p.hp), shield: 0, alive: p.alive, score: p.score };
    }
    lista() { return [...this.jogadores.values()].map(p => this.publico(p)); }
    lobby() { return { type: 'lobby_update', hostId: this.anfitriao, players: this.lista(), jogando: this.jogando }; }

    entrar(id, { hero, nome } = {}) {
      if (this.jogadores.has(id)) return true;
      if (this.jogadores.size >= this.max) { this.enviar(id, { type: 'error', code: 'ROOM_FULL' }); return false; }
      if (this.jogando) { this.enviar(id, { type: 'error', code: 'IN_MATCH' }); return false; }
      this.jogadores.set(id, { id, hero: heroi(hero), nome: apelido(nome) || 'Jogador ' + (this.jogadores.size + 1), x: 0, y: 0, z: 0, yaw: 0, ay: 0, el: 0, crouch: false, weapon: 'dart_blaster', n: 0, hp: VIDA, alive: true, score: 0, cota: 0, abates: 0 });
      this.anfitriao = this.anfitriao || id;
      this.enviar(id, { type: 'room_joined', id, roomId: this.codigo, hostId: this.anfitriao, players: this.lista() });
      this.enviar(null, this.lobby());
      return true;
    }
    sair(id) {
      const p = this.jogadores.get(id);
      if (!p) return;
      if (this.jogando && p.alive) this.eliminar(p, null, false);
      this.jogadores.delete(id);
      if (this.anfitriao === id) this.anfitriao = this.jogadores.keys().next().value || null;
      this.enviar(null, this.lobby());
      this.confere();
    }
    receber(id, m) {
      const p = this.jogadores.get(id);
      if (!p || !m || typeof m !== 'object') return;
      if (m.type === 'set_hero' && !this.jogando) { p.hero = heroi(m.hero); this.enviar(null, this.lobby()); }
      else if (m.type === 'start_match') this.comecar(id, m.stageId);
      else if (m.type === 'state' && this.jogando && p.alive) {
        if (m.h !== undefined && m.h === p.h) return;   // repetição do mesmo estado
        p.h = m.h; p.ult = this.t;
        p.x = num(m.x, -20, 20); p.y = num(m.y, -2, 16); p.z = num(m.z, -20, 20);
        p.yaw = num(m.yaw, -1e4, 1e4); p.ay = num(m.ay, -1e4, 1e4); p.el = num(m.el, -2, 2);
        p.crouch = !!m.crouch; p.n = num(m.n, 0, 1e6) | 0;
        if (Object.prototype.hasOwnProperty.call(DANO_MAX, m.weapon)) p.weapon = m.weapon;
      }
      else if (m.type === 'shot' && this.jogando && p.alive) {
        const a = this.jogadores.get(m.targetId);
        if (!a || a === p || !a.alive) return;
        /* cota: ninguém passa de 160 de dano por segundo, por mais mensagens que mande */
        const d = Math.min(num(m.dmg, 0, DANO_MAX[p.weapon]), p.cota);
        if (d <= 0) return;
        p.cota -= d; p.score++; a.hp -= d;
        this.enviar(null, { type: 'shot_fx', from: id, alvo: a.id, x: c2(num(m.x, -21, 21)), y: c2(num(m.y, -2, 17)), z: c2(num(m.z, -21, 21)) });
        if (a.hp <= 0) this.eliminar(a, p, !!m.cab);
      }
    }
    comecar(id, fase) {
      if (id !== this.anfitriao || this.jogando) return;
      if (this.jogadores.size < 2) { this.enviar(id, { type: 'error', code: 'NEED_PLAYERS' }); return; }
      this.fase = Object.prototype.hasOwnProperty.call(ZONAS, fase) ? fase : 'solar';
      this.jogando = true; this.t = 0; this.acZona = 0; this.total = this.jogadores.size;
      for (const p of this.jogadores.values()) Object.assign(p, { x: 0, y: 0, z: 0, hp: VIDA, alive: true, score: 0, abates: 0, n: 0, ult: 0, cota: 160, weapon: 'dart_blaster' });
      this.enviar(null, { type: 'match_start', stageId: this.fase, players: this.lista() });
    }
    vivos() { return [...this.jogadores.values()].filter(p => p.alive); }
    eliminar(p, autor, cab) {
      if (!p.alive) return;
      const pos = this.vivos().length;          // posição = vivos antes de cair
      p.alive = false; p.hp = 0;
      if (autor) autor.abates++;
      this.enviar(null, { type: 'morte', vitima: p.id, autor: autor ? autor.id : null, autorNome: autor ? autor.nome : null, vitimaNome: p.nome, arma: autor ? autor.weapon : null, cab, pos, total: this.total, abates: p.abates });
    }
    /* chame em ritmo fixo. dt em segundos */
    passo(dt) {
      for (const p of this.jogadores.values()) p.cota = Math.min(160, p.cota + 160 * dt);
      if (!this.jogando) return;
      this.t += dt; this.acZona += dt;
      /* sem notícia por 10 segundos: celular travado ou sem internet */
      for (const p of this.vivos()) if (this.t - p.ult > 10 && this.vivos().length > 1) this.eliminar(p, null, false);
      const [espera, tempo, dps] = ZONAS[this.fase];
      if (this.acZona >= 0.5) {
        this.acZona -= 0.5;
        const r = 30 - 24 * Math.max(0, Math.min(1, (this.t - espera) / tempo));
        if (this.t > espera) {
          const fora = this.vivos().filter(p => Math.hypot(p.x, p.z) > r).sort((a, b) => a.hp - b.hp);
          for (const p of fora) { if (this.vivos().length < 2) break; p.hp -= dps * 0.5; if (p.hp <= 0) this.eliminar(p, null, false); }
        }
      }
      this.confere();
    }
    confere() {
      if (!this.jogando) return;
      const v = this.vivos();
      if (v.length > 1) return;
      this.jogando = false;
      const w = v[0];
      this.enviar(null, { type: 'match_end', winnerId: w ? w.id : null, total: this.total, abates: w ? w.abates : 0 });
      this.enviar(null, this.lobby());
    }
    estado() { return { type: 'snapshot', t: c2(this.t), players: this.lista() }; }
  }
  return { Sala, MAX };
})();
const { Sala } = SalaOnline;
const PORTA = process.env.PORT || 3000;
const MAX_SALA = 8;   // se mudar aqui, mude também LIMITE no index.html
const pagina = fs.readFileSync(path.join(__dirname, 'index.html'));
const salas = new Map(), LETRAS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const codigoNovo = () => { let c; do c = Array.from(crypto.randomBytes(5), b => LETRAS[b % LETRAS.length]).join(''); while (salas.has(c)); return c; };

const web = http.createServer((q, r) => {
  if (q.method !== 'GET' && q.method !== 'HEAD') { r.writeHead(405); return r.end(); }
  const u = q.url.split('?')[0];
  if (u === '/saude') { r.writeHead(200); return r.end('ok'); }
  if (u !== '/' && u !== '/index.html') { r.writeHead(404); return r.end('Não encontrado'); }
  r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  r.end(q.method === 'HEAD' ? undefined : pagina);
});

/* ---------- WebSocket mínimo: só mensagens de texto de até 4 KB ---------- */
function quadro(op, dados) {
  const n = dados.length, h = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : null;
  if (!h) throw new Error('mensagem grande demais');
  return Buffer.concat([h, dados]);
}
web.on('upgrade', (q, s) => {
  const k = q.headers['sec-websocket-key'], origem = q.headers.origin;
  let mesma = true; try { if (origem) mesma = new URL(origem).host === q.headers.host; } catch { mesma = false; }
  if (!k || !mesma) return s.destroy();
  s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(k + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
  s.setNoDelay(true);
  const c = { id: crypto.randomBytes(6).toString('hex'), sala: null, vivo: true, cota: 120, manda: m => { if (!s.destroyed && s.writableLength < 262144) s.write(quadro(1, Buffer.from(JSON.stringify(m)))); }, ping: () => s.write(quadro(9, Buffer.alloc(0))), fecha: () => s.destroy() };
  clientes.add(c);
  let buf = Buffer.alloc(0);
  s.on('data', d => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const fim = buf[0] & 0x80, op = buf[0] & 15; let n = buf[1] & 127, i = 2;
      if (!(buf[1] & 0x80) || !fim || n === 127) return s.destroy();
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); i = 4; }
      if (n > 4096) return s.destroy();
      if (buf.length < i + 4 + n) return;
      const m = buf.subarray(i, i + 4), t = Buffer.from(buf.subarray(i + 4, i + 4 + n));
      for (let j = 0; j < n; j++) t[j] ^= m[j & 3];
      buf = buf.subarray(i + 4 + n);
      c.vivo = true;
      if (op === 8) return s.end(quadro(8, Buffer.alloc(0)));
      if (op === 9) s.write(quadro(10, t));
      if (op === 1 && c.cota-- > 0) { let o; try { o = JSON.parse(t.toString('utf8')); } catch { continue; } if (o && typeof o === 'object') trata(c, o); }
    }
  });
  s.on('error', () => s.destroy());
  s.on('close', () => { clientes.delete(c); larga(c); });
});

const clientes = new Set();
function larga(c) { const g = c.sala; if (!g) return; c.sala = null; g.membros.delete(c.id); g.sala.sair(c.id); if (!g.membros.size) salas.delete(g.codigo); }
function entra(c, g, m) { g.membros.set(c.id, c); c.sala = g; if (!g.sala.entrar(c.id, m)) { g.membros.delete(c.id); c.sala = null; } }
function trata(c, m) {
  if (m.type === 'create_room') {
    larga(c); if (salas.size >= 500) return c.manda({ type: 'error', code: 'SERVER_FULL' });
    const g = { codigo: codigoNovo(), membros: new Map() };
    g.sala = new Sala({ codigo: g.codigo, max: MAX_SALA, enviar: (id, x) => { if (id === null) g.membros.forEach(k => k.manda(x)); else g.membros.get(id)?.manda(x); } });
    salas.set(g.codigo, g); entra(c, g, m);
  } else if (m.type === 'join_room') {
    larga(c); const g = salas.get(String(m.roomId || '').toUpperCase());
    g ? entra(c, g, m) : c.manda({ type: 'error', code: 'ROOM_NOT_FOUND' });
  } else if (m.type === 'leave_room') larga(c);
  else if (c.sala) c.sala.sala.receber(c.id, m);
}
let ultimo = Date.now();
setInterval(() => {
  const a = Date.now(), dt = Math.min(0.25, (a - ultimo) / 1000); ultimo = a;
  for (const c of clientes) c.cota = Math.min(120, c.cota + 60 * dt);
  for (const g of salas.values()) { g.sala.passo(dt); if (g.sala.jogando) g.sala.enviar(null, g.sala.estado()); }
}, 50);
setInterval(() => { for (const c of clientes) { if (!c.vivo) c.fecha(); else { c.vivo = false; c.ping(); } } }, 25000);
web.listen(PORTA, () => console.log('The Boys: Warzone na porta ' + PORTA));
