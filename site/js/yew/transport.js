// site/js/yew/transport.js
// Pluggable fetch transport seam (direct / CORS proxy / future Wisp+Epoxy).
// Pure ES module: works in browser, Node/Termux, or Cloudflare Workers.
// ZERO artificial request timeouts — slow mobile connections must never be aborted by client timers.

export function createTransport({ fetchImpl = globalThis.fetch.bind(globalThis), corsProxy = '', defaultHeaders = {} } = {}) {
  return async function request(url, options = {}) {
    const targetUrl = options.useCorsProxy && corsProxy ? `${corsProxy}${url}` : url;
    const headers = { ...defaultHeaders, ...(options.headers || {}) };
    const { timeoutMs: _ignored, useCorsProxy, signal, ...fetchOpts } = options;
    return fetchImpl(targetUrl, { ...fetchOpts, headers, ...(signal ? { signal } : {}) });
  };
}
