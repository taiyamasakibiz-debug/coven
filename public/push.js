// プッシュ通知の登録（この端末で受け取る・やめる）。中身の暗号やプッシュの配達は、ブラウザとサーバーがやる。
import { tr } from './i18n.js';
import { api } from './api.js';

export const pushSupported = () =>
  typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;

// iPhone・iPad は、ホーム画面に追加したアプリからでないと通知を受け取れない
export const needsHomeScreen = () => {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
  return ios && !standalone && !navigator.standalone;
};

const fromB64u = (s) => {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

export async function swRegistration() {
  if (!('serviceWorker' in navigator)) return null;
  return (await navigator.serviceWorker.getRegistration('/')) || navigator.serviceWorker.register('/sw.js', { scope: '/' });
}

export async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await swRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

/** この端末で通知を受け取る。ボタンを押したときに呼ぶ（許可のたずねは、押した直後でないと出せない） */
export async function enablePush(label) {
  if (!pushSupported()) throw new Error(tr('この端末・ブラウザでは、通知が使えないみたい'));
  const { public_key } = await api.get('/api/push/key');
  if (!public_key) throw new Error(tr('この coven では、まだ通知が使えない'));
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error(tr('通知が「許可しない」になってるよ。端末の設定で coven の通知を許可してね'));
  const reg = await swRegistration();
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64u(public_key) });
  const j = sub.toJSON();
  await api.post('/api/push/subscribe', { endpoint: j.endpoint, keys: j.keys, label });
  return sub;
}

/** この端末の通知をやめる */
export async function disablePush() {
  const sub = await currentSubscription();
  if (!sub) return;
  await api.post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}
