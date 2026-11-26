// プッシュ通知（Web Push）。メンションされた・DM が来た・自分の発言に返事が来たときに、その人の端末に知らせる。
//
// 中身は端末の鍵で暗号にしてから送る（RFC 8291・aes128gcm）。プッシュの配達所（Apple・Google など）には読めない。
// 送り主の証明は VAPID（RFC 8292・ES256 の JWT）。秘密の鍵は Workers の secret（VAPID_PRIVATE_JWK）にだけ置く。
import { waitUntil } from 'cloudflare:workers';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { now } from './util';

const TTL = 24 * 60 * 60;
const MAX_PER_MEMBER = 10;
const MAX_FAILURES = 5;

// 送っていい配達所（ここ以外の URL へは、サーバーから送らない＝なりすましの踏み台にさせない）
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];

export function endpointAllowed(raw: string, env: Env): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  // 試し用: 手元のテストでは、ここに書いた host（http も）へも送れる
  const extra = (env.PUSH_TEST_HOSTS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (extra.includes(u.host)) return u.protocol === 'http:' || u.protocol === 'https:';
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  return PUSH_HOSTS.some((re) => re.test(u.hostname));
}

const b64u = {
  enc(buf: ArrayBuffer | Uint8Array): string {
    const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(s: string): Uint8Array {
    const t = s.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(t + '==='.slice((t.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  },
};

const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const utf8 = (s: string) => new TextEncoder().encode(s);

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

// RFC 8291: 端末の公開鍵（p256dh）と auth で、中身を暗号にする。返すのは、そのまま送る本文
export async function encryptPayload(payload: Uint8Array, p256dh: string, auth: string): Promise<Uint8Array> {
  const uaPublic = b64u.dec(p256dh);
  const authSecret = b64u.dec(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16) throw new Error('bad subscription keys');
  const as = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey('raw', as.publicKey)) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey, $public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, cat(utf8('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(payload, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 0x10, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

// RFC 8292: 送り主の証明（VAPID）。aud は配達所の origin
let signer: { key: CryptoKey; jwk: string } | null = null;

async function vapidHeader(env: Env, endpoint: string): Promise<string> {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY) throw new Error('VAPID の鍵がない');
  if (!signer || signer.jwk !== env.VAPID_PRIVATE_JWK) {
    const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
    signer = {
      key: await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
      jwk: env.VAPID_PRIVATE_JWK,
    };
  }
  const head = b64u.enc(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u.enc(
    utf8(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, sub: env.VAPID_SUBJECT || 'https://coven.example' })),
  );
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.key, utf8(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${b64u.enc(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

export const pushConfigured = (env: Env) => !!(env.VAPID_PRIVATE_JWK && env.VAPID_PUBLIC_KEY);

/* ---------------- 登録 ---------------- */

export function pushPublicKey(env: Env) {
  return { public_key: pushConfigured(env) ? env.VAPID_PUBLIC_KEY : null };
}

export async function subscribePush(env: Env, me: Actor, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人のセッションだけ');
  if (!pushConfigured(env)) throw new HttpError(503, 'この coven では、まだ通知が使えない');
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
  const keys = (body.keys ?? {}) as { p256dh?: unknown; auth?: unknown };
  if (endpoint.length > 1000 || !endpointAllowed(endpoint, env)) throw new HttpError(400, 'この通知の宛先は使えない');
  if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') throw new HttpError(400, 'keys が要るよ');
  let ok = false;
  try {
    ok = b64u.dec(keys.p256dh).length === 65 && b64u.dec(keys.auth).length === 16;
  } catch {
    ok = false;
  }
  if (!ok) throw new HttpError(400, 'keys の形が違う');
  const label = typeof body.label === 'string' ? body.label.slice(0, 120) : null;
  const n = await env.DB.prepare('SELECT COUNT(*) AS c FROM push_subscriptions WHERE member_id = ?1 AND endpoint <> ?2')
    .bind(me.id, endpoint)
    .first<{ c: number }>();
  if ((n?.c ?? 0) >= MAX_PER_MEMBER) throw new HttpError(400, `通知を受け取る端末は ${MAX_PER_MEMBER} 台まで`);
  // 同じ宛先は、いまの人のものにつけかえる（端末でログインしなおしたとき）
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (member_id, session_id, endpoint, p256dh, auth, label, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(endpoint) DO UPDATE SET member_id = excluded.member_id, session_id = excluded.session_id,
       p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, failures = 0`,
  )
    .bind(me.id, me.session_id ?? null, endpoint, keys.p256dh, keys.auth, label, now())
    .run();
  return { ok: true };
}

export async function unsubscribePush(env: Env, me: Actor, body: Record<string, unknown>) {
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
  await env.DB.prepare('DELETE FROM push_subscriptions WHERE member_id = ?1 AND endpoint = ?2').bind(me.id, endpoint).run();
}

export async function listPushDevices(env: Env, me: Actor) {
  const { results } = await env.DB.prepare(
    'SELECT id, label, created_at, last_ok_at FROM push_subscriptions WHERE member_id = ?1 ORDER BY id',
  )
    .bind(me.id)
    .all();
  return results;
}

/* ---------------- 送る ---------------- */

export interface PushMessage {
  title: string;
  body: string;
  url: string;
  tag: string;
}

async function sendOne(env: Env, sub: { id: number; endpoint: string; p256dh: string; auth: string }, msg: PushMessage) {
  try {
    const body = await encryptPayload(utf8(JSON.stringify(msg)), sub.p256dh, sub.auth);
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: await vapidHeader(env, sub.endpoint),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(TTL),
        Urgency: 'high',
      },
      body,
      redirect: 'manual',
    });
    if (res.status === 404 || res.status === 410) {
      // 端末が通知をやめた・アプリを消した
      await env.DB.prepare('DELETE FROM push_subscriptions WHERE id = ?1').bind(sub.id).run();
    } else if (res.ok) {
      await env.DB.prepare('UPDATE push_subscriptions SET last_ok_at = ?1, failures = 0 WHERE id = ?2').bind(now(), sub.id).run();
    } else {
      await env.DB.prepare('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?1').bind(sub.id).run();
      await env.DB.prepare('DELETE FROM push_subscriptions WHERE id = ?1 AND failures >= ?2').bind(sub.id, MAX_FAILURES).run();
      console.warn('push failed', res.status);
    }
  } catch (e) {
    console.warn('push error', e);
  }
}

// 何人かに送る。発言の返事を遅らせないよう、レスポンスを返したあとで送る
export function pushTo(env: Env, memberIds: string[], msg: PushMessage): void {
  if (!pushConfigured(env) || !memberIds.length) return;
  const job = (async () => {
    const ph = memberIds.map((_, i) => `?${i + 1}`).join(',');
    const { results } = await env.DB.prepare(
      `SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth FROM push_subscriptions ps
         JOIN members m ON m.id = ps.member_id
        WHERE ps.member_id IN (${ph}) AND m.disabled_at IS NULL
          AND (ps.session_id IS NULL OR ps.session_id IN (SELECT id FROM sessions WHERE revoked_at IS NULL))`,
    )
      .bind(...memberIds)
      .all<{ id: number; endpoint: string; p256dh: string; auth: string }>();
    await Promise.all(results.filter((s) => endpointAllowed(s.endpoint, env)).map((s) => sendOne(env, s, msg)));
  })();
  try {
    waitUntil(job);
  } catch {
    /* waitUntil が使えないところ（試しなど）では、そのまま走らせる */
  }
}
