/* WebbiOS Dashboard Boot Guard (U1 / EX-71-CORE-04) — blocking external script in <head>, zero inline JS (CSP-safe) */
(function () {
  'use strict';

  var AUTO_RELOAD_KEY = 'wb_boot_guard_auto_reloaded_v1';
  var WATCHDOG_MS = 12000;
  var PER_REQUEST_TIMEOUT_MS = 10000;
  var MAX_RELOAD_WAIT_MS = 15000;
  var rendered = false;

  function isVietnamese() {
    try {
      var userLang =
        (window.localStorage && window.localStorage.getItem('webbios_user_language')) ||
        (window.localStorage && window.localStorage.getItem('i18nextLng')) ||
        '';
      if (userLang) return userLang.toLowerCase().indexOf('vi') === 0;
      var nav = (navigator.language || (navigator.languages && navigator.languages[0]) || 'vi').toLowerCase();
      return nav.indexOf('vi') === 0;
    } catch (_e) {
      return true;
    }
  }

  function fetchWithTimeout(url, opts, timeoutMs) {
    if (typeof window.fetch !== 'function') return Promise.resolve();
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      timer = setTimeout(function () {
        try {
          ctrl.abort();
        } catch (_e) {
          // ignore
        }
      }, timeoutMs || PER_REQUEST_TIMEOUT_MS);
    }
    var init = {
      cache: (opts && opts.cache) || 'reload',
      credentials: 'same-origin',
    };
    if (ctrl) init.signal = ctrl.signal;
    return window
      .fetch(url, init)
      .catch(function () {
        return null;
      })
      .finally(function () {
        if (timer !== null) clearTimeout(timer);
      });
  }

  function collectInterfaceAssetUrls() {
    var urls = ['/index.html', '/'];
    var seen = { '/index.html': true, '/': true };
    try {
      var scripts = document.querySelectorAll('script[src]');
      for (var i = 0; i < scripts.length; i += 1) {
        var s = scripts[i].getAttribute('src');
        if (s && s.indexOf('/assets/') !== -1 && !seen[s]) {
          seen[s] = true;
          urls.push(s);
        }
      }
      var links = document.querySelectorAll('link[rel="stylesheet"][href], link[rel="modulepreload"][href]');
      for (var j = 0; j < links.length; j += 1) {
        var h = links[j].getAttribute('href');
        if (h && h.indexOf('/assets/') !== -1 && !seen[h]) {
          seen[h] = true;
          urls.push(h);
        }
      }
    } catch (_e) {
      // ignore DOM query errors
    }
    return urls;
  }

  function refreshAssetsThenReload() {
    var reloaded = false;
    function doReloadOnce() {
      if (reloaded) return;
      reloaded = true;
      window.location.reload();
    }

    // Hard 15-second upper bound so a hung request can NEVER keep the Reload button stuck (U1-4)
    var hardTimer = setTimeout(doReloadOnce, MAX_RELOAD_WAIT_MS);

    var urls = collectInterfaceAssetUrls();
    var tasks = [];
    if (typeof window.fetch === 'function') {
      tasks.push(
        fetchWithTimeout('/assets-manifest.json', { cache: 'reload' }, PER_REQUEST_TIMEOUT_MS)
          .then(function (r) {
            return r && r.ok ? r.json().catch(function () { return null; }) : null;
          })
          .then(function (manifest) {
            if (manifest && Array.isArray(manifest.files)) {
              var extra = [];
              for (var k = 0; k < manifest.files.length; k += 1) {
                var f = manifest.files[k];
                if (f && typeof f.path === 'string' && f.path.indexOf('/assets/') === 0) {
                  extra.push(fetchWithTimeout(f.path, { cache: 'reload' }, PER_REQUEST_TIMEOUT_MS));
                }
              }
              return Promise.all(extra);
            }
            return null;
          })
          .catch(function () {})
      );
      for (var i = 0; i < urls.length; i += 1) {
        tasks.push(fetchWithTimeout(urls[i], { cache: 'reload' }, PER_REQUEST_TIMEOUT_MS));
      }
    }
    Promise.all(tasks).finally(function () {
      clearTimeout(hardTimer);
      doReloadOnce();
    });
  }

  function renderFallbackOverlay() {
    if (rendered) return;
    rendered = true;

    function mountOverlay() {
      var root = document.getElementById('root') || document.body;
      if (!root) return;

      var vi = isVietnamese();
      var message = vi
        ? 'Giao diện chưa tải xong. Hãy tải lại trang.'
        : 'The interface did not finish loading. Please reload the page.';
      var btnLabel = vi ? 'Tải lại trang' : 'Reload page';

      root.innerHTML = '';
      var wrap = document.createElement('div');
      wrap.setAttribute('role', 'alert');
      wrap.setAttribute('data-testid', 'boot-guard-fallback');
      wrap.style.cssText =
        'min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f8fafc;color:#0f172a;font-family:system-ui,-apple-system,sans-serif;';

      var card = document.createElement('div');
      card.style.cssText =
        'max-width:440px;width:100%;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;box-shadow:0 1px 3px rgba(0,0,0,0.06);text-align:center;';

      var p = document.createElement('p');
      p.setAttribute('data-testid', 'boot-guard-message');
      p.style.cssText = 'margin:0 0 16px 0;font-size:15px;line-height:1.5;font-weight:500;';
      p.textContent = message;

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-testid', 'boot-guard-reload-btn');
      btn.style.cssText =
        'display:inline-flex;align-items:center;justify-content:center;padding:10px 18px;border-radius:8px;border:none;background:#2563eb;color:#ffffff;font-size:14px;font-weight:600;cursor:pointer;';
      btn.textContent = btnLabel;
      btn.addEventListener('click', function () {
        btn.disabled = true;
        refreshAssetsThenReload();
      });

      card.appendChild(p);
      card.appendChild(btn);
      wrap.appendChild(card);
      root.appendChild(wrap);
    }

    if (document.getElementById('root') || document.body) {
      mountOverlay();
    } else {
      document.addEventListener('DOMContentLoaded', mountOverlay, { once: true });
    }
  }

  function handleBootFailure(skipAutoReload) {
    if (window.__WEBBIOS_BOOT_OK__ === true) return;
    var alreadyAutoReloaded = false;
    try {
      alreadyAutoReloaded = window.sessionStorage && window.sessionStorage.getItem(AUTO_RELOAD_KEY) === '1';
    } catch (_e) {
      alreadyAutoReloaded = true;
    }

    if (!skipAutoReload && !alreadyAutoReloaded) {
      try {
        if (window.sessionStorage) window.sessionStorage.setItem(AUTO_RELOAD_KEY, '1');
      } catch (_e) {
        // ignore storage failure
      }
      renderFallbackOverlay();
      refreshAssetsThenReload();
      return;
    }

    renderFallbackOverlay();
  }

  function isMainStylesheetApplied() {
    try {
      var hasBuiltStylesheet = Boolean(document.querySelector('link[rel="stylesheet"][href*="/assets/"]'));
      if (!hasBuiltStylesheet) return true;
      var wsBg = window.getComputedStyle(document.documentElement).getPropertyValue('--ws-bg');
      return typeof wsBg === 'string' && wsBg.trim().length > 0;
    } catch (_e) {
      return true;
    }
  }

  window.__WEBBIOS_SHOW_BOOT_ERROR__ = function (opts) {
    handleBootFailure(Boolean(opts && opts.skipAutoReload));
  };

  window.__WEBBIOS_CLEAR_BOOT_OK__ = function () {
    window.__WEBBIOS_BOOT_OK__ = false;
    rendered = false;
  };

  window.__WEBBIOS_MARK_BOOT_OK__ = function () {
    // U1-2: Do NOT mark boot OK if the main stylesheet failed to apply (e.g. 200 HTML served as CSS)
    if (!isMainStylesheetApplied()) {
      handleBootFailure(false);
      return;
    }
    window.__WEBBIOS_BOOT_OK__ = true;
    try {
      if (window.sessionStorage) window.sessionStorage.removeItem(AUTO_RELOAD_KEY);
    } catch (_e) {
      // ignore
    }
  };

  // Capture script/module/stylesheet load failures immediately (runs in <head> BEFORE module script — U1-1)
  window.addEventListener(
    'error',
    function (ev) {
      if (window.__WEBBIOS_BOOT_OK__ === true) return;
      var target = ev && ev.target;
      if (target && target !== window && (target.tagName === 'SCRIPT' || target.tagName === 'LINK')) {
        var src = target.getAttribute('src') || target.getAttribute('href') || '';
        if (src.indexOf('/assets/') !== -1 || src.indexOf('/src/main') !== -1) {
          handleBootFailure(false);
        }
        return;
      }
      if (ev && ev.message && /Unexpected token '<'|Failed to fetch dynamically imported module|Importing a module script failed/i.test(ev.message)) {
        handleBootFailure(false);
      }
    },
    true
  );

  window.addEventListener('unhandledrejection', function (ev) {
    if (window.__WEBBIOS_BOOT_OK__ === true) return;
    var reason = ev && ev.reason;
    var msg = reason && (reason.message || String(reason)) ? String(reason.message || reason) : '';
    if (/Failed to fetch dynamically imported module|Importing a module script failed|Unexpected token '<'|error loading dynamically imported module/i.test(msg)) {
      handleBootFailure(false);
    }
  });

  // U1-2: After load event, verify main stylesheet actually applied (catches 200 HTML served for style-*.css)
  window.addEventListener('load', function () {
    if (!isMainStylesheetApplied()) {
      window.__WEBBIOS_BOOT_OK__ = false;
      handleBootFailure(false);
    }
  });

  // Watchdog: if root is still completely empty after WATCHDOG_MS, never leave a blank page
  setTimeout(function () {
    if (window.__WEBBIOS_BOOT_OK__ === true) return;
    var root = document.getElementById('root');
    if (root && root.childElementCount === 0 && (root.textContent || '').trim().length === 0) {
      handleBootFailure(false);
    }
  }, WATCHDOG_MS);
})();
