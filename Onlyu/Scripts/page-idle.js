// Onlyu — page-idle.js
// Injection: document start, main frame, page world. Must load before the scripts using it.
// Spec: docs/USERSCRIPTS.md §10.
//
// Repeating timers registered here rest while native says nobody can see this web view (a
// closed video's page, or Home under a fullscreen video). Scripts fall back to setInterval
// when this helper is missing. Taps, media events and observers are not affected.
(function () {
  'use strict';
  var VERSION = '0.1.0';
  if (window.__onlyuPage) { return; }

  var timers = [];
  var idle = false;

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function start(timer) { timer.id = setInterval(timer.fn, timer.ms); }

  window.__onlyuPage = {
    version: VERSION,
    every: function (fn, ms) {
      var timer = { fn: fn, ms: ms, id: null };
      timers.push(timer);
      if (!idle) { start(timer); }
    },
    setIdle: function (next) {
      next = !!next;
      if (next === idle) { return; }
      idle = next;
      for (var i = 0; i < timers.length; i++) {
        var timer = timers[i];
        if (idle) {
          clearInterval(timer.id);
          timer.id = null;
        } else {
          // Catch up at once, then carry on.
          try { timer.fn(); } catch (e) {}
          start(timer);
        }
      }
      post({ type: 'log', script: 'page-idle', level: 'debug', message: (idle ? 'idle' : 'awake') + ' (' + timers.length + ' timers)' });
    },
    isIdle: function () { return idle; }
  };

  post({ type: 'scriptInstalled', script: 'page-idle', version: VERSION });
})();
