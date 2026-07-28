// Junior Presence — web↔native bridge.
// Loaded from disk and evaluated by PresenceOverlay on each page load, so it can be
// iterated freely without rebuilding the app (just toggle the overlay off/on to reload).
(function () {
  var B = (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.bridge) || null;

  // event channel (web → native): __presenceEmit('tapToTalk'), ('log',{...}), ('diag',{...}), ...
  window.__presenceEmit = function (name, data) {
    if (B) { try { B.postMessage({ type: 'event', name: name, data: data || null }); } catch (e) {} }
  };

  // ---------- the overlay is pure presence: hide the prototype's dev chrome ----------
  // The floating overlay shows only the orb + presence layers, all backend-driven. The dev
  // controls rail + state sheet from the prototype do NOT belong here (they move to a separate page).
  try {
    var st = document.createElement('style');
    st.textContent = '[data-jchrome]{display:none!important}';
    (document.head || document.documentElement).appendChild(st);
  } catch (e) {}

  // ---------- strip the prototype's fake app-surfaces (editor/doc/video mocks) ----------
  // Those are full-screen sibling layers BEHIND the HUD, meant to demo the overlay over a fake app.
  // On the real transparent overlay we want the actual screen behind — so hide any full-screen
  // element that isn't the HUD, its contents, or its ancestors. Re-applied on re-render.
  function stripSurfaces() {
    var hud = document.querySelector('[data-jhud]');
    if (!hud) return;
    var big = 0.6 * window.innerWidth * window.innerHeight;
    var all = document.querySelectorAll('body *');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el === hud || hud.contains(el) || el.contains(hud)) continue;   // keep HUD + its contents + ancestors
      if (el.closest('[data-jchrome]')) continue;
      var r = el.getBoundingClientRect();
      if (r.width * r.height >= big && el.style.display !== 'none') el.style.display = 'none';
    }
  }
  var _st;
  var mo = new MutationObserver(function () { clearTimeout(_st); _st = setTimeout(stripSurfaces, 30); });
  try {
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
  } catch (e) {}
  stripSurfaces();

  // ---------- console + error capture → native log (ground truth for render bugs) ----------
  function relay(level, args) {
    try {
      var msg = Array.prototype.map.call(args, function (a) {
        try { return typeof a === 'string' ? a : JSON.stringify(a); } catch (e) { return String(a); }
      }).join(' ');
      window.__presenceEmit('log', { level: level, msg: msg.slice(0, 600) });
    } catch (e) {}
  }
  ['error', 'warn', 'log'].forEach(function (k) {
    var orig = console[k];
    console[k] = function () { relay(k, arguments); if (orig) orig.apply(console, arguments); };
  });
  window.addEventListener('error', function (e) {
    window.__presenceEmit('js-error', { msg: (e.message || '?') + ' @ ' + (e.filename || '') + ':' + (e.lineno || '') });
  });
  window.addEventListener('unhandledrejection', function (e) {
    window.__presenceEmit('js-error', { msg: 'promise: ' + (e.reason && (e.reason.message || e.reason)) });
  });

  // (native blur sheet disabled — using the CSS orbSheetStyle in JuniorOrb per the design)

  // ---------- click-through: interactive islands ----------
  // Everything defaults to pointer-events:none (the wrapper). Interactive bits explicitly set
  // pointer-events:auto. We report the TOP of each auto subtree, and — critically — DROP any rect
  // that covers most of the screen (that's a wrapper leaking auto, never a real hit target). This
  // guarantees the Mac stays clickable even if some element is wrongly interactive.
  function autoPE(el) { return getComputedStyle(el).pointerEvents === 'auto'; }
  function collectRects() {
    var out = [], vw = window.innerWidth, vh = window.innerHeight, maxArea = 0.6 * vw * vh;
    var all = document.querySelectorAll('body *');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'CANVAS') continue;
      if (!autoPE(el)) continue;
      var p = el.parentElement;
      if (p && p !== document.body && autoPE(p)) continue;   // only the island top
      var r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (r.width * r.height > maxArea) continue;             // drop full-screen leakage → stays click-through
      if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
      out.push({ x: r.left, y: r.top, w: r.width, h: r.height });
    }
    return out;
  }
  var lastJSON = '';
  function tick() {
    if (B) {
      var rects = collectRects();
      var json = JSON.stringify(rects);
      if (json !== lastJSON) { lastJSON = json; try { B.postMessage({ type: 'rects', rects: rects }); } catch (e) {} }
    }
    setTimeout(function () { requestAnimationFrame(tick); }, 40);   // ~25fps, cheap
  }
  requestAnimationFrame(tick);

  // ---------- one-shot diagnostic: what actually rendered + what's eating clicks ----------
  setTimeout(function () {
    try {
      var vw = window.innerWidth, vh = window.innerHeight, bigAuto = [];
      document.querySelectorAll('body *').forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (r.width * r.height > 0.6 * vw * vh && autoPE(el)) {
          var id = el.getAttribute('data-jhud') != null ? '[jhud]' :
                   el.getAttribute('data-jchrome') != null ? '[jchrome]' : el.tagName.toLowerCase();
          bigAuto.push(id + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
        }
      });
      window.__presenceEmit('diag', {
        canvases: document.querySelectorAll('canvas').length,
        orbTile: !!document.querySelector('[data-jorb],[data-orb]'),
        jhud: !!document.querySelector('[data-jhud]'),
        islands: collectRects().length,
        bigAutoEls: bigAuto.slice(0, 6)
      });
    } catch (e) { window.__presenceEmit('js-error', { msg: 'diag: ' + e }); }
  }, 1700);

  // ---------- state API (native → web) — filled once wiring lands ----------
  window.__presence = window.__presence || {};

  window.__presenceEmit('bridgeReady');
})();
