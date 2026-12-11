// site/js/yew/github-auth.js
// Zero-trust GitHub App Device Flow + automatic sliding refresh token rotation,
// routed through Wisp + Epoxy-TLS (no backend client secret, no plaintext CORS proxy).

import { wispFetch, getWispUrl } from './wisp-http.js';

export const GITHUB_APP_CLIENT_ID   = 'Iv23lil2EblYR4yQVQdg';
export const GITHUB_APP_SLUG        = 'ueue-media-tracker';
export const GITHUB_APP_INSTALL_URL = `https://github.com/apps/${GITHUB_APP_SLUG}/installations/new`;

function formEncode(obj) {
  return Object.entries(obj)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

async function postGithubOAuth(url, params) {
  const res = await wispFetch(url, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'ueue-media-tracker',
    },
    body: formEncode(params),
  }, getWispUrl());
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`GitHub OAuth returned non-JSON (HTTP ${res.status}): ${text.slice(0, 120)}`);
  }
  if (!res.ok && !json.error) {
    throw new Error(`GitHub OAuth HTTP ${res.status}: ${text.slice(0, 120)}`);
  }
  return json;
}

/**
 * Step 1: Request a device_code + 8-char user_code from GitHub.
 */
export async function startDeviceFlow() {
  const data = await postGithubOAuth('https://github.com/login/device/code', {
    client_id: GITHUB_APP_CLIENT_ID,
  });
  if (data.error) {
    throw new Error(data.error_description || data.error);
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri || 'https://github.com/login/device',
    expiresIn: Number(data.expires_in) || 900,
    interval: Number(data.interval) || 5,
  };
}

/**
 * Step 2: Poll GitHub until the user approves the user_code in their browser.
 */
export async function pollDeviceToken({ deviceCode, interval = 5, expiresIn = 900, signal = null, onStatus = null }) {
  const deadline = Date.now() + expiresIn * 1000;
  let waitSec = Math.max(5, Number(interval) || 5);

  while (Date.now() < deadline) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, waitSec * 1000);
      if (signal) {
        if (signal.aborted) { clearTimeout(t); reject(new Error('Login cancelled')); return; }
        signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Login cancelled')); }, { once: true });
      }
    });
    if (signal?.aborted) throw new Error('Login cancelled');

    const data = await postGithubOAuth('https://github.com/login/oauth/access_token', {
      client_id: GITHUB_APP_CLIENT_ID,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });

    if (data.access_token) {
      const now = Date.now();
      return {
        token: data.access_token,
        expiresAt: data.expires_in ? now + Number(data.expires_in) * 1000 : null,
        refreshToken: data.refresh_token || null,
        refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : null,
      };
    }

    if (data.error === 'authorization_pending') {
      if (onStatus) onStatus('Waiting for approval on GitHub…');
      continue;
    }
    if (data.error === 'slow_down') {
      waitSec = (Number(data.interval) || (waitSec + 5));
      if (onStatus) onStatus(`Waiting for approval (polling every ${waitSec}s)…`);
      continue;
    }
    if (data.error === 'expired_token') {
      throw new Error('Device code expired — click Sign in with GitHub to try again.');
    }
    if (data.error === 'access_denied') {
      throw new Error('Sign-in was cancelled on GitHub.');
    }
    throw new Error(data.error_description || data.error || 'Unknown GitHub Device Flow error');
  }
  throw new Error('Device code timed out.');
}

/**
 * Silently rotates an expiring GitHub App user access token using its 6-month sliding refresh token.
 */
export async function refreshAccessToken(refreshToken) {
  if (!refreshToken) throw new Error('No refresh token available');
  const data = await postGithubOAuth('https://github.com/login/oauth/access_token', {
    client_id: GITHUB_APP_CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  if (!data.access_token) {
    throw new Error(data.error_description || data.error || 'Token refresh failed');
  }
  const now = Date.now();
  return {
    token: data.access_token,
    expiresAt: data.expires_in ? now + Number(data.expires_in) * 1000 : null,
    refreshToken: data.refresh_token || refreshToken,
    refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : null,
  };
}

/**
 * Lists all repositories the authenticated user has granted ueue-media-tracker access to.
 */
export async function listInstalledRepos(accessToken) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json',
  };
  const instRes = await fetch('https://api.github.com/user/installations', { headers });
  if (!instRes.ok) throw new Error(`Failed to list app installations (HTTP ${instRes.status})`);
  const instData = await instRes.json();
  const installations = instData.installations || [];

  const repos = [];
  for (const inst of installations) {
    const rRes = await fetch(`https://api.github.com/user/installations/${inst.id}/repositories?per_page=100`, { headers });
    if (!rRes.ok) continue;
    const rData = await rRes.json();
    for (const r of (rData.repositories || [])) {
      repos.push({
        fullName: r.full_name,
        htmlUrl: r.html_url,
        private: Boolean(r.private),
        defaultBranch: r.default_branch,
      });
    }
  }
  return repos;
}
