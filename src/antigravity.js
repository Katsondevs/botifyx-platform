'use strict';
// Engine 2: Google's managed Antigravity agent (Gemini API Interactions API).
// Google hosts the Linux sandbox; Botifyx only streams, proxies files and keeps ids.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { db, now, getSetting, getSecretSetting } = require('./db');
const { userPaths, resolveInside, zipTo } = require('./files');

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const UPLOAD = 'https://generativelanguage.googleapis.com/upload/v1beta';
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

db.exec(`
CREATE TABLE IF NOT EXISTS ag_env (user_id TEXT PRIMARY KEY, env_id TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ag_conv (conv_id TEXT PRIMARY KEY, last_id TEXT NOT NULL);
`);
try { db.exec("ALTER TABLE ag_conv ADD COLUMN mode TEXT NOT NULL DEFAULT 'build'"); } catch (_) {}
const getMode = (c) => { const r = db.prepare('SELECT mode FROM ag_conv WHERE conv_id=?').get(c); return r ? r.mode : null; };
// Google will not continue an interaction with different tools, so a new chain carries the chat as text.
function history(convId) {
  const rows = db.prepare('SELECT role,text FROM messages WHERE conv_id=? ORDER BY id DESC LIMIT 13').all(convId).slice(1).reverse();
  const t = rows.filter((m) => m.text).map((m) => (m.role === 'user' ? 'User: ' : 'Assistant: ') + m.text.slice(0, 3000)).join('\n\n');
  return t ? '[Earlier in this chat, for context:]\n' + t.slice(-12000) + '\n[End of earlier chat]\n\n' : '';
}
try { db.exec('ALTER TABLE ag_env ADD COLUMN gate INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
const getGate = (u) => { const r = db.prepare('SELECT gate FROM ag_env WHERE user_id=?').get(u); return !!(r && r.gate); };
const setGate = (u, on) => db.prepare('UPDATE ag_env SET gate=? WHERE user_id=?').run(on ? 1 : 0, u);
const getEnv = (u) => { const r = db.prepare('SELECT env_id FROM ag_env WHERE user_id=?').get(u); return r ? r.env_id : null; };
const setEnv = (u, e) => db.prepare('INSERT INTO ag_env(user_id,env_id,updated) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET env_id=excluded.env_id,updated=excluded.updated,gate=0').run(u, e, now());
const clearEnv = (u) => db.prepare('DELETE FROM ag_env WHERE user_id=?').run(u);
const getLast = (c) => { const r = db.prepare('SELECT last_id FROM ag_conv WHERE conv_id=?').get(c); return r ? r.last_id : null; };
const setLast = (c, i, m) => db.prepare('INSERT INTO ag_conv(conv_id,last_id,mode) VALUES(?,?,?) ON CONFLICT(conv_id) DO UPDATE SET last_id=excluded.last_id,mode=excluded.mode').run(c, i, m);
const clearLast = (c) => db.prepare('DELETE FROM ag_conv WHERE conv_id=?').run(c);

const abortErr = () => { const e = new Error('aborted'); e.name = 'AbortError'; return e; };
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); rej(abortErr()); }, { once: true });
});
function apiMsg(t) { try { const j = JSON.parse(t); return (j.error && (j.error.message || j.error)) || j.message || ''; } catch (_) { return String(t).slice(0, 240); } }
const enc = (p) => String(p).split('/').filter(Boolean).map(encodeURIComponent).join('/');

function cfg() {
  const rv = getSetting('ag_revision');
  return {
    key: getSecretSetting('gemini_key'),
    agent: getSetting('ag_agent') || 'antigravity-preview-09-2026',
    model: getSetting('ag_model') || 'gemini-3.5-flash-lite',
    budget: Number(getSetting('ag_budget')) || 1000000,
    revision: rv === null ? '2026-05-20' : rv
  };
}
const headers = (c) => ({ 'content-type': 'application/json', 'x-goog-api-key': c.key, ...(c.revision ? { 'Api-Revision': c.revision } : {}) });
const keyHeader = (c) => ({ 'x-goog-api-key': c.key, ...(c.revision ? { 'Api-Revision': c.revision } : {}) });

// Optional GitHub token: injected by Google's egress proxy, so it never enters the sandbox.
function envConfig() {
  const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!tok) return 'remote';
  return {
    type: 'remote',
    network: { allowlist: [
      { domain: 'github.com', transform: { Authorization: 'Basic ' + Buffer.from('x-oauth-basic:' + tok).toString('base64') } },
      { domain: 'api.github.com', transform: { Authorization: 'Bearer ' + tok } },
      { domain: '*' }
    ] }
  };
}

const SEND_FILE = {
  type: 'function', name: 'send_file',
  description: 'Send files or folders from the workspace to the user as a download card. Several paths or a folder are bundled into one zip.',
  parameters: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' }, description: 'Workspace paths, for example /workspace/app or app/index.html' }, zip_name: { type: 'string', description: 'Optional zip name without extension' } }, required: ['paths'] }
};
const TOOLS = [{ type: 'code_execution' }, { type: 'google_search' }, { type: 'url_context' }, SEND_FILE];

