'use strict';
// Names a new chat with Groq. The chat already has its first words as a title, which stays if anything fails.
const { db, getSecretSetting } = require('./db');
const MODEL = 'openai/gpt-oss-20b';

async function groqTitle(key, message) {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({ model: MODEL, reasoning_effort: 'low', include_reasoning: false, max_completion_tokens: 400, messages: [
      { role: 'system', content: 'Write a title of 2 to 6 words for a chat that starts with the user message. Reply with the title only, in the language of the message. Do not answer the message.' },
      { role: 'user', content: message.slice(0, 1500) }] })
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  const out = String((((j.choices || [])[0] || {}).message || {}).content || '');
  const title = out.trim().split('\n')[0].replace(/^["'#*\s]+|["'*.\s]+$/g, '').slice(0, 60);
  if (!title) throw new Error('empty reply');
  return title;
}

async function nameChat(convId, message, fallback) {
  const key = getSecretSetting('groq_key');
  if (!key || !message) return;
  try {
    const title = await groqTitle(key, message);
    // only replace the automatic title, never one the person typed
    db.prepare('UPDATE conversations SET title=? WHERE id=? AND title=?').run(title, convId, fallback);
  } catch (e) { console.error('chat naming failed:', e.message); }
}

module.exports = { nameChat, groqTitle };
