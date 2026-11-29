/* Start the first saved portfolio read while the dashboard assets load. */
(() => {
  const headers = { Accept: 'text/event-stream' };
  const urlFor = ({ selection, date, layout, force }) => {
    const params = new URLSearchParams({ wire: '1', progress: '1', view: 'dashboard', selection, date, layout,
      [force ? 'refresh' : 'preview']: '1' });
    return `/api/domain/invage/dashboard?${params}`;
  };
  const fetchSaved = (url, signal) => fetch(url, { credentials: 'include', signal, headers });
  const initialSelection = new URLSearchParams(location.search).get('channel') ||
    new URLSearchParams(location.hash.slice(1)).get('channel') || 'all';

  let initial;
  const initialLayout = document.currentScript?.dataset.initialLayout;
  if (initialLayout) {
    const url = urlFor({ selection: initialSelection.trim() || 'all', date: 'live', layout: initialLayout });
    const controller = new AbortController();
    const response = fetchSaved(url, controller.signal);
    void response.catch(() => {});
    initial = { url, response, controller };
    window.addEventListener('pagehide', () => controller.abort(), { once: true });
  }

  function read(scope, signal) {
    const url = urlFor(scope);
    const boot = initial;
    initial = undefined;
    if (boot?.url === url) {
      if (signal.aborted) boot.controller.abort(signal.reason);
      else signal.addEventListener('abort', () => boot.controller.abort(signal.reason), { once: true });
      return boot.response;
    }
    boot?.controller.abort();
    return fetchSaved(url, signal);
  }

  globalThis.DashboardDataRequest = Object.freeze({ read });
})();
