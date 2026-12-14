// AI Hub Sync: content script on the AI Hub dashboard.
// A plain click on a pin is handed to the extension, which reuses this window's claude.ai tab
// instead of opening a new tab each time. (A web page can't do that itself: claude.ai's
// Cross-Origin-Opener-Policy clears tab names, so target="<name>" never finds the old tab.)
// Modifier clicks, middle clicks and anything the extension can't handle open normally.
(function () {
  'use strict';
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target instanceof Element ? e.target.closest('a.row-main[href]') : null;
    if (!a || !a.href.startsWith('https://claude.ai/')) return;
    const url = a.href;
    e.preventDefault();
    try {
      chrome.runtime.sendMessage({ type: 'open-here', url }, (r) => {
        if (chrome.runtime.lastError || !r || !r.ok) window.open(url, '_blank', 'noopener');
      });
    } catch {
      // The extension was reloaded or removed since this page loaded.
      window.open(url, '_blank', 'noopener');
    }
  }, true);
})();
