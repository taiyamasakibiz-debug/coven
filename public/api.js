// サーバーとのやりとり（docs/API.md の /api/*）。本人は Cookie で決まるので、ここでは何も持たない。

import { tr, trServer } from './i18n.js';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let onUnauthorized = null;


/** 401（ログインが切れた）のときに呼ぶものを決める */
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

async function request(method, path, body, raw) {
  const init = {
    method,
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    credentials: 'same-origin',
  };
  if (raw) {
    init.headers['Content-Type'] = raw.type;
    init.body = raw.body;
  } else if (method !== 'GET') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }

  let res;
  try {
    res = await fetch(path, init);
  } catch (_) {
    throw new ApiError(0, tr('つながらなかった。すこしあとで、もういちど試してね'));
  }
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/') && onUnauthorized) onUnauthorized();
    // 403・409 などの一言は、サーバーの error をそのまま出す
    const msg = data && typeof data.error === 'string' && data.error ? trServer(data.error) : tr('うまくいかなかった（{0}）', res.status);
    throw new ApiError(res.status, msg);
  }
  return data;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body) => request('POST', path, body),
  patch: (path, body) => request('PATCH', path, body),
  put: (path, body) => request('PUT', path, body),
  del: (path) => request('DELETE', path),
  putBlob: (path, blob) => request('PUT', path, null, { type: blob.type || 'application/octet-stream', body: blob }),
};

export const errText = (e) => (e && e.message ? e.message : tr('うまくいかなかった'));
