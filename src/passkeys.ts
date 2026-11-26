// パスキー（顔・指紋・端末のロック）で、ログインする。
//   - 登録: ログインしている人が、この端末にパスキーを作る
//   - ログイン: パスキーだけで、新しい端末に入る（ログイン用リンクの代わり）
// 大事な操作の前の確かめ（step-up）は入れず、ログインのみにパスキーを適用する
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { audit } from './audit';
import { createSession, deviceLabel } from './auth';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { later, now, randomId } from './util';

const CHALLENGE_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 10;

const rp = (url: URL) => ({ rpID: url.hostname, origin: url.origin });

async function saveChallenge(
  env: Env,
  purpose: 'register' | 'login' | 'stepup',
  challenge: string,
  memberId: string | null,
  sessionId: number | null,
): Promise<string> {
  const id = randomId('wc_', 16);
  const t = now();
  await env.DB.prepare(
    `INSERT INTO webauthn_challenges (id, purpose, member_id, session_id, challenge, created_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind(id, purpose, memberId, sessionId, challenge, t, later(CHALLENGE_MS))
    .run();
  return id;
}

// お題は1回だけ使える。使った印をつけながら取り出す
async function takeChallenge(env: Env, flowId: unknown, purpose: string, memberId: string | null, sessionId: number | null) {
  if (typeof flowId !== 'string' || !flowId.startsWith('wc_')) throw new HttpError(400, 'やりなおしてね');
  const t = now();
  const row = await env.DB.prepare(
    `UPDATE webauthn_challenges SET used_at = ?2
      WHERE id = ?1 AND purpose = ?3 AND used_at IS NULL AND expires_at > ?2
        AND ((?4 IS NULL AND member_id IS NULL) OR member_id = ?4)
        AND ((?5 IS NULL AND session_id IS NULL) OR session_id = ?5)
      RETURNING challenge`,
  )
    .bind(flowId, t, purpose, memberId, sessionId)
    .first<{ challenge: string }>();
  if (!row) throw new HttpError(400, '時間が切れたか、もう使ったよ。やりなおしてね');
  return row.challenge;
}

interface PasskeyRow {
  id: string;
  member_id: string;
  public_key: ArrayBuffer | number[];
  counter: number;
  transports: string | null;
}

const bytes = (v: ArrayBuffer | number[]) => (v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v));
const transportsOf = (t: string | null): string[] | undefined => {
  try {
    const v = t ? JSON.parse(t) : null;
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : undefined;
  } catch {
    return undefined;
  }
};

function human(me: Actor) {
  if (me.kind !== 'human' || me.via !== 'session' || me.session_id == null) throw new HttpError(403, '人のセッションだけ');
}

/* ---------------- 一覧・消す ---------------- */

export async function listPasskeys(env: Env, me: Actor) {
  human(me);
  const { results } = await env.DB.prepare(
    'SELECT id, label, device_type, backed_up, created_at, last_used_at FROM passkeys WHERE member_id = ?1 ORDER BY created_at',
  )
    .bind(me.id)
    .all<{ id: string; label: string | null; device_type: string | null; backed_up: number; created_at: string; last_used_at: string | null }>();
  return { passkeys: results.map((p) => ({ ...p, backed_up: !!p.backed_up })) };
}

export async function deletePasskey(env: Env, me: Actor, id: string) {
  human(me);
  const r = await env.DB.prepare('DELETE FROM passkeys WHERE id = ?1 AND member_id = ?2').bind(id, me.id).run();
  if (!r.meta.changes) throw new HttpError(404, '見つからない');
  await audit(env, me.id, 'passkey.delete', me.id, id.slice(0, 16));
}

/* ---------------- 登録 ---------------- */

export async function registerOptions(env: Env, me: Actor, url: URL) {
  human(me);
  const { results: mine } = await env.DB.prepare('SELECT id, transports FROM passkeys WHERE member_id = ?1')
    .bind(me.id)
    .all<{ id: string; transports: string | null }>();
  if (mine.length >= MAX_PASSKEYS) throw new HttpError(400, `パスキーは ${MAX_PASSKEYS} 個まで`);
  const options = await generateRegistrationOptions({
    rpName: 'coven',
    rpID: rp(url).rpID,
    userName: me.handle,
    userDisplayName: me.name,
    userID: new Uint8Array(new TextEncoder().encode(me.id)) as Uint8Array<ArrayBuffer>,
    attestationType: 'none',
    excludeCredentials: mine.map((p) => ({ id: p.id, transports: transportsOf(p.transports) })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  const flow_id = await saveChallenge(env, 'register', options.challenge, me.id, me.session_id!);
  return { flow_id, options };
}

export async function registerVerify(env: Env, me: Actor, url: URL, body: Record<string, unknown>) {
  human(me);
  const challenge = await takeChallenge(env, body.flow_id, 'register', me.id, me.session_id!);
  const label = typeof body.label === 'string' ? body.label.trim().slice(0, 40) || null : null;
  let v;
  try {
    v = await verifyRegistrationResponse({
      response: body.response as Parameters<typeof verifyRegistrationResponse>[0]['response'],
      expectedChallenge: challenge,
      expectedOrigin: rp(url).origin,
      expectedRPID: rp(url).rpID,
      requireUserVerification: true,
    });
  } catch {
    throw new HttpError(400, 'パスキーを確かめられなかった');
  }
  if (!v.verified) throw new HttpError(400, 'パスキーを確かめられなかった');
  const info = v.registrationInfo;
  const t = now();
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO passkeys (id, member_id, public_key, counter, transports, device_type, backed_up, label, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      ).bind(
        info.credential.id,
        me.id,
        info.credential.publicKey,
        info.credential.counter,
        JSON.stringify(info.credential.transports ?? []),
        info.credentialDeviceType,
        info.credentialBackedUp ? 1 : 0,
        label,
        t,
      ),
    ]);
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new HttpError(409, 'そのパスキーは、もう登録してあるよ');
    throw e;
  }
  await audit(env, me.id, 'passkey.register', me.id, label);
  return { id: info.credential.id };
}

/* ---------------- 確かめる（ログイン・step-up） ---------------- */

async function verifyAssertion(env: Env, url: URL, challenge: string, response: unknown, memberId: string | null) {
  const r = response as { id?: unknown } | null;
  if (!r || typeof r.id !== 'string') throw new HttpError(400, 'パスキーを確かめられなかった');
  const pk = await env.DB.prepare(
    `SELECT p.id, p.member_id, p.public_key, p.counter, p.transports FROM passkeys p
       JOIN members m ON m.id = p.member_id
      WHERE p.id = ?1 AND m.kind = 'human' AND m.disabled_at IS NULL`,
  )
    .bind(r.id)
    .first<PasskeyRow>();
  if (!pk || (memberId && pk.member_id !== memberId)) throw new HttpError(400, 'このパスキーは使えない');
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response: response as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
      expectedChallenge: challenge,
      expectedOrigin: rp(url).origin,
      expectedRPID: rp(url).rpID,
      credential: { id: pk.id, publicKey: bytes(pk.public_key), counter: pk.counter, transports: transportsOf(pk.transports) as never },
      requireUserVerification: true,
    });
  } catch {
    throw new HttpError(400, 'パスキーを確かめられなかった');
  }
  if (!v.verified) throw new HttpError(400, 'パスキーを確かめられなかった');
  // 使われた回数が戻っていたら、鍵が写されたかもしれない。通さない（同期パスキーはいつも 0 なので見ない）
  const next = v.authenticationInfo.newCounter;
  if (pk.counter > 0 && next <= pk.counter) throw new HttpError(400, 'このパスキーは使えない（写された鍵かも）');
  await env.DB.prepare('UPDATE passkeys SET counter = ?1, last_used_at = ?2 WHERE id = ?3').bind(next, now(), pk.id).run();
  return pk.member_id;
}

// ログイン（ログインしていない端末から）
export async function loginOptions(env: Env, url: URL) {
  const options = await generateAuthenticationOptions({ rpID: rp(url).rpID, userVerification: 'required' });
  const flow_id = await saveChallenge(env, 'login', options.challenge, null, null);
  return { flow_id, options };
}

export async function loginVerify(env: Env, request: Request, url: URL, body: Record<string, unknown>) {
  const challenge = await takeChallenge(env, body.flow_id, 'login', null, null);
  const memberId = await verifyAssertion(env, url, challenge, body.response, null);
  await audit(env, memberId, 'session.passkey', memberId);
  return { cookie: await createSession(env, url, memberId, deviceLabel(request), true), id: memberId };
}
