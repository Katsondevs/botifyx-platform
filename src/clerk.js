'use strict';
// Clerk sign-in: the browser signs in with Clerk, then trades its session token for a normal Botifyx cookie.
const crypto = require('crypto');
const { db, uid, now, getSetting, getSecretSetting } = require('./db');

const cfg = () => ({ pk: getSetting('clerk_pk') || '', sk: getSecretSetting('clerk_sk') || '', on: getSetting('clerk_on') === '1' });
const enabled = () => { const c = cfg(); return !!(c.on && c.pk && c.sk); };
const frontendDomain = (pk) => {
  try { return Buffer.from(String(pk).split('_').slice(2).join('_'), 'base64').toString('utf8').replace(/\$.*$/, ''); } catch (_) { return ''; }
};

let jwksCache = { keys: [], at: 0 };
async function jwks(sk, kid) {
  if (jwksCache.keys.some((k) => k.kid === kid) && now() - jwksCache.at < 3600000) return jwksCache.keys;
  const r = await fetch('https://api.clerk.com/v1/jwks', { headers: { authorization: 'Bearer ' + sk }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('Clerk rejected the secret key (' + r.status + ')');
  jwksCache = { keys: (await r.json()).keys || [], at: now() };
  return jwksCache.keys;
}

async function verify(token) {
  const c = cfg();
  const [h, p, s] = String(token).split('.');
  if (!s) throw new Error('bad token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (header.alg !== 'RS256') throw new Error('unsupported token');
  const jwk = (await jwks(c.sk, header.kid)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown signing key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('bad signature');
  const t = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < t - 5 || (payload.nbf && payload.nbf > t + 5)) throw new Error('session expired');
  const dom = frontendDomain(c.pk);
  if (dom && payload.iss && new URL(payload.iss).host !== dom) throw new Error('wrong issuer');
  if (!payload.sub) throw new Error('no user');
  return payload;
}

// the local account for a Clerk user: by Clerk id, else by email (so existing accounts carry over), else new
async function mapUser(clerkId) {
  const have = db.prepare('SELECT id FROM users WHERE clerk_id=?').get(clerkId);
  if (have) return have.id;
  const r = await fetch('https://api.clerk.com/v1/users/' + encodeURIComponent(clerkId), { headers: { authorization: 'Bearer ' + cfg().sk }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('could not read your Clerk profile');
  const u = await r.json();
  const emails = u.email_addresses || [];
  const main = emails.find((e) => e.id === u.primary_email_address_id) || emails[0];
  const email = String((main && main.email_address) || clerkId + '@clerk.local').toLowerCase();
  const old = db.prepare('SELECT id FROM users WHERE email=?').get(email);
  if (old) { db.prepare('UPDATE users SET clerk_id=? WHERE id=?').run(clerkId, old.id); return old.id; }
  const id = uid();
  db.prepare('INSERT INTO users(id,email,pass,created,clerk_id) VALUES(?,?,?,?,?)').run(id, email, 'clerk', now(), clerkId);
  return id;
}

async function test() {
  const c = cfg();
  if (!c.pk || !c.sk) throw new Error('Save both Clerk keys first.');
  if (!frontendDomain(c.pk).includes('.')) throw new Error('That does not look like a Clerk publishable key (pk_test_... or pk_live_...).');
  const r = await fetch('https://api.clerk.com/v1/users?limit=1', { headers: { authorization: 'Bearer ' + c.sk }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('Clerk rejected the secret key (' + r.status + '). Check that it belongs to the same Clerk app as the publishable key.');
  return { ok: true, domain: frontendDomain(c.pk), mode: c.pk.startsWith('pk_live') ? 'production' : 'development' };
}

function mount(app) {
  const { limiter, setCookie, sessionToken, SESSION_DAYS } = require('./auth');
  app.post('/api/clerk/session', limiter({ max: 30, windowMs: 600000 }), async (req, res) => {
    try {
      if (!enabled()) return res.status(400).json({ error: 'Clerk sign-in is not enabled.' });
      const id = await mapUser((await verify(req.body && req.body.token)).sub);
      if (db.prepare('SELECT disabled FROM users WHERE id=?').get(id).disabled) return res.status(403).json({ error: 'This account is disabled.' });
      setCookie(req, res, 'bx_session', sessionToken(id), SESSION_DAYS * 86400);
      res.json({ ok: true });
    } catch (e) { res.status(401).json({ error: 'Could not verify your sign-in: ' + String(e.message).slice(0, 120) }); }
  });
  app.get('/auth/done', (req, res) => (enabled() ? res.type('html').set('Cache-Control', 'no-store').send(require('./pages').clerkDone()) : res.redirect('/login')));
}

module.exports = { enabled, cfg, frontendDomain, verify, mapUser, test, mount };
