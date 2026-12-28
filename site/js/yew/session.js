// site/js/yew/session.js
// Single source of truth for session mode ('user' | 'share'), URL share parsing,
// storage/worker isolation boundaries, and read-only share navigation carry.

export function normalizeShareRepoUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return `https://github.com/${s}`;
  return '';
}

/**
 * Pure URL-only read-only share parser (zero sessionStorage, zero history.replaceState).
 * The URL itself (#pat=... and/or ?repos=...) is the sole source of truth.
 */
export function parseUrlShareSession(loc = typeof location !== 'undefined' ? location : null) {
  if (!loc) return null;
  try {
    const searchParams = new URLSearchParams(loc.search || '');
    const rawHash = (loc.hash || '').replace(/^#/, '');
    const hashParams = new URLSearchParams(rawHash);
    const pat = (hashParams.get('pat') || hashParams.get('token') || '').trim();
    const rawRepos = (searchParams.get('repos') || searchParams.get('repo') || '').trim();
    const shareRepos = rawRepos
      ? Array.from(new Set(rawRepos.split(',').map(normalizeShareRepoUrl).filter(Boolean)))
      : [];
    if (!pat && shareRepos.length === 0) return null;
    return {
      token: pat,
      authType: 'pat',
      storage: 'url',
      readOnlyShare: true,
      repo: shareRepos[0] || '',
      shareRepos,
      rawRepos,
    };
  } catch {
    return null;
  }
}

/**
 * Returns the active session boundary descriptor for this tab.
 * Every consumer (repo-client, boot, auth, debug-hud) reads from this single object
 * instead of scattering ad-hoc `if (readOnlyShare)` checks.
 */
export function getActiveSession(loc = typeof location !== 'undefined' ? location : null) {
  const shareLogin = parseUrlShareSession(loc);
  if (shareLogin) {
    return {
      kind: 'share',
      writable: false,
      fsName: 'ueue-share-fs',
      workerPrefix: 'ueue-repo-worker-share',
      allowLocalStorageFallback: false,
      login: shareLogin,
    };
  }
  return {
    kind: 'user',
    writable: true,
    fsName: 'repoFS',
    workerPrefix: 'ueue-repo-worker',
    allowLocalStorageFallback: true,
    login: null,
  };
}

let shareChromeInstalled = false;

/**
 * Installs URL-hash carry on internal same-origin clicks and the header badge
 * when running in read-only share mode. Idempotent across calls.
 */
export function installShareNavigationCarry() {
  if (shareChromeInstalled || typeof window === 'undefined' || typeof document === 'undefined') return;
  const session = getActiveSession();
  if (session.kind !== 'share') return;
  shareChromeInstalled = true;

  const share = session.login;
  window.currentLogin = share;
  document.documentElement.setAttribute('data-logged-in', '1');
  document.documentElement.setAttribute('data-readonly-share', '1');

  document.addEventListener('click', (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const a = ev.target?.closest?.('a[href]');
    if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
    const rawHref = a.getAttribute('href') || '';
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:')) return;
    let dest;
    try { dest = new URL(a.href, location.href); } catch { return; }
    if (dest.origin !== location.origin) return;
    if (share.rawRepos && !dest.searchParams.has('repos') && !dest.searchParams.has('repo')) {
      dest.searchParams.set('repos', share.rawRepos);
    }
    if (share.token && !dest.hash) {
      dest.hash = `pat=${encodeURIComponent(share.token)}`;
    }
    ev.preventDefault();
    location.href = dest.toString();
  });

  const showBadge = () => {
    const header = document.querySelector('header.site-header');
    if (!header || document.getElementById('readOnlyShareBanner')) return;
    const banner = document.createElement('span');
    banner.id = 'readOnlyShareBanner';
    banner.className = 'small-id';
    banner.style.cssText = 'margin-left:0.6rem;padding:0.15rem 0.45rem;border:1px solid var(--border,#444);border-radius:4px;font-size:0.75rem;';
    banner.textContent = 'read-only share';
    header.appendChild(banner);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', showBadge, { once: true });
  } else {
    showBadge();
  }
}
