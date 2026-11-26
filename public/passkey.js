// パスキー（顔・指紋・端末のロック）。navigator.credentials とサーバーのあいだの、形の詰めかえだけ。
// 秘密の鍵は端末の中にあって、ここにもサーバーにも来ない。
import { tr } from './i18n.js';
import { api } from './api.js';

export const passkeySupported = () =>
  typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials && window.isSecureContext;

const fromB64u = (s) => {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};
const toB64u = (buf) => {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

function creationOptions(o) {
  return {
    ...o,
    challenge: fromB64u(o.challenge),
    user: { ...o.user, id: fromB64u(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: fromB64u(c.id) })),
  };
}

function requestOptions(o) {
  return {
    ...o,
    challenge: fromB64u(o.challenge),
    allowCredentials: (o.allowCredentials || []).map((c) => ({ ...c, id: fromB64u(c.id) })),
  };
}

function created(cred) {
  const r = cred.response;
  return {
    id: cred.id,
    rawId: toB64u(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64u(r.clientDataJSON),
      attestationObject: toB64u(r.attestationObject),
      transports: typeof r.getTransports === 'function' ? r.getTransports() : [],
    },
    clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
  };
}

function asserted(cred) {
  const r = cred.response;
  return {
    id: cred.id,
    rawId: toB64u(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64u(r.clientDataJSON),
      authenticatorData: toB64u(r.authenticatorData),
      signature: toB64u(r.signature),
      userHandle: r.userHandle ? toB64u(r.userHandle) : undefined,
    },
    clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
  };
}

// 端末の「やめた」を、分かる一言にする
function friendly(e) {
  if (e && (e.name === 'NotAllowedError' || e.name === 'AbortError')) return new Error(tr('やめたか、時間が切れたよ'));
  if (e && e.name === 'InvalidStateError') return new Error(tr('この端末のパスキーは、もう登録してあるよ'));
  return e instanceof Error ? e : new Error(tr('パスキーが使えなかった'));
}

/** この端末にパスキーを作る（ログインしているとき） */
export async function registerPasskey(label) {
  const { flow_id, options } = await api.post('/api/passkeys/register/options');
  let cred;
  try {
    cred = await navigator.credentials.create({ publicKey: creationOptions(options) });
  } catch (e) {
    throw friendly(e);
  }
  return api.post('/api/passkeys/register/verify', { flow_id, response: created(cred), label });
}

/** パスキーでログイン（ログインしていない端末から） */
export async function loginWithPasskey() {
  const { flow_id, options } = await api.post('/api/auth/passkey/options');
  let cred;
  try {
    cred = await navigator.credentials.get({ publicKey: requestOptions(options) });
  } catch (e) {
    throw friendly(e);
  }
  return api.post('/api/auth/passkey/verify', { flow_id, response: asserted(cred) });
}
