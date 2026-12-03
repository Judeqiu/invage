import type { RequestHandler } from 'express';

/** Critical header layout belongs to the host document, before any iframe loads. */
const tradingShellCss = `
.trading-shell .trading-header { font-family:"Proxima Nova",Arial,Verdana,sans-serif; }
.trading-shell .trading-brand { max-width:220px; }
.trading-shell .trading-brand img { width:220px; height:61px; object-fit:cover; object-position:center; }
@media(max-width:700px) {
  .trading-shell .trading-brand { max-width:165px; }
  .trading-shell .trading-brand img { width:165px; height:46px; }
  /* The floating Feedback control lives outside the fixed shell at z-index 45. */
  .trading-shell:has(.trading-more[open]) { z-index:46; }
}
`;

// Match the landing handoff in Utarus's login embed. An explicit document URL
// already chose its destination, so the SPA must not apply its default later.
const tradingShellEntry = `<script>
  if (window === window.top) {
    if (location.pathname !== '/' || new URLSearchParams(location.search).get('c')?.trim()) {
      try { sessionStorage.setItem('utarus_default_landed', '1'); } catch { /* Storage is unavailable. */ }
    }

    // Events in embedded reports don't reach the shell's outside-click listener.
    const dismissMore = event => {
      const shell = event.currentTarget.defaultView?.frameElement?.closest('.trading-shell');
      const menu = shell?.querySelector('.trading-more[open]');
      if (menu) menu.open = false;
    };
    document.addEventListener('load', event => {
      const frame = event.target;
      if (frame instanceof HTMLIFrameElement && frame.matches('.trading-shell .domain-page-frame')) {
        frame.contentDocument?.addEventListener('pointerdown', dismissMore, true);
        frame.contentDocument?.addEventListener('focusin', dismissMore);
      }
    }, true);
  }
</script>`;

/** Add Velovest's entry handling and critical layout to the framework SPA. */
export const tradingShellFirstPaint: RequestHandler = (_req, res, next) => {
  const send = res.send;
  res.send = function (body) {
    if (typeof body === 'string' && body.includes('<div id="root"></div>') && body.includes('</head>')) {
      body = body.replace('</head>', `<style id="velovest-trading-shell">${tradingShellCss}</style>${tradingShellEntry}</head>`);
    }
    return send.call(this, body);
  };
  next();
};
