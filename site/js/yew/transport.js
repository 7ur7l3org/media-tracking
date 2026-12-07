// site/js/yew/transport.js
// Pluggable fetch transport seam (direct / CORS proxy / future Wisp+Epoxy).
// Pure ES module: works in browser, Node/Termux, or Cloudflare Workers.

export function createTransport({ fetchImpl = globalThis.fetch.bind(globalThis), corsProxy = '', defaultHeaders = {} } = {}) {
  return async function request(url, options = {}) {
    const targetUrl = options.useCorsProxy && corsProxy ? `${corsProxy}${url}` : url;
    const headers = { ...defaultHeaders, ...(options.headers || {}) };
    const { timeoutMs, useCorsProxy, signal: externalSignal, ...fetchOpts } = options;

    if (!timeoutMs && !externalSignal) {
      return fetchImpl(targetUrl, { ...fetchOpts, headers });
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(externalSignal?.reason || new Error('Aborted'));
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason || new Error('Aborted'));
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = timeoutMs
      ? setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs)
      : null;
    try {
      return await fetchImpl(targetUrl, { ...fetchOpts, headers, signal: controller.signal });
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };
}
