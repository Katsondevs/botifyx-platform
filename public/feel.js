'use strict';
(function () {
  var $ = function (s) { return document.querySelector(s); };
  // model picker: our own sheet in place of the phone's native list
  var sel = $('#model'), btn = document.createElement('button');
  btn.id = 'model-btn'; btn.type = 'button'; sel.after(btn);
  function label() { var o = sel.options[sel.selectedIndex]; btn.hidden = !o; btn.textContent = o ? o.textContent.replace('Gemini ', '') + ' ▾' : ''; }
  new MutationObserver(function () { setTimeout(label); }).observe(sel, { childList: true, attributes: true });
  sel.addEventListener('change', label); label();
  btn.onclick = function () {
    var body = $('#sheet-body'); $('#sheet-title').textContent = 'Model'; body.textContent = '';
    Array.prototype.forEach.call(sel.options, function (o) {
      var row = document.createElement('button'); row.type = 'button';
      row.className = 'model-row' + (o.value === sel.value ? ' on' : '');
      row.textContent = o.textContent + (o.value === sel.value ? '  ✓' : '');
      row.onclick = function () { sel.value = o.value; sel.dispatchEvent(new Event('change')); $('#modal').hidden = true; };
      body.appendChild(row);
    });
    $('#modal').hidden = false;
  };
  // swipe the sidebar left, or drag a sheet down, to close
  function drag(el, horizontal, handle, close) {
    var start = null, d = 0;
    handle.addEventListener('touchstart', function (e) { start = e.touches[0]; d = 0; }, { passive: true });
    handle.addEventListener('touchmove', function (e) {
      if (!start) return;
      var x = e.touches[0].clientX - start.clientX, y = e.touches[0].clientY - start.clientY;
      d = horizontal ? Math.min(0, x) : Math.max(0, y);
      if (horizontal && Math.abs(y) > Math.abs(x)) d = 0;
      el.style.transition = 'none'; el.style.transform = d ? (horizontal ? 'translateX(' : 'translateY(') + d + 'px)' : '';
    }, { passive: true });
    function end() { if (!start) return; start = null; el.style.transition = ''; el.style.transform = ''; if (Math.abs(d) > 70) close(); d = 0; }
    handle.addEventListener('touchend', end); handle.addEventListener('touchcancel', end);
  }
  drag($('#side'), true, $('#side'), function () { document.body.classList.remove('menu'); });
  drag($('#modal .sheet'), false, $('#modal .sheet-head'), function () { $('#modal').hidden = true; });
})();