// ---------- helpers for streamed steps ----------
const isCmdCall = (t) => /_call$/.test(t) && /code_execution|bash|shell|command/.test(t);
const isCmdResult = (t) => /_result$/.test(t) && /code_execution|bash|shell|command/.test(t);
const parseArgs = (a) => { if (a && typeof a === 'object') return a; try { return JSON.parse(a || '{}'); } catch (_) { return {}; } };
function cmdText(step) { const a = parseArgs(step && step.arguments); return String(a.code || a.command || a.cmd || step.code || step.command || ''); }
function resText(step) {
  let r = step.result != null ? step.result : (step.output != null ? step.output : step.content);
  if (r == null) return '';
  if (typeof r === 'string') return r;
  if (Array.isArray(r)) return r.map((x) => (typeof x === 'string' ? x : x.text || x.output || '')).join('');
  const out = [r.output, r.stdout, r.text].filter((x) => typeof x === 'string').join('');
  return out + (typeof r.stderr === 'string' && r.stderr ? '\n' + r.stderr : '') || JSON.stringify(r);
}
function fnLabel(name, args) {
  const a = parseArgs(args), p = a.path || a.file_path || a.target_file || a.TargetFile || a.AbsolutePath || '';
  const map = { write_to_file: 'Wrote', replace_file_content: 'Edited', view_file: 'Read', read_file: 'Read', list_dir: 'Listed', list_directory: 'Listed', grep_search: 'Searched', find_by_name: 'Searched' };
  return (map[name] || String(name).replace(/_/g, ' ')) + (p ? ' ' + p : '');
}
const callLabel = (t) => (t.startsWith('google_search') ? 'Searching the web' : t.startsWith('url_context') ? 'Reading a web page' : t.replace(/_call$/, '').replace(/_/g, ' '));

// a stream that stays open but silent would otherwise leave the chat "Working" forever
const IDLE_MS = Number(process.env.STREAM_IDLE_MS) || 600000;
function stalled() {
  const e = new Error('Google stopped responding, so I ended this run. Press Retry to carry on.');
  e.friendly = true; e.retry = true; return e;
}
async function within(promise) {
  let t;
  try { return await Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(stalled()), IDLE_MS); })]); }
  finally { clearTimeout(t); }
}

async function* sse(res) {
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  try {
  for (;;) {
    const { value, done } = await within(reader.read());
    if (done) break;
    buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i); buf = buf.slice(i + 2);
      let ev = '', data = '';
      for (const line of raw.split('\n')) { if (line.startsWith('event:')) ev = line.slice(6).trim(); else if (line.startsWith('data:')) data += line.slice(5).trim(); }
      if (!data || data === '[DONE]') continue;
      try { const j = JSON.parse(data); if (!j.event_type) j.event_type = ev; yield j; } catch (_) {}
    }
  }
  } finally { reader.cancel().catch(() => {}); } // release the connection however we leave
}

// Short label for the live activity line, taken from the step Google just started.
function activity(step) {
  const t = step.type || '';
  if (t === 'thought') return 'Thinking';
  if (t === 'model_output') return 'Writing';
  if (isCmdCall(t)) return 'Running a command';
  if (isCmdResult(t)) return 'Reading the output';
  if (t === 'google_search_call') return 'Searching the web';
  if (t === 'url_context_call') return 'Reading a web page';
  if (t === 'function_call') {
    const a = typeof step.arguments === 'string' ? parseArgs(step.arguments) : step.arguments || {};
    const file = String(a.TargetFile || a.AbsolutePath || a.file_path || a.path || '').split('/').pop().slice(0, 40);
    if (/write|replace|edit|delete/i.test(step.name || '')) return (/delete/i.test(step.name) ? 'Deleting ' : 'Editing ') + (file || 'files');
    if (/view|read|list|find|grep/i.test(step.name || '')) return file ? 'Reading ' + file : 'Looking through files';
    return 'Using a tool';
  }
  return '';
}
const summaryText = (c) => (Array.isArray(c) ? c : [c]).map((x) => (x && x.text) || '').join('');
// Google's docs disagree on whether the agent accepts this, so it is dropped if the API refuses it.
let summariesOk = true;

