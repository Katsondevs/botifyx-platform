(function () {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };
  var chat = $('#chat'), msgs = $('#messages'), input = $('#input'), sendBtn = $('#send'), atts = [];
  var convId = null, es = null, runId = null, running = false, stick = true, uploading = 0;
  var planBox = $('#plan');
  try { planBox.checked = localStorage.getItem('bx.plan') === '1'; } catch (_) {}
  planBox.onchange = function () { try { localStorage.setItem('bx.plan', planBox.checked ? '1' : '0'); } catch (_) {} };
  var modelBox = $('#model');
  function loadModels() {
    api('/api/models').then(function (r) {
      var saved = null; try { saved = localStorage.getItem('bx.model'); } catch (_) {}
      modelBox.textContent = '';
      r.models.forEach(function (m) { var o = el('option', '', m.replace('gemini-', 'Gemini ').replace(/-/g, ' ')); o.value = m; modelBox.appendChild(o); });
      modelBox.value = r.models.indexOf(saved) > -1 ? saved : r.selected;
      modelBox.hidden = !r.models.length;
    }).catch(function () { modelBox.hidden = true; });
  }
  modelBox.onchange = function () { try { localStorage.setItem('bx.model', modelBox.value); } catch (_) {} };
  var liveRoot = null, liveMd = null, statusEl = null, stepEls = {};

  function api(url, opt) {
    opt = opt || {};
    var o = { method: opt.method || 'GET', credentials: 'same-origin', headers: {} };
    if (opt.body && !(opt.body instanceof FormData)) { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(opt.body); }
    else if (opt.body) o.body = opt.body;
    return fetch(url, o).then(function (r) {
      if (r.status === 401) { location.href = '/login'; throw new Error('Please log in.'); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || 'Request failed'); e.data = j; e.status = r.status; throw e; }
        return j;
      });
    });
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function toast(t) { var x = $('#toast'); x.textContent = t; x.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(function () { x.hidden = true; }, 3500); }
  function size(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  var FILE_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
  function isImg(n) { return /\.(png|jpe?g|gif|webp)$/i.test(n || ''); }
  function ext(n) { var m = /\.([a-z0-9]{1,5})$/i.exec(n || ''); return m ? m[1].toUpperCase() : 'FILE'; }
  function fileUrl(a) { return '/api/files/download?path=' + encodeURIComponent(a.path || ''); }
  function meta(a) { return ext(a.name) + (a.size ? ' · ' + size(a.size) : ''); }
  function fileIcon(name) { var ic = el('span', 'ficon'); ic.innerHTML = FILE_SVG; ic.setAttribute('data-ext', ext(name)); return ic; }
  var TEXT_EXT = /\.(txt|md|js|jsx|ts|tsx|json|py|html|css|csv|yml|yaml|sh|xml|svg|toml|ini|log|sql|go|rs|java|c|cpp|h|rb|php)$/i;
  function canPreview(a) { return isImg(a.name) || (TEXT_EXT.test(a.name || '') && !(a.size > 500000)); }
  // shows a file inside the app; text is only ever set as text, never run
  function preview(a) {
    var body = openSheet(a.name || 'File'), src = a.url || fileUrl(a);
    if (isImg(a.name)) { var im = el('img', 'view-img'); im.alt = a.name; im.src = a.local || (a.url || fileUrl(a) + '&inline=1'); body.appendChild(im); }
    else {
      var pre = el('pre', 'view-text', 'Loading…'); body.appendChild(pre);
      fetch(src).then(function (r) { if (!r.ok) throw new Error('This file is no longer available.'); return r.text(); })
        .then(function (t) { pre.textContent = t; }).catch(function (e) { pre.textContent = e.message; });
    }
    var dl = el('a', 'btn view-dl', 'Download'); dl.href = src; dl.setAttribute('download', a.name || 'download'); body.appendChild(dl);
  }
  function tile(a) {
    var img = isImg(a.name), t = el('div', 'tile' + (img ? ' img' : ''));
    var open = el('button', 'tile-open'); open.type = 'button'; open.title = a.name;
    if (img) { var im = el('img'); im.src = a.local || fileUrl(a) + '&inline=1'; im.alt = a.name; open.appendChild(im); }
    else {
      open.appendChild(fileIcon(a.name));
      var tx = el('span', 'ttxt'); tx.appendChild(el('b', '', a.name)); tx.appendChild(el('span', '', meta(a))); open.appendChild(tx);
    }
    open.onclick = function () { if (a.path && canPreview(a)) preview(a); };
    t.appendChild(open);
    return t;
  }
  // Only jump when the person acts (send, open a chat, tap the arrow). Never follow the agent's typing.
  function scroll(force) {
    if (force) chat.scrollTop = chat.scrollHeight;
    stick = chat.scrollTop + chat.clientHeight >= chat.scrollHeight - 80;
    $('#down').hidden = stick;
  }
  chat.addEventListener('scroll', function () {
    stick = chat.scrollTop + chat.clientHeight >= chat.scrollHeight - 80;
    $('#down').hidden = stick;
  });
  $('#down').onclick = function () { stick = true; scroll(true); };

  function setTheme(t) {
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('bx.theme', t); } catch (_) {}
  }
  function renderMd(text) {
    try {
      var html = marked.parse(text || '', { breaks: true });
      return DOMPurify.sanitize(html);
    } catch (_) { return (text || '').replace(/</g, '&lt;'); }
  }

  function showEmpty() {
    $('#empty').hidden = false;
    msgs.innerHTML = '';
    $('#title').textContent = 'New chat';
  }
  function hideEmpty() { $('#empty').hidden = true; }

  // ---------- conversation list ----------
  function loadConvs() {
    return api('/api/conversations').then(function (r) {
      var box = $('#convs'); box.innerHTML = '';
      (r.conversations || []).forEach(function (c) {
        if (c.id === convId) $('#title').textContent = c.title || 'Chat';
        var row = el('div', 'conv' + (c.id === convId ? ' on' : ''));
        var t = el('button', 't', c.title || 'Chat'); t.type = 'button';
        t.onclick = function () { loadConv(c.id); document.body.classList.remove('menu'); };
        var x = el('button', 'x', '×'); x.type = 'button'; x.title = 'Delete';
        x.onclick = function (e) {
          e.stopPropagation();
          if (!confirm('Delete this chat?')) return;
          api('/api/conversations/' + c.id, { method: 'DELETE' }).then(function () {
            if (convId === c.id) { convId = null; detach(); showEmpty(); }
            loadConvs();
          }).catch(function (err) { toast(err.message); });
        };
        row.appendChild(t); row.appendChild(x); box.appendChild(row);
      });
    }).catch(function () {});
  }

  function loadConv(id) {
    detach();
    var mine = gen;
    api('/api/conversations/' + id).then(function (c) {
      if (mine !== gen) return;
      convId = c.id;
      hideEmpty();
      msgs.innerHTML = '';
      $('#title').textContent = c.title || 'Chat';
      (c.messages || []).forEach(function (m) {
        if (m.role === 'user') addUser(m.text, m.blocks || []);
        else addAssistantStatic(m.text, m.blocks || []);
      });
      if (c.activeRunId) { beginLive(); listen(c.activeRunId); }
      stick = true; scroll(true);
      loadConvs();
    }).catch(function (e) { toast(e.message); });
  }

  function newChat() {
    detach();
    convId = null;
    showEmpty();
    loadConvs();
    document.body.classList.remove('menu');
    input.focus();
  }

  // ---------- message rendering ----------
  function addUser(text, attachments) {
    hideEmpty();
    var row = el('div', 'msg user');
    if (attachments && attachments.length) {
      var box = el('div', 'atts');
      attachments.forEach(function (a) { box.appendChild(tile(a)); });
      row.appendChild(box);
    }
    if (text) row.appendChild(el('div', 'bubble', text));
    msgs.appendChild(row); scroll();
  }

  function mdNode(text) {
    var md = el('div', 'md');
    md.innerHTML = renderMd(text);
    addCopy(md);
    return md;
  }
  function copyBtn(get) {
    var b = el('button', 'copy', 'Copy'); b.type = 'button';
    b.onclick = function (e) {
      e.stopPropagation();
      navigator.clipboard.writeText(get()).then(function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy'; }, 1500); }, function () { toast('Could not copy'); });
    };
    return b;
  }
  function addCopy(root) {
    Array.prototype.forEach.call(root.querySelectorAll('pre'), function (pre) {
      var code = pre.textContent, wrap = el('div', 'codewrap');
      pre.parentNode.insertBefore(wrap, pre); wrap.appendChild(pre);
      wrap.appendChild(copyBtn(function () { return code; }));
    });
  }

  // one quiet line per step; a chevron appears only when there is something to open
  function makeRow(cls) {
    var node = el('div', 'item step ' + cls), head = el('button', 'row'), text = el('span', 'row-t'), body = el('div', 'detail');
    head.type = 'button'; body.hidden = true;
    head.appendChild(text); head.appendChild(el('i', 'chev'));
    node.appendChild(head); node.appendChild(body);
    var row = { node: node, body: body };
    head.onclick = function () { if (head.disabled) return; body.hidden = !body.hidden; head.setAttribute('aria-expanded', !body.hidden); };
    row.set = function (label, canOpen) {
      text.textContent = label; head.disabled = !canOpen;
      if (canOpen) head.setAttribute('aria-expanded', !body.hidden); else head.removeAttribute('aria-expanded');
    };
    return row;
  }
  function makeStep(data) {
    var isCmd = data.type === 'command' || data.type === 'tool';
    var row = makeRow(isCmd ? 'cmd' : 'note'), pre = el('pre');
    row.data = data; row.body.appendChild(pre);
    if (isCmd) row.body.appendChild(copyBtn(function () { return pre.textContent; }));
    row.refresh = function () {
      var d = row.data, label, detail;
      if (isCmd) {
        var code = d.exitCode != null ? d.exitCode : d.exit_code, run = d.status === 'running';
        var bad = d.ok === false || (code != null && code !== 0), cmd = d.command || d.code || d.name || '';
        label = run ? 'Running a command' : d.status === 'stopped' ? 'Command stopped' : bad ? 'Command failed' : 'Ran a command';
        detail = (cmd ? '$ ' + cmd : '') + (d.output ? '\n' + d.output : '');
        row.node.classList.toggle('running', run); row.node.classList.toggle('err', bad);
      } else {
        label = String(d.label || 'Working').replace('/workspace/', '');
        detail = d.detail || '';
      }
      if (pre.textContent !== detail) { pre.textContent = detail; pre.scrollTop = pre.scrollHeight; }
      row.set(label, !!detail);
    };
    row.refresh();
    return row;
  }

  function makeThought(text) {
    var row = makeRow('thought'), body = el('div', 'md');
    row.body.appendChild(body); row.raw = text; row.body.classList.add('prose');
    row.paint = function (live) {
      var m = /\*\*(.+?)\*\*/.exec(row.raw), rest = m ? row.raw.replace(m[0], '') : row.raw;
      body.innerHTML = renderMd(rest.trim());
      row.node.classList.toggle('running', !!live);
      row.set(m ? 'Thought: ' + m[1].replace(/\.$/, '') : live ? 'Thinking' : 'Thought', !!rest.trim());
    };
    row.paint(false);
    return row;
  }
  var thought = null;
  function closeThought() { if (thought) { thought.paint(false); thought = null; } }

  // a run folds its steps under one line once it is over
  function makeRun() {
    var head = el('button', 'row run-head'), text = el('span', 'row-t', 'Working'), steps = el('div', 'run-steps'), out = el('div', 'run-out');
    head.type = 'button'; head.hidden = true; head.setAttribute('aria-expanded', 'true');
    head.appendChild(text); head.appendChild(el('i', 'chev'));
    head.onclick = function () { steps.hidden = !steps.hidden; head.setAttribute('aria-expanded', !steps.hidden); };
    return { head: head, text: text, steps: steps, out: out };
  }
  function duration(s) { return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's'; }
  function place(R, node) {
    var outside = node.classList.contains('file') || node.classList.contains('err-card');
    (outside ? R.out : R.steps).appendChild(node);
    if (node.classList.contains('step')) R.head.hidden = false;
  }
  function settle(R, seconds) {
    var count = R.steps.querySelectorAll('.step').length, answer = [], n = R.steps.lastElementChild;
    // the text after the last step is the answer, so it stays in view
    while (n && (!count || n.classList.contains('say'))) { answer.unshift(n); n = n.previousElementSibling; }
    var first = R.out.firstChild;
    answer.forEach(function (a) { R.out.insertBefore(a, first); });
    if (!count) return;
    R.text.textContent = (seconds != null ? 'Worked for ' + duration(seconds) + ' · ' : '') + count + (count === 1 ? ' step' : ' steps');
    R.steps.hidden = true; R.head.setAttribute('aria-expanded', 'false');
  }

  function makeBlock(b) {
    if (b.type === 'thought') return makeThought(b.text).node;
    if (b.type === 'text') { var t = mdNode(b.text); t.classList.add('item', 'say'); return t; }
    if (b.type === 'command' || b.type === 'tool') return makeStep(b).node;
    if (b.type === 'note') return makeStep(b).node;
    if (b.type === 'file' || b.type === 'download') { var w = el('div', 'item file'); w.appendChild(makeFileCard(b)); return w; }
    if (b.type === 'error') {
      var card = el('div', 'item err-card', b.message || 'Error');
      if (b.retry) {
        var again = el('button', 'btn', 'Retry'); again.type = 'button';
        again.onclick = function () { if (!running) { input.value = 'continue'; send(); } };
        card.appendChild(again);
      }
      return card;
    }
    return null;
  }

  function addAssistantStatic(text, blocks) {
    var row = el('div', 'msg assistant');
    // chats saved before the ordered timeline kept text apart from the steps
    if (text && !blocks.some(function (b) { return b.type === 'text'; })) blocks = [{ type: 'text', text: text }].concat(blocks);
    var R = makeRun(), seconds = null;
    row.appendChild(R.head); row.appendChild(R.steps); row.appendChild(R.out);
    blocks.forEach(function (b) { if (b.type === 'worked') { seconds = b.seconds; return; } var n = makeBlock(b); if (n) place(R, n); });
    settle(R, seconds);
    msgs.appendChild(row);
  }

  function makeFileCard(b) {
    var card = el('div', 'file-card'), src = b.url || fileUrl(b);
    var main = el(canPreview(b) ? 'button' : 'a', 'file-main');
    if (main.tagName === 'BUTTON') { main.type = 'button'; main.onclick = function () { preview(b); }; }
    else { main.href = src; main.setAttribute('download', b.name || 'download'); }
    main.appendChild(fileIcon(b.name));
    var tx = el('span', 'ttxt'); tx.appendChild(el('b', '', b.name || 'Download')); tx.appendChild(el('span', '', meta(b))); main.appendChild(tx);
    var dl = el('a', 'file-dl'); dl.href = src; dl.setAttribute('download', b.name || 'download'); dl.setAttribute('aria-label', 'Download ' + (b.name || 'file'));
    dl.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg>';
    card.appendChild(main); card.appendChild(dl);
    return card;
  }

  // ---------- live run ----------
  var textSeg = null, runView = null, startedAt = 0, frame = 0, ticker = 0, stopWanted = false, gen = 0;
  var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function beginLive() {
    hideEmpty();
    liveRoot = el('div', 'msg assistant live');
    statusEl = el('div', 'status'); statusEl.setAttribute('role', 'status');
    var label = el('span', 'label', 'Working'), time = el('span', 'time', '0s'), start = startedAt = Date.now();
    runView = makeRun();
    liveRoot.appendChild(runView.head); liveRoot.appendChild(runView.steps); liveRoot.appendChild(runView.out);
    var dots = el('span', 'dots'); dots.setAttribute('aria-hidden', 'true'); for (var k = 0; k < 3; k++) dots.appendChild(el('i'));
    statusEl.appendChild(dots); statusEl.appendChild(label); statusEl.appendChild(time);
    liveRoot.appendChild(statusEl);
    msgs.appendChild(liveRoot);
    ticker = setInterval(function () { var s = Math.floor((Date.now() - start) / 1000); time.textContent = s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's'; }, 1000);
    stepEls = {}; textSeg = null; stopWanted = false;
    running = true; planBox.disabled = true; updateSendIcon();
    stick = true; scroll(true);
  }
  function setStatus(text) { if (statusEl) statusEl.querySelector('.label').textContent = text || 'Working'; }
  function append(node) { place(runView, node); }

  function paint(seg) {
    seg.node.innerHTML = renderMd(seg.raw.slice(0, seg.shown));
    addCopy(seg.node);
  }
  // fade in newly revealed text; the reply re-renders each frame, so keep each batch's age
  function softIn(seg) {
    var now = performance.now(), len = seg.node.textContent.length;
    seg.marks = (seg.marks || []).filter(function (m) { return now - m.at < 450; });
    if (len > (seg.len || 0)) seg.marks.push({ from: seg.len || 0, to: len, at: now });
    seg.len = len;
    if (!seg.marks.length) return;
    var walk = document.createTreeWalker(seg.node, 4), list = [], pos = 0, n;
    while ((n = walk.nextNode())) { list.push([n, pos]); pos += n.length; }
    list.forEach(function (it) {
      for (var i = seg.marks.length - 1; i >= 0; i--) {
        var m = seg.marks[i], a = Math.max(0, m.from - it[1]), b = Math.min(it[0].length, m.to - it[1]);
        if (a >= b) continue;
        var part = it[0].splitText(a); part.splitText(b - a);
        var s = el('span', 'w'); s.style.animationDelay = (m.at - now) + 'ms';
        part.parentNode.insertBefore(s, part); s.appendChild(part);
      }
    });
  }
  // reveal text a little per frame so bursts from the network read as a steady flow
  function tick() {
    frame = 0;
    var seg = textSeg;
    if (!seg || seg.shown >= seg.raw.length) return;
    seg.shown = calm ? seg.raw.length : Math.min(seg.raw.length, seg.shown + Math.max(3, Math.ceil((seg.raw.length - seg.shown) / 10)));
    paint(seg); if (!calm) softIn(seg); scroll();
    if (seg.shown < seg.raw.length) frame = requestAnimationFrame(tick);
  }
  function closeText() {
    closeThought();
    if (!textSeg) return;
    textSeg.shown = textSeg.raw.length; paint(textSeg);
    textSeg.node.classList.remove('typing');
    textSeg = null;
  }

  function endLive() {
    if (!liveRoot) return;
    closeText();
    Object.keys(stepEls).forEach(function (k) { var st = stepEls[k]; if (st.data.status === 'running') { st.data.status = 'stopped'; st.refresh(); } });
    settle(runView, Math.round((Date.now() - startedAt) / 1000));
    clearInterval(ticker);
    if (statusEl) statusEl.remove();
    liveRoot.classList.remove('live');
    liveRoot = statusEl = null;
    running = false; runId = null; planBox.disabled = false; loadModels();
    updateSendIcon();
  }

  function onEvent(ev) {
    if (!ev || !ev.type || !liveRoot) return;
    if (ev.type === 'status') setStatus(ev.text);
    else if (ev.type === 'thought') {
      if (textSeg) closeText();
      if (!thought) { thought = makeThought(''); append(thought.node); }
      thought.raw += ev.delta || ''; thought.paint(true); scroll();
    }
    else if (ev.type === 'text') {
      closeThought();
      if (!textSeg) {
        textSeg = { node: el('div', 'item say md typing'), raw: '', shown: 0 };
        append(textSeg.node); setStatus('Writing');
      }
      textSeg.raw += ev.delta || '';
      if (!frame) frame = requestAnimationFrame(tick);
    } else if (ev.type === 'block') {
      var b = ev.block || {};
      closeText();
      if (b.type === 'command' || b.type === 'tool' || b.type === 'note') { var s = makeStep(b); stepEls[b.id] = s; append(s.node); }
      else { var n = makeBlock(b); if (n) append(n); }
      scroll();
    } else if (ev.type === 'block_patch' || ev.type === 'output' || ev.type === 'block_end') {
      var st = stepEls[ev.id];
      if (!st) return;
      if (ev.type === 'output') st.data.output = (st.data.output || '') + (ev.chunk || '');
      if (ev.patch) Object.assign(st.data, ev.patch);
      if (ev.type === 'block_end' && st.data.status === 'running') st.data.status = 'done';
      st.refresh();
      scroll();
    } else if (ev.type === 'error') {
      closeText(); append(makeBlock(ev)); scroll();
    } else if (ev.type === 'done') {
      endLive(); scroll(); loadConvs();
      if (es) { es.close(); es = null; }
    }
  }

  // leave the view without stopping the agent
  function detach() {
    gen++;
    if (es) { es.close(); es = null; }
    endLive();
  }
  function stopRun() {
    stopWanted = true; setStatus('Stopping');
    if (runId) api('/api/runs/' + runId + '/stop', { method: 'POST', body: {} }).catch(function (e) { toast(e.message); });
  }

  function listen(id) {
    if (es) es.close();
    runId = id;
    es = new EventSource('/api/runs/' + id + '/events');
    es.onmessage = function (e) { try { onEvent(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    es.onerror = function () {
      if (es && es.readyState === 2) { endLive(); toast('Lost the live connection. Reopen the chat to see the result.'); }
    };
  }

  var SEND = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
  function updateSendIcon() {
    sendBtn.innerHTML = running ? '<span class="stop"></span>' : SEND;
    sendBtn.setAttribute('aria-label', running ? 'Stop' : 'Send');
  }

  function send() {
    var text = input.value.trim();
    if (running || (!text && !atts.length)) return;
    if (uploading) return toast('Wait for uploads to finish');
    var sent = atts.map(function (a) { return { name: a.name, path: a.path, size: a.size }; });
    var payload = { plan: planBox.checked, model: modelBox.value || undefined, message: text, conversationId: convId, attachments: sent };
    addUser(text, sent);
    input.value = ''; autoSize(); atts = []; renderAtts();
    beginLive();
    var mine = gen;
    api('/api/chat', { method: 'POST', body: payload }).then(function (r) {
      loadConvs();
      if (mine !== gen) return;
      convId = r.conversationId;
      $('#title').textContent = r.title || 'Chat';
      listen(r.runId);
      if (stopWanted) stopRun();
    }).catch(function (e) {
      if (mine !== gen) return toast(e.message);
      append(el('div', 'item err-card', e.message));
      endLive();
    });
  }

  // ---------- attachments ----------
  function renderAtts() {
    var box = $('#atts'); box.innerHTML = '';
    atts.forEach(function (a) {
      var t = tile(a);
      if (!a.path) { t.classList.add('loading'); var bar = el('i', 'bar'); bar.style.width = (a.progress || 0) + '%'; t.appendChild(bar); a.bar = bar; }
      var x = el('button', 'tile-x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Remove ' + a.name);
      x.onclick = function () { atts.splice(atts.indexOf(a), 1); if (a.xhr) a.xhr.abort(); if (a.local) URL.revokeObjectURL(a.local); renderAtts(); };
      t.appendChild(x); box.appendChild(t);
    });
  }
  function uploadFiles(files) {
    Array.prototype.forEach.call(files, function (f) {
      var a = { name: f.name, size: f.size, progress: 0 }, xhr = new XMLHttpRequest(), fd = new FormData();
      if (isImg(f.name)) a.local = URL.createObjectURL(f);
      a.xhr = xhr; atts.push(a); uploading++; fd.append('files', f);
      function fail(msg) { var i = atts.indexOf(a); if (i > -1) atts.splice(i, 1); toast(msg); }
      xhr.open('POST', '/api/files/upload');
      xhr.upload.onprogress = function (e) { if (e.lengthComputable) { a.progress = Math.round(e.loaded / e.total * 100); if (a.bar) a.bar.style.width = a.progress + '%'; } };
      xhr.onload = function () {
        var r = {}; try { r = JSON.parse(xhr.responseText); } catch (_) {}
        var u = (r.files || [])[0];
        if (xhr.status === 200 && u) { a.name = u.name; a.path = u.path; a.size = u.size; } else fail(r.error || 'Upload failed');
      };
      xhr.onerror = function () { fail('Upload failed. Check your connection.'); };
      xhr.onloadend = function () { uploading--; delete a.xhr; renderAtts(); };
      xhr.send(fd);
      renderAtts();
    });
  }
  $('#plus').onclick = function (e) {
    e.stopPropagation();
    var m = $('#plus-menu'); m.hidden = !m.hidden;
  };
  document.addEventListener('click', function () { $('#plus-menu').hidden = true; });
  $('#plus-menu').onclick = function (e) { e.stopPropagation(); };
  Array.prototype.forEach.call(document.querySelectorAll('#plus-menu [data-pick]'), function (btn) {
    btn.onclick = function () {
      $('#plus-menu').hidden = true;
      var id = btn.getAttribute('data-pick');
      if (id === 'file') $('#in-file').click();
      if (id === 'photo') $('#in-photo').click();
      if (id === 'camera') $('#in-camera').click();
    };
  });
  ['in-file', 'in-photo', 'in-camera'].forEach(function (id) {
    $('#' + id).onchange = function () { if (this.files) uploadFiles(this.files); this.value = ''; };
  });

  // ---------- composer ----------
  function autoSize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 180) + 'px';
  }
  input.addEventListener('input', autoSize);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
  });
  sendBtn.onclick = function () { if (running) stopRun(); else send(); };
  updateSendIcon();

  Array.prototype.forEach.call(document.querySelectorAll('.chip'), function (c) {
    c.onclick = function () { input.value = c.textContent; autoSize(); input.focus(); };
  });

  // ---------- sheets ----------
  function openSheet(title) {
    $('#modal').hidden = false;
    $('#sheet-title').textContent = title;
    var body = $('#sheet-body'); body.innerHTML = '';
    return body;
  }
  $('#sheet-x').onclick = function () { $('#modal').hidden = true; };
  $('#modal').onclick = function (e) { if (e.target === $('#modal')) $('#modal').hidden = true; };

  $('#open-files').onclick = function () {
    document.body.classList.remove('menu');
    var body = openSheet('Files');
    body.appendChild(el('p', 'muted', 'Sandbox files live in Google\'s environment. Local uploads appear here and are synced when you chat.'));
    api('/api/files?path=').then(function (r) {
      var list = el('div');
      (r.items || []).forEach(function (f) {
        var row = el('div', 'setrow');
        row.appendChild(el('b', '', f.name + (f.type === 'dir' ? '/' : '')));
        if (f.type !== 'dir') {
          var a = el('a', 'btn', 'Download');
          a.href = '/api/files/download?path=' + encodeURIComponent(f.name);
          row.appendChild(a);
        }
        list.appendChild(row);
      });
      if (!list.childNodes.length) list.appendChild(el('p', 'muted', 'No files yet.'));
      body.appendChild(list);
    }).catch(function (e) { body.appendChild(el('p', '', e.message)); });
  };

  $('#open-settings').onclick = function () {
    document.body.classList.remove('menu');
    var body = openSheet('Settings');
    api('/api/me').then(function (me) {
      function group(name) { body.appendChild(el('h4', 'setlabel', name)); var g = el('div', 'setgroup'); body.appendChild(g); return g; }
      function row(g, title, sub, control) {
        var r = el('div', 'setrow'), l = el('div');
        l.appendChild(el('b', '', title)); l.appendChild(el('p', '', sub)); r.appendChild(l);
        if (control) r.appendChild(control);
        g.appendChild(r);
      }
      var out = el('a', 'btn', 'Log out'); out.href = '/logout';
      row(group('Account'), 'Signed in', me.email, out);
      var seg = el('div', 'seg'), curT = document.documentElement.dataset.theme;
      ['dark', 'light'].forEach(function (t) {
        var b = el('button', curT === t ? 'on' : '', t === 'dark' ? 'Dark' : 'Light'); b.type = 'button';
        b.onclick = function () {
          setTheme(t);
          Array.prototype.forEach.call(seg.children, function (x) { x.classList.toggle('on', x === b); });
          api('/api/me/settings', { method: 'PATCH', body: { theme: t } }).catch(function () {});
        };
        seg.appendChild(b);
      });
      row(group('Appearance'), 'Theme', 'How Axon looks on this device', seg);
      var agent = group('Agent');
      row(agent, 'Sandbox', 'Agent 1 runs commands automatically in its own Google Antigravity sandbox.');
      row(agent, 'Plan mode', 'Tick the box under the message field to plan without changing files.');
    }).catch(function (e) { body.appendChild(el('p', '', e.message)); });
  };

  $('#new').onclick = newChat;
  $('#menu').onclick = function () { document.body.classList.toggle('menu'); };
  $('#scrim').onclick = function () { document.body.classList.remove('menu'); };

  loadConvs();
  showEmpty();
  api('/api/conversations').then(function (r) { if (r.activeConvId) loadConv(r.activeConvId); }).catch(function () {});
  loadModels();
})();
