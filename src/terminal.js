'use strict';
const fs = require('fs');
const os = require('os');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const { userFromReq } = require('./auth');
const path = require('path');
const { execFile } = require('child_process');
const run = require('util').promisify(execFile);
const { userPaths } = require('./files');
const { db, DATA_DIR } = require('./db');

const BASE_ROOTFS = process.env.ROOTFS_DIR || '/opt/rootfs';
const TERM_DIR = path.join(DATA_DIR, 'term');
const MAX_PER_USER = 4;
const BUFFER_LIMIT = 200000;
const TTL = 12 * 3600 * 1000;
const sessions = new Map(); // `${uid}:${sid}` -> session
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

db.exec('CREATE TABLE IF NOT EXISTS term_uids (n INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT UNIQUE NOT NULL)');
function uidFor(userId) {
  db.prepare('INSERT OR IGNORE INTO term_uids(user_id) VALUES(?)').run(userId);
  return 200000 + db.prepare('SELECT n FROM term_uids WHERE user_id=?').get(userId).n;
}

// Shells run as unprivileged users, so everything the app stores must be closed to them.
function lockData() {
  fs.mkdirSync(TERM_DIR, { recursive: true });
  for (const name of fs.readdirSync(DATA_DIR)) {
    if (name === 'term') continue;
    const p = path.join(DATA_DIR, name), st = fs.lstatSync(p);
    if (!st.isSymbolicLink()) fs.chmodSync(p, st.isDirectory() ? 0o700 : 0o600);
  }
  fs.chmodSync(DATA_DIR, 0o711);
  fs.chmodSync(TERM_DIR, 0o711);
}

const preparing = new Map();
function prepare(userId) {
  if (!preparing.has(userId)) preparing.set(userId, setup(userId).finally(() => preparing.delete(userId)));
  return preparing.get(userId);
}
async function setup(userId) {
  if (process.getuid() !== 0 || !fs.existsSync(BASE_ROOTFS)) throw new Error('The terminal is not available on this server.');
  lockData();
  const uid = uidFor(userId), dir = path.join(TERM_DIR, userId);
  const env = { uid, rootfs: path.join(dir, 'rootfs'), work: path.join(dir, 'workspace') };
  if (fs.existsSync(dir)) return env;
  // build beside the final path so a half-made system is never used
  const tmp = dir + '.tmp';
  await run('rm', ['-rf', tmp]);
  fs.mkdirSync(path.join(tmp, 'workspace'), { recursive: true });
  await run('cp', ['-a', BASE_ROOTFS, path.join(tmp, 'rootfs')]);
  fs.writeFileSync(path.join(tmp, 'rootfs', 'root', '.bashrc'), "umask 022\nPS1='\\[\\e[1;35m\\]botifyx\\[\\e[0m\\]:\\w\\$ '\nalias ls='ls --color=auto'\n");
  await run('chown', ['-R', '-h', uid + ':' + uid, tmp]);
  fs.chmodSync(tmp, 0o700);
  fs.renameSync(tmp, dir);
  return env;
}

function create(key, user, env, cols, rows) {
  const id = String(env.uid);
  const args = ['--reuid', id, '--regid', id, '--clear-groups', '--no-new-privs',
    'proot', '-0', '-r', env.rootfs, '-b', '/dev', '-b', '/proc', '-b', '/etc/resolv.conf',
    '-b', env.work + ':/workspace', '-w', '/workspace', '/bin/bash', '-i'];
  // a fresh environment: nothing from the server process is passed through
  const p = pty.spawn('setpriv', args, { name: 'xterm-256color', cols, rows, cwd: '/', env: {
    HOME: '/root', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    TERM: 'xterm-256color', LANG: 'C.UTF-8', PROOT_TMP_DIR: path.join(env.rootfs, 'tmp') } });
  const s = { key, userId: user.id, pty: p, buf: [], size: 0, clients: new Set(), last: Date.now() };
  p.onData((d) => {
    s.buf.push(d); s.size += d.length;
    while (s.size > BUFFER_LIMIT && s.buf.length > 1) s.size -= s.buf.shift().length;
    for (const c of s.clients) if (c.readyState === 1) c.send(d);
  });
  p.onExit(() => { sessions.delete(key); for (const c of s.clients) { try { c.close(4001, 'exited'); } catch (_) {} } });
  sessions.set(key, s);
  return s;
}

function attach(server) {
  lockData();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const reject = (l) => { socket.write(`HTTP/1.1 ${l}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    let url; try { url = new URL(req.url, 'http://localhost'); } catch (_) { return reject('400 Bad Request'); }
    if (url.pathname !== '/ws/terminal') return reject('404 Not Found');
    const user = userFromReq(req);
    if (!user) return reject('401 Unauthorized');
    if (req.headers.origin) { let ok = false; try { ok = new URL(req.headers.origin).host === req.headers.host; } catch (_) {} if (!ok) return reject('403 Forbidden'); }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, url, user));
  });

  wss.on('connection', async (ws, req, url, user) => {
    const sid = url.searchParams.get('sid') || '';
    const cols = clamp(parseInt(url.searchParams.get('cols'), 10) || 80, 10, 500);
    const rows = clamp(parseInt(url.searchParams.get('rows'), 10) || 24, 4, 200);
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(sid)) return ws.close(4000, 'bad session id');
    const key = user.id + ':' + sid;
    let s = sessions.get(key);
    if (!s) {
      if ([...sessions.values()].filter((x) => x.userId === user.id).length >= MAX_PER_USER) return ws.close(4002, 'too many sessions');
      try {
        ws.send('Starting your Linux workspace...\r\n');
        const env = await prepare(user.id);
        if (ws.readyState !== 1) return;
        s = sessions.get(key) || create(key, user, env, cols, rows);
      } catch (e) { console.error('terminal', e.message); ws.send(e.message + '\r\n'); return ws.close(1011, 'unavailable'); }
    } else { try { s.pty.resize(cols, rows); } catch (_) {} }
    s.clients.add(ws); s.last = Date.now(); ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    if (s.buf.length) ws.send(s.buf.join(''));
    ws.on('message', (data) => {
      let m; try { m = JSON.parse(data.toString()); } catch (_) { return; }
      s.last = Date.now();
      if (m.t === 'i' && typeof m.d === 'string') s.pty.write(m.d.slice(0, 100000));
      else if (m.t === 'r') { try { s.pty.resize(clamp(parseInt(m.cols, 10) || 80, 10, 500), clamp(parseInt(m.rows, 10) || 24, 4, 200)); } catch (_) {} }
      else if (m.t === 'kill') { try { s.pty.kill(); } catch (_) {} }
    });
    ws.on('close', () => { s.clients.delete(ws); s.last = Date.now(); });
    ws.on('error', () => {});
  });

  setInterval(() => { for (const ws of wss.clients) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (_) {} } }, 25000).unref();
  setInterval(() => { const t = Date.now(); for (const s of sessions.values()) if (!s.clients.size && t - s.last > TTL) { try { s.pty.kill(); } catch (_) {} } }, 600000).unref();
  return () => { for (const s of sessions.values()) { try { s.pty.kill(); } catch (_) {} } };
}
module.exports = { attach };