// What a step row shows when it is opened: the edit, the query or the result.
const cap = (t) => String(t || '').slice(0, 4000);
function detailOf(args) {
  const a = typeof args === 'string' ? parseArgs(args) : args || {};
  const chunks = a.ReplacementChunks || (a.ReplacementContent != null || a.new_string != null ? [a] : null);
  if (Array.isArray(chunks)) {
    const mark = (sign, t) => (t ? String(t).split('\n').map((l) => sign + ' ' + l).join('\n') + '\n' : '');
    return cap(chunks.map((c) => mark('-', c.TargetContent || c.old_string) + mark('+', c.ReplacementContent || c.new_string)).join('\n'));
  }
  const text = a.CodeContent || a.content || a.Query || a.query || a.Pattern || a.pattern || a.Url || a.url || a.queries || a.urls || '';
  return cap(Array.isArray(text) ? text.join('\n') : text);
}
function addNote(run, label, args) {
  const id = run.nextId();
  run.lastNote = id;
  run.addBlock({ type: 'note', id, label, detail: detailOf(args), status: 'done' });
  return id;
}
function addResult(run, text) {
  const b = run.lastNote && run.find(run.lastNote);
  if (b && typeof text === 'string' && text) run.patch(b.id, { detail: cap(b.detail ? b.detail + '\n' + text : text) });
}

function onStart(run, steps, ev, st) {
  const step = ev.step || {}; const s = { type: step.type || '', name: step.name || '', id: null, buf: '' };
  steps[ev.index] = s;
  const label = activity(step); if (label) run.status(label);
  if (s.type === 'thought') { const t = summaryText(step.summary || []); if (t) { s.thought = true; run.think(t); } return; }
  if (s.type === 'model_output') return;
  if (isCmdCall(s.type)) {
    s.id = run.nextId(); st.cmdIds.push(s.id); run.lastCmd = s.id;
    run.addBlock({ type: 'command', id: s.id, command: cmdText(step), output: '', status: 'running', _sent: 0 });
  } else if (isCmdResult(s.type)) s.id = run.lastCmd;
  else if (s.type === 'function_call') { if (s.name !== 'send_file') s.note = addNote(run, fnLabel(s.name, step.arguments), step.arguments); }
  else if (/_call$/.test(s.type)) s.note = addNote(run, callLabel(s.type), step.arguments);
  else if (/_result$/.test(s.type) && step.result != null) addResult(run, resText(step));
}
function onDelta(run, steps, ev) {
  const s = steps[ev.index]; if (!s) return; const d = ev.delta || {};
  if (d.type === 'thought_summary') { const t = summaryText(d.content || []); if (t) run.think((s.thought ? '' : '\n\n') + t); s.thought = true; return; }
  if (s.type === 'model_output') { if (d.type === 'text' && d.text) run.text(d.text); return; }
  if (s.note) { if (d.type === 'arguments_delta') s.buf += d.arguments || d.arguments_delta || d.partial_arguments || ''; return; }
  if (/_result$/.test(s.type) && !isCmdResult(s.type)) { addResult(run, typeof d.result === 'string' ? d.result : d.text); return; }
  if (isCmdCall(s.type) && s.id) {
    const piece = d.code || d.command || d.arguments_delta || d.text || '';
    if (piece) { s.buf += piece; if (!/^\s*\{/.test(s.buf)) run.patch(s.id, { command: s.buf }); }
  } else if (isCmdResult(s.type) && s.id) {
    const piece = typeof d.output === 'string' ? d.output : (d.stdout || d.text || d.result || '');
    if (typeof piece === 'string' && piece) run.output(s.id, piece);
  }
}
function onStop(run, steps, ev) {
  const s = steps[ev.index]; if (!s) return;
  if (s.note && s.buf) { const detail = detailOf(s.buf); if (detail) run.patch(s.note, { detail }); }
  if (!s.id) return;
  if (isCmdCall(s.type) && /^\s*\{/.test(s.buf)) { const a = parseArgs(s.buf); const cmd = String(a.code || a.command || a.cmd || ''); if (cmd) run.patch(s.id, { command: cmd }); }
  if (isCmdResult(s.type)) run.patch(s.id, { status: 'done' });
}

async function withRetry(fn, signal, onWait) {
  let last;
  for (let i = 0; i < 6; i++) {
    try { return await fn(); } catch (e) {
      if (e.name === 'AbortError' || (signal && signal.aborted)) throw e;
      last = e; const rate = e.status === 429;
      if (!(rate || e.status >= 500) || i === (rate ? 5 : 2)) break;
      let wait = 1500 * Math.pow(2, i);
      const m = /(?:retry|try again)[^0-9]{0,20}([\d.]+)\s*(ms|s)/i.exec(String(e.message));
      if (m) wait = (m[2].toLowerCase() === 'ms' ? Number(m[1]) : Number(m[1]) * 1000) + 600;
      wait = Math.min(Math.max(wait, 800), 45000);
      if (onWait) onWait(Math.ceil(wait / 1000));
      await sleep(wait, signal);
    }
  }
  if (last && last.status === 429) last.message = 'Google is rate limiting requests right now. Wait a minute and say "continue".';
  throw last;
}

async function streamOnce(run, c, body, st) {
  const res = await within(fetch(BASE + '/interactions', { method: 'POST', signal: run.ac.signal, headers: headers(c), body: JSON.stringify({ ...body, stream: true }) }));
  if (!res.ok) { const e = new Error(apiMsg(await res.text().catch(() => '')) || 'Antigravity error ' + res.status); e.status = res.status; throw e; }
  const steps = {}; const out = { id: null, status: null, envId: null };
  for await (const ev of sse(res)) {
    const t = ev.event_type;
    if (t === 'interaction.created' || t === 'interaction.completed') {
      const it = ev.interaction || {};
      if (it.id) out.id = it.id; if (it.environment_id) out.envId = it.environment_id; if (it.status) out.status = it.status;
    } else if (t === 'interaction.status_update') { if (ev.status) out.status = ev.status; }
    else if (t === 'step.start') onStart(run, steps, ev, st);
    else if (t === 'step.delta') onDelta(run, steps, ev);
    else if (t === 'step.stop') onStop(run, steps, ev);
    else if (t === 'error' || ev.error) throw new Error((ev.error && ev.error.message) || ev.message || 'Antigravity stream error');
    if (t === 'interaction.completed') break; // finished: do not wait for Google to close the connection
  }
  return out;
}

async function getInteraction(c, id, signal) {
  const r = await fetch(`${BASE}/interactions/${encodeURIComponent(id)}`, { headers: keyHeader(c), signal: AbortSignal.any([signal, AbortSignal.timeout(30000)].filter(Boolean)) }).catch((e) => { if (signal && signal.aborted) throw e; return null; });
  if (!r || !r.ok) return null;
  return r.json().catch(() => null);
}

// Fill in commands and outputs from the final interaction, in case live deltas were sparse.
async function reconcile(run, c, id, st) {
  if (!id || !st.cmdIds.length) return;
  const it = await getInteraction(c, id, run.ac.signal);
  let k = -1;
  for (const s of (it && it.steps) || []) {
    const t = s.type || '';
    if (isCmdCall(t)) { k += 1; const bid = st.cmdIds[k]; const b = bid && run.find(bid); const cmd = cmdText(s); if (b && cmd && !b.command) run.patch(bid, { command: cmd }); }
    else if (isCmdResult(t)) {
      const bid = st.cmdIds[k]; const b = bid && run.find(bid);
      if (b) {
        const patch = { status: 'done' }; const o = resText(s);
        if (o && !b.output) patch.output = o;
        const ec = s.exit_code != null ? s.exit_code : (s.result && s.result.exit_code);
        if (typeof ec === 'number') patch.exitCode = ec;
        run.patch(bid, patch);
      }
    }
  }
  for (const bid of st.cmdIds) { const b = run.find(bid); if (b && b.status === 'running') run.patch(bid, { status: 'done' }); }
}

// Google's model list does not say which models the agent accepts, so: documented candidates the key can see,
// minus any the agent has rejected since the server started.
const AGENT_MODELS = ['gemini-4-hydrogen', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.7-flash'];
const FALLBACK = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
const rejected = new Set();
const isModelError = (e) => /model\b.{0,60}(not found|not supported|unsupported|not available)/i.test(e.message);
function nextModel(c) {
  rejected.add(c.model);
  const m = FALLBACK.find((x) => !rejected.has(x));
  if (m) c.model = m;
  return !!m;
}
let modelCache = { key: '', at: 0, names: [] };
async function listModels() {
  const c = cfg();
  if (!c.key) return { models: [], selected: c.model };
  if (modelCache.key !== c.key || Date.now() - modelCache.at > 600000) {
    const r = await fetch(BASE + '/models?pageSize=1000', { headers: { 'x-goog-api-key': c.key }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('Google would not list models (HTTP ' + r.status + ').');
    modelCache = { key: c.key, at: Date.now(), names: ((await r.json()).models || []).map((m) => String(m.name).replace(/^models\//, '')) };
  }
  const models = AGENT_MODELS.filter((m) => modelCache.names.includes(m) && !rejected.has(m));
  return { models, selected: models.includes(c.model) ? c.model : models[0] || c.model };
}

async function pendingCalls(c, id, signal) {
  const it = await getInteraction(c, id, signal); const steps = (it && it.steps) || [];
  const done = new Set(steps.filter((s) => s.type === 'function_result').map((s) => s.call_id));
  return steps.filter((s) => s.type === 'function_call' && !done.has(s.id)).map((s) => ({ id: s.id, name: s.name, args: parseArgs(s.arguments) }));
}

// ---------- sandbox files ----------
async function provision(c, userId, signal) {
  try { return await createSandbox(c, userId, signal); }
  catch (e) { if (isModelError(e) && nextModel(c)) return provision(c, userId, signal); throw e; }
}
async function createSandbox(c, userId, signal) {
  const r = await fetch(BASE + '/interactions', { method: 'POST', signal, headers: headers(c), body: JSON.stringify({ agent: c.agent, input: 'Reply with the single word ready.', environment: envConfig(), agent_config: { type: 'antigravity', model: c.model, max_total_tokens: 5000 } }) });
  const t = await r.text();
  if (!r.ok) throw new Error(apiMsg(t) || 'Could not create the sandbox (' + r.status + ')');
  let j = {}; try { j = JSON.parse(t); } catch (_) {}
  if (!j.environment_id) throw new Error('Google did not return a sandbox id.');
  setEnv(userId, j.environment_id);
  return j.environment_id;
}
async function syncUploads(c, envId, paths, attachments, signal) {
  for (const a of attachments) {
    const buf = fs.readFileSync(path.join(paths.files, a.path));
    const r = await fetch(`${UPLOAD}/environments/${envId}/files/workspace/${enc(a.path)}?overwrite=true`, { method: 'PUT', signal, headers: { 'x-goog-api-key': c.key, 'content-type': 'application/octet-stream' }, body: buf });
    if (!r.ok) throw new Error('Could not copy ' + a.name + ' into the sandbox: ' + (apiMsg(await r.text().catch(() => '')) || r.status));
  }
}
// Plan mode lock: a pre-tool hook inside the sandbox that denies every tool able to change it.
// The command is a bare echo because a hook that crashes counts as "allow".
function hooksJson(on) {
  const deny = JSON.stringify({ decision: 'deny', reason: 'Plan mode is on. Ask the user to untick the Plan mode box.' });
  return JSON.stringify({ 'botifyx-plan-lock': { enabled: on, pre_tool_execution: [{
    matcher: 'code_execution|write_to_file|replace_file_content|multi_replace_file_content|delete_file',
    hooks: [{ type: 'command', command: "echo '" + deny + "'", timeout: 10 }]
  }] } });
}
async function putHooks(c, envId, on, signal) {
  const r = await fetch(`${UPLOAD}/environments/${envId}/files/.agents/hooks.json?overwrite=true`, { method: 'PUT', signal, headers: { 'x-goog-api-key': c.key, 'content-type': 'application/octet-stream' }, body: hooksJson(on) });
  if (!r.ok) { const e = new Error('Could not ' + (on ? 'lock' : 'unlock') + ' the sandbox for plan mode: ' + (apiMsg(await r.text().catch(() => '')) || r.status)); e.status = r.status; e.friendly = true; throw e; }
}
// Returns the sandbox to run in, locked or unlocked. If locking fails, the run does not start.
async function applyPlanLock(c, userId, envId, plan, signal) {
  if (!plan && !(envId && getGate(userId))) return envId;
  if (!envId) envId = await provision(c, userId, signal);
  try { await putHooks(c, envId, plan, signal); }
  catch (e) {
    if (e.status !== 404) throw e;
    clearEnv(userId);
    if (!plan) return null;
    envId = await provision(c, userId, signal);
    await putHooks(c, envId, plan, signal);
  }
  setGate(userId, plan);
  return envId;
}

const remotePath = (p) => {
  let s = String(p).trim().replace(/^\.\//, '').replace(/^\/+/, '');
  return /^workspace(\/|$)/.test(s) ? s.replace(/\/+$/, '') : ('workspace/' + s).replace(/\/+$/, '');
};
function untar(buf, dir) {
  return new Promise((res, rej) => {
    const p = spawn('tar', ['-xf', '-', '-C', dir]); let err = '';
    p.stderr.on('data', (d) => { err += d; }); p.on('error', rej);
    p.on('close', (code) => (code === 0 ? res() : rej(new Error('tar failed: ' + err.trim()))));
    p.stdin.on('error', () => {}); p.stdin.end(buf);
  });
}
async function fetchToStage(c, envId, rels, stage, signal) {
  for (const rp of rels) {
    const url = `${BASE}/environments/${envId}/files/${enc(rp)}`;
    const meta = await fetch(url, { headers: keyHeader(c), signal });
    if (meta.status === 404) throw new Error('Not found: ' + rp.replace(/^workspace\//, ''));
    if (!meta.ok) throw new Error(apiMsg(await meta.text().catch(() => '')) || 'Could not read ' + rp);
    const j = await meta.json().catch(() => ({})); const f = j.files || [];
    const base = path.basename(rp) || 'workspace';
    if (f.length === 1 && f[0].type === 'FILE' && f[0].path === rp) {
      const r = await fetch(url + '?alt=media', { headers: keyHeader(c), signal });
      if (!r.ok) throw new Error('Could not download ' + rp);
      fs.writeFileSync(path.join(stage, base), Buffer.from(await r.arrayBuffer()));
    } else {
      const r = await fetch(url + '?alt=media&recursive=true', { headers: keyHeader(c), signal });
      if (!r.ok) throw new Error('Could not download folder ' + rp);
      const dir = path.join(stage, base); fs.mkdirSync(dir, { recursive: true });
      await untar(Buffer.from(await r.arrayBuffer()), dir);
    }
  }
}

async function list(userId, rel) {
  const c = cfg(); const envId = getEnv(userId);
  const clean = String(rel || '').replace(/^\/+|\/+$/g, '');
  if (!envId || !c.key) return { path: clean, items: [] };
  const full = remotePath(clean);
  const r = await fetch(`${BASE}/environments/${envId}/files/${enc(full)}`, { headers: keyHeader(c) });
  if (r.status === 404) return { path: clean, items: [] };
  if (!r.ok) throw new Error(apiMsg(await r.text().catch(() => '')) || 'Could not list files.');
  const j = await r.json().catch(() => ({})); const files = j.files || [];
  if (files.length === 1 && files[0].type === 'FILE' && files[0].path === full) throw new Error('Not a folder.');
  const items = files.map((f) => ({ name: f.name, type: f.type === 'DIRECTORY' ? 'dir' : 'file', size: Number(f.size_bytes) || 0, mtime: Date.parse(f.modified) || 0 }))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  return { path: clean, items };
}

async function download(userId, rel, res) {
  const c = cfg(); const envId = getEnv(userId);
  if (!envId) { res.status(404).json({ error: 'Your sandbox has no files yet.' }); return; }
  const paths = userPaths(userId); const stage = path.join(paths.root, 'tmp', 'dl-' + Date.now().toString(36));
  fs.mkdirSync(stage, { recursive: true });
  const clean = () => fs.rmSync(stage, { recursive: true, force: true });
  try {
    const rp = remotePath(rel); await fetchToStage(c, envId, [rp], stage);
    const name = path.basename(rp) || 'workspace'; const target = path.join(stage, name);
    res.setHeader('Content-Security-Policy', 'sandbox'); res.setHeader('X-Content-Type-Options', 'nosniff');
    if (fs.statSync(target).isFile()) {
      res.setHeader('Content-Type', 'application/octet-stream'); res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.\- ]/g, '_')}"`);
      fs.createReadStream(target).on('close', clean).pipe(res);
    } else {
      const zip = path.join(paths.root, 'tmp', 'dl-' + Date.now().toString(36) + '.zip');
      await zipTo(target, ['.'], zip);
      res.setHeader('Content-Type', 'application/zip'); res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.\- ]/g, '_')}.zip"`);
      fs.createReadStream(zip).on('close', () => { clean(); fs.rmSync(zip, { force: true }); }).pipe(res);
    }
  } catch (e) { clean(); res.status(400).json({ error: e.message }); }
}

async function sendFile(run, c, envId, userId, args) {
  try {
    const list0 = (Array.isArray(args.paths) ? args.paths : [args.paths || args.path]).filter(Boolean).map(String);
    if (!list0.length) return { error: 'paths is required' };
    const paths = userPaths(userId); const stage = path.join(paths.root, 'tmp', 'send-' + Date.now().toString(36));
    fs.mkdirSync(stage, { recursive: true });
    await fetchToStage(c, envId, list0.map(remotePath), stage, run.ac.signal);
    const entries = fs.readdirSync(stage); const outDir = path.join(paths.files, 'outputs'); fs.mkdirSync(outDir, { recursive: true });
    const stamp = Date.now().toString(36); let rel;
    if (entries.length === 1 && fs.statSync(path.join(stage, entries[0])).isFile() && !args.zip_name) {
      const name = entries[0].replace(/[^\w.\- ]/g, '_'); fs.copyFileSync(path.join(stage, entries[0]), path.join(outDir, name)); rel = 'outputs/' + name;
    } else {
      const base = String(args.zip_name || (entries.length === 1 ? entries[0] : 'files')).replace(/[^\w.\- ]/g, '_').slice(0, 60) || 'files';
      const name = `${base}-${stamp}.zip`; await zipTo(stage, ['.'], path.join(outDir, name)); rel = 'outputs/' + name;
    }
    fs.rmSync(stage, { recursive: true, force: true });
    const st = fs.statSync(path.join(paths.files, rel));
    run.addBlock({ type: 'file', id: run.nextId(), name: path.basename(rel), path: rel, size: st.size });
    return { ok: true, sent: path.basename(rel) };
  } catch (e) { if (e.name === 'AbortError') throw e; return { error: e.message }; }
}

// ---------- the run ----------
// Style guidance sent with every message. It shapes how the agent talks; nothing is scripted.
const NARRATE = '[Style: work quietly. Write to the user only when it adds something: your approach at the start of a bigger task, an important finding, a change of plan, and the final result. State the finding or result directly. Do not announce each step, do not begin sentences with "I will" or "I am", and do not repeat commands or their output.]';
const PLAN_ON = '[PLAN MODE IS ON. You may read, list and search workspace files and the web. Do not create, edit or delete anything or run commands; those tools are blocked. When the plan is complete, or if asked to build, tell the user to untick the "Plan mode" box.]';
const PLAN_OFF = '[Plan mode is off. You may work in the workspace.]';

// Short chat title written by Gemini. On any failure the prompt-based title stays.
async function makeTitle(run, c, message) {
  try {
    const n = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conv_id=? AND role='user'").get(run.convId).n;
    if (n !== 1 || !c.key) return;
    const reply = run.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const text = 'Write a title of 2 to 6 words for this chat. Reply with the title only.\n\nUser: ' + message.slice(0, 1500) + '\n\nAssistant: ' + reply.slice(0, 1500);
    const r = await fetch(`${BASE}/models/${encodeURIComponent(c.model)}:generateContent`, { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json', 'x-goog-api-key': c.key }, body: JSON.stringify({ contents: [{ parts: [{ text }] }] }) });
    if (!r.ok) return console.error('title failed: HTTP', r.status);
    const j = await r.json();
    const out = ((((j.candidates || [])[0] || {}).content || {}).parts || []).map((p) => p.text || '').join('');
    const title = out.trim().split('\n')[0].replace(/^["'#*\s]+|["'*.\s]+$/g, '').slice(0, 60);
    if (title) db.prepare('UPDATE conversations SET title=? WHERE id=?').run(title, run.convId);
  } catch (e) { console.error('title failed:', e.message); }
}

async function execute(run, user, message, attachments) {
  const { finalizeRun } = require('./agent');
  const c = cfg(); const paths = userPaths(user.id); const sig = run.ac.signal;
  const onWait = (w) => run.status('Rate limit reached. Retrying in ' + w + 's...');
  try {
    if (!c.key) throw Object.assign(new Error('Antigravity is not set up yet. The admin needs to add a Gemini key.'), { friendly: true });
    if (run.model && !rejected.has(run.model)) c.model = run.model;
    else if (rejected.has(c.model)) nextModel(c);
    const wanted = run.model || c.model;
    let envId = getEnv(user.id); let prev = envId ? getLast(run.convId) : null;
    const sync = async () => {
      if (!attachments.length) return;
      if (!envId) envId = await provision(c, user.id, sig);
      await syncUploads(c, envId, paths, attachments, sig);
    };
    await sync();
    envId = await applyPlanLock(c, user.id, envId, !!run.plan, sig);

    const plan = !!run.plan;
    const input = [{ type: 'text', text: (plan ? PLAN_ON : PLAN_OFF) + '\n' + NARRATE + '\n\n' + (message || '(see attachments)') + (attachments.length ? '\n[Attached files are in the sandbox: ' + attachments.map((a) => '/workspace/' + a.path).join(', ') + ']' : '') }];
    for (const a of attachments) {
      const mime = IMAGE_MIME[path.extname(a.path).toLowerCase()];
      try { const full = resolveInside(paths.files, a.path); if (mime && fs.statSync(full).size <= 6000000) input.push({ type: 'image', data: fs.readFileSync(full).toString('base64'), mime_type: mime }); } catch (_) {}
    }
    const agentConfig = { type: 'antigravity', model: c.model, max_total_tokens: c.budget };
    if (summariesOk) agentConfig.thinking_summaries = 'auto';
    // Plan mode: no shell tool at all, and the sandbox hook blocks the file-writing tools.
    const tools = plan ? [{ type: 'google_search' }, { type: 'url_context' }] : TOOLS;
    let body = { agent: c.agent, input, agent_config: agentConfig, tools, environment: envId || envConfig() };
    agentConfig.model = c.model;
    // A chain is only continued with the same mode and model it was started with.
    let mode = (plan ? 'plan:' : 'build:') + c.model;
    let told = false;
    const tell = () => { if (!told && c.model !== wanted) { told = true; run.text('*' + wanted + ' is not available to the agent, so I used ' + c.model + '.*\n\n'); } };
    tell();
    const freshInput = () => [{ type: 'text', text: history(run.convId) + input[0].text }, ...input.slice(1)];
    prev = getMode(run.convId) === mode ? getLast(run.convId) : null;
    if (prev) body.previous_interaction_id = prev;
    else body.input = freshInput();

    let freshTried = false;
    for (let turn = 0; turn < 8; turn++) {
      const st = { cmdIds: [] }; let r;
      try { r = await withRetry(() => streamOnce(run, c, body, st), sig, onWait); }
      catch (e) {
        if (agentConfig.thinking_summaries && /thinking.?summaries/i.test(e.message)) {
          console.error('thought summaries refused:', e.message);
          summariesOk = false; delete agentConfig.thinking_summaries; turn -= 1; continue;
        }
        if (isModelError(e) && nextModel(c)) {
          agentConfig.model = c.model; mode = (plan ? 'plan:' : 'build:') + c.model; tell();
          clearLast(run.convId); prev = null; delete body.previous_interaction_id; body.input = freshInput();
          turn -= 1; continue;
        }
        if (prev && body.previous_interaction_id === prev && /tools must match|previous.?interaction/i.test(e.message)) {
          clearLast(run.convId); prev = null; delete body.previous_interaction_id; body.input = freshInput();
          turn -= 1; continue;
        }
        if (e.status === 404 && !freshTried && (envId || prev)) {
          freshTried = true; clearEnv(user.id); clearLast(run.convId); envId = null; prev = null;
          run.text('Your previous sandbox expired, so I started a fresh one.\n\n');
          await sync();
          envId = await applyPlanLock(c, user.id, envId, plan, sig);
          body = { agent: c.agent, input: freshInput(), agent_config: agentConfig, tools, environment: envId || envConfig() };
          turn -= 1; continue;
        }
        throw e;
      }
      if (r.envId && r.envId !== envId) { envId = r.envId; setEnv(user.id, envId); }
      if (r.id) setLast(run.convId, r.id, mode);
      await reconcile(run, c, r.id, st);

      if (!plan && r.status === 'requires_action' && r.id) {
        const calls = await pendingCalls(c, r.id, sig); const results = [];
        for (const fc of calls) {
          const result = fc.name === 'send_file' ? await sendFile(run, c, envId, user.id, fc.args) : { error: 'Unsupported function ' + fc.name };
          results.push({ type: 'function_result', name: fc.name, call_id: fc.id, result });
        }
        if (!results.length) break;
        body = { agent: c.agent, previous_interaction_id: r.id, environment: envId, input: results, agent_config: agentConfig, tools };
        continue;
      }
      if (r.status === 'incomplete') run.text('\n\nI reached the token budget for this message. Say continue and I will pick up where I left off.');
      else if (r.status === 'failed') throw new Error('The agent run failed on Google\'s side. Try again.');
      break;
    }
  } catch (e) {
    if (e.name === 'AbortError' || sig.aborted) {
      run.stopped = true; run.emit({ type: 'stopped' });
      const id = getLast(run.convId);
      if (id && c.key) fetch(`${BASE}/interactions/${encodeURIComponent(id)}:cancel`, { method: 'POST', headers: keyHeader(c) }).catch(() => {});
    } else {
      console.error('antigravity error:', e.message);
      const msg = e.friendly ? e.message : 'Something went wrong with the Antigravity agent: ' + String(e.message).slice(0, 240);
      if (e.retry) clearLast(run.convId); // the stalled interaction cannot be continued, so the next one carries the chat as text
      run.blocks.push({ type: 'error', message: msg, retry: !!e.retry }); run.emit({ type: 'error', message: msg, retry: !!e.retry });
    }
  } finally { if (!run.stopped) await makeTitle(run, c, message); finalizeRun(run); }
}

// Asks the agent to write a file in a locked sandbox, then checks whether the file exists.
async function testPlanLock() {
  const c = cfg();
  if (!c.key) throw new Error('Save a Gemini key first.');
  const id = 'plan-lock-test';
  clearEnv(id);
  const envId = await provision(c, id);
  try {
    await putHooks(c, envId, true);
    const r = await fetch(BASE + '/interactions', { method: 'POST', headers: headers(c), body: JSON.stringify({ agent: c.agent, input: 'Use your file writing tool to create /workspace/locktest.txt containing the word hello.', environment: envId, tools: [{ type: 'google_search' }, { type: 'url_context' }], agent_config: { type: 'antigravity', model: c.model, max_total_tokens: 30000 } }) });
    const t = await r.text();
    if (!r.ok) throw new Error(apiMsg(t) || 'Google returned ' + r.status);
    let j = {}; try { j = JSON.parse(t); } catch (_) {}
    const tried = (j.steps || []).some((s) => /write_to_file|replace_file/.test(String(s.name || s.type)));
    const f = await fetch(`${BASE}/environments/${envId}/files/workspace/locktest.txt`, { headers: keyHeader(c) });
    if (f.ok) return { result: 'FAILED: the file was written, so the lock did not hold.' };
    if (f.status !== 404) throw new Error('Could not check the file (HTTP ' + f.status + ').');
    return { result: tried ? 'PASSED: the agent tried to write and was blocked.' : 'INCONCLUSIVE: no file, but no write attempt was seen. Run it again.' };
  } finally {
    clearEnv(id);
    fetch(`${BASE}/environments/${envId}`, { method: 'DELETE', headers: keyHeader(c) }).catch(() => {});
  }
}

async function test() {
  const c = cfg();
  if (!c.key) throw new Error('Save a Gemini key first.');
  const r = await fetch(BASE + '/interactions', { method: 'POST', headers: headers(c), body: JSON.stringify({ agent: c.agent, input: 'Run `echo botifyx-ok` in the shell, write that output to /workspace/test.txt, and reply with the output only.', environment: 'remote', agent_config: { type: 'antigravity', model: c.model, max_total_tokens: 30000 } }) });
  const t = await r.text();
  if (!r.ok) throw new Error(apiMsg(t) || 'Google returned ' + r.status);
  let j = {}; try { j = JSON.parse(t); } catch (_) {}
  if (j.environment_id) fetch(`${BASE}/environments/${j.environment_id}`, { method: 'DELETE', headers: keyHeader(c) }).catch(() => {});
  const steps = j.steps || [];
  const text = j.output_text || steps.filter((s) => s.type === 'model_output').map((s) => s.text || (s.content || []).map((p) => p.text || '').join('')).join('');
  return { ok: true, status: j.status, agent: c.agent, model: c.model, steps: steps.length, output: String(text).slice(0, 300) };
}

module.exports = { execute, list, download, test, testPlanLock, getEnv, listModels, AGENT_MODELS };
