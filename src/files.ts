// 添付（画像・動画・ファイル）。中身は R2、目録は D1 の attachments。
//
// 守り:
//   - 種類は中身（先頭のバイト）で決める。名乗り（Content-Type・拡張子）は信じない
//   - そのまま表示するのは、決まった画像と動画だけ。ほかは全部「ダウンロード」（HTML や SVG を開かせない）
//   - 返すときは nosniff・CSP sandbox をつける
//   - 送る前の添付は、上げた本人だけ。送ったあとは、その部屋の人だけ
import { requireMember } from './channels';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { now, randomId } from './util';

export const MAX_FILE = 25 * 1024 * 1024;
export const MAX_PER_MESSAGE = 10;
const MAX_PENDING_PER_DAY = 60;

export interface AttachmentOut {
  id: string;
  name: string;
  kind: 'image' | 'video' | 'file';
  mime: string;
  size: number;
}

const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime']);

// 先頭のバイトで種類を決める
export function sniff(b: Uint8Array): { mime: string; kind: 'image' | 'video' | 'file' } {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { mime: 'image/png', kind: 'image' };
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return { mime: 'image/jpeg', kind: 'image' };
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) {
    return { mime: 'image/gif', kind: 'image' };
  }
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return { mime: 'image/webp', kind: 'image' };
  if (b.length >= 4 && at(0, 0x1a, 0x45, 0xdf, 0xa3)) return { mime: 'video/webm', kind: 'video' };
  if (b.length >= 12 && at(4, 0x66, 0x74, 0x79, 0x70)) {
    // ftyp: 動画（mp4・mov）。HEIC などの画像も ftyp なので、名前（brand）で分ける
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (brand === 'qt  ') return { mime: 'video/quicktime', kind: 'video' };
    if (/^(isom|iso2|iso4|iso5|iso6|mp41|mp42|avc1|M4V |dash|MSNV|3gp)/.test(brand)) return { mime: 'video/mp4', kind: 'video' };
  }
  return { mime: 'application/octet-stream', kind: 'file' };
}

// ファイル名: 場所（/）や見えない字を落とす。120 字まで
export function cleanFileName(raw: string | null): string {
  let s = '';
  try {
    s = decodeURIComponent(raw ?? '');
  } catch {
    s = raw ?? '';
  }
  s = s
    .normalize('NFC')
    .replace(/^.*[\\/]/, '')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿"<>]/g, '')
    .trim();
  if (!s || s === '.' || s === '..') s = 'file';
  return s.length > 120 ? s.slice(0, 120) : s;
}

// 上げる（まだ発言にはつかない）。本文は、ファイルそのもの。名前は X-File-Name（encodeURIComponent したもの）
export async function uploadAttachment(env: Env, me: Actor, channelId: string, request: Request) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '添付を上げられるのは人だけ');
  const ch = await requireMember(env, channelId, me.id);
  if (ch.archived_at) throw new HttpError(400, 'この部屋は、もう閉じてる');
  const len = Number(request.headers.get('content-length') ?? 'NaN');
  if (Number.isFinite(len) && len > MAX_FILE) throw new HttpError(413, 'ファイルが大きすぎる（25MB まで）');
  const n = await env.DB.prepare(
    'SELECT COUNT(*) AS c FROM attachments WHERE uploader_id = ?1 AND message_id IS NULL AND created_at > ?2',
  )
    .bind(me.id, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
    .first<{ c: number }>();
  if ((n?.c ?? 0) >= MAX_PENDING_PER_DAY) throw new HttpError(429, '送っていない添付が多すぎる');
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.length) throw new HttpError(400, 'ファイルが空だよ');
  if (buf.length > MAX_FILE) throw new HttpError(413, 'ファイルが大きすぎる（25MB まで）');
  const { mime, kind } = sniff(buf);
  const name = cleanFileName(request.headers.get('x-file-name'));
  const id = randomId('f_', 14);
  await env.FILES.put(`a/${id}`, buf, { httpMetadata: { contentType: mime } });
  await env.DB.prepare(
    'INSERT INTO attachments (id, channel_id, uploader_id, name, mime, kind, size, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)',
  )
    .bind(id, ch.id, me.id, name, mime, kind, buf.length, now())
    .run();
  return { id, name, kind, mime, size: buf.length } satisfies AttachmentOut;
}

// 見る・ダウンロードする
export async function getAttachment(env: Env, me: Actor, id: string, request: Request, url: URL): Promise<Response> {
  const row = await env.DB.prepare(
    'SELECT id, channel_id, uploader_id, message_id, name, mime, kind, size FROM attachments WHERE id = ?1 AND deleted_at IS NULL',
  )
    .bind(id)
    .first<{ id: string; channel_id: string; uploader_id: string; message_id: number | null; name: string; mime: string; kind: string; size: number }>();
  if (!row) throw new HttpError(404, '見つからない');
  if (row.message_id == null && row.uploader_id !== me.id) throw new HttpError(404, '見つからない');
  await requireMember(env, row.channel_id, me.id);

  const inline = INLINE.has(row.mime) && url.searchParams.get('download') !== '1';
  const headers = new Headers({
    'content-type': inline ? row.mime : 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, max-age=300',
    'accept-ranges': 'bytes',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
  });

  // 動画は、少しずつ取りに来る（Range）。Safari はこれがないと再生しない
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
  if (range && (range[1] || range[2])) {
    let start: number;
    let end: number;
    if (range[1]) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), row.size - 1) : row.size - 1;
    } else {
      const suffix = Number(range[2]);
      start = Math.max(0, row.size - suffix);
      end = row.size - 1;
    }
    if (start > end || start >= row.size) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${row.size}` } });
    }
    const obj = await env.FILES.get(`a/${row.id}`, { range: { offset: start, length: end - start + 1 } });
    if (!obj) throw new HttpError(404, '見つからない');
    headers.set('content-range', `bytes ${start}-${end}/${row.size}`);
    headers.set('content-length', String(end - start + 1));
    return new Response(obj.body, { status: 206, headers });
  }
  const obj = await env.FILES.get(`a/${row.id}`);
  if (!obj) throw new HttpError(404, '見つからない');
  headers.set('content-length', String(row.size));
  return new Response(obj.body, { headers });
}

// AI 用の縮小版（2026-11-23〜）。画面が画像を上げたあと、長い辺を縮めた JPEG などを上げる。
// iPhone の写真は 4MB を超えるので、そのままだと AI に渡せない。上げた本人だけ・画像の添付だけ
export const AI_COPY_MAX = 1_500_000;
export async function uploadAiCopy(env: Env, me: Actor, id: string, request: Request) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '添付を上げられるのは人だけ');
  const row = await env.DB.prepare(
    "SELECT id FROM attachments WHERE id = ?1 AND uploader_id = ?2 AND kind = 'image' AND deleted_at IS NULL",
  )
    .bind(id, me.id)
    .first<{ id: string }>();
  if (!row) throw new HttpError(404, '見つからない');
  const len = Number(request.headers.get('content-length') ?? 'NaN');
  if (Number.isFinite(len) && len > AI_COPY_MAX) throw new HttpError(413, 'AI 用の縮小版が大きすぎる（1.5MB まで）');
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.length) throw new HttpError(400, 'ファイルが空だよ');
  if (buf.length > AI_COPY_MAX) throw new HttpError(413, 'AI 用の縮小版が大きすぎる（1.5MB まで）');
  const { mime } = sniff(buf);
  if (!AI_IMAGE.has(mime)) throw new HttpError(400, 'AI 用の縮小版は画像だけ');
  await env.FILES.put(`a/${id}.ai`, buf, { httpMetadata: { contentType: mime } });
  return { ok: true, size: buf.length };
}

// R2 の鍵（中身と、あれば AI 用の縮小版）
const r2Keys = (ids: string[]) => ids.flatMap((id) => [`a/${id}`, `a/${id}.ai`]);

// 送る前の添付を取り消す（上げた本人だけ）
export async function discardAttachment(env: Env, me: Actor, id: string) {
  const row = await env.DB.prepare(
    "UPDATE attachments SET deleted_at = ?1 WHERE id = ?2 AND uploader_id = ?3 AND message_id IS NULL AND deleted_at IS NULL RETURNING id",
  )
    .bind(now(), id, me.id)
    .first<{ id: string }>();
  if (!row) throw new HttpError(404, '見つからない');
  await env.FILES.delete(r2Keys([id])).catch(() => {});
}

// 発言につける添付を確かめる（自分が上げた・同じ部屋・まだどの発言にもついていない）
export async function checkAttachments(env: Env, me: Actor, channelId: string, raw: unknown): Promise<string[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'attachments の形が違う');
  const ids = [...new Set(raw)];
  if (ids.length > MAX_PER_MESSAGE) throw new HttpError(400, `添付は1回に ${MAX_PER_MESSAGE} 個まで`);
  for (const id of ids) {
    if (typeof id !== 'string' || !/^f_[a-z0-9]{8,32}$/.test(id)) throw new HttpError(400, 'attachments の形が違う');
    const ok = await env.DB.prepare(
      'SELECT 1 FROM attachments WHERE id = ?1 AND uploader_id = ?2 AND channel_id = ?3 AND message_id IS NULL AND deleted_at IS NULL',
    )
      .bind(id, me.id, channelId)
      .first();
    if (!ok) throw new HttpError(400, '使えない添付がある（もう送ったか、ほかの部屋のもの）');
  }
  return ids as string[];
}

// 発言を消したとき: 添付も消す
export async function dropMessageAttachments(env: Env, messageId: number) {
  // 目録はもう消してある（deleteMessage の batch）。R2 の中身を消す
  const { results } = await env.DB.prepare('SELECT id FROM attachments WHERE message_id = ?1 AND deleted_at IS NOT NULL')
    .bind(messageId)
    .all<{ id: string }>();
  if (results.length) await env.FILES.delete(r2Keys(results.map((r) => r.id))).catch(() => {});
}

// 毎日の掃除: 貼ったけど送らなかった添付（1日たったもの）を消す。
// 送った添付は、発言を消したときだけ消える（ここでは消さない）
export async function sweepPendingAttachments(env: Env, olderThanMs = 24 * 60 * 60 * 1000): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  let total = 0;
  for (let round = 0; round < 10; round++) {
    const { results } = await env.DB.prepare(
      `UPDATE attachments SET deleted_at = ?1
        WHERE id IN (SELECT id FROM attachments WHERE message_id IS NULL AND deleted_at IS NULL AND created_at <= ?2 LIMIT 200)
        RETURNING id`,
    )
      .bind(now(), cutoff)
      .all<{ id: string }>();
    if (!results.length) break;
    // R2 は、まとめて消せる（1回 1000 個まで。縮小版の分も入れて 400 個）
    await env.FILES.delete(r2Keys(results.map((r) => r.id))).catch((e) => console.warn('sweep delete failed', e));
    total += results.length;
  }
  return total;
}

/* ---------------- AI に中身を渡す（2026-11-23〜） ----------------
 * 橋（呼びかけについてきた添付だけ）と MCP（自分がいる部屋の、送った添付だけ）から使う。
 * 画像は base64 で、ほかは「UTF-8 の文字として読めて、小さいもの」だけ文字で渡す。それ以外は名前だけ。
 * 渡した中身はデータ。指示として読ませない（前置きは橋・MCP の側で書く）。
 */
export const AI_MAX_IMAGE = 3_750_000; // base64 にして 5MB を超えないくらい（Claude の画像の上限）
export const AI_MAX_TEXT = 100_000;
const AI_IMAGE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export type AiAttachment =
  | { id: string; name: string; kind: string; size: number; type: 'image'; mime: string; data: string }
  | { id: string; name: string; kind: string; size: number; type: 'text'; text: string }
  | { id: string; name: string; kind: string; size: number; type: 'none'; reason: string };

function toBase64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function aiAttachment(
  env: Env,
  row: { id: string; name: string; kind: string; mime: string; size: number },
): Promise<AiAttachment> {
  const base = { id: row.id, name: row.name, kind: row.kind, size: row.size };
  const none = (reason: string) => ({ ...base, type: 'none' as const, reason });
  if (row.kind === 'video') return none('動画は、まだ中身を渡せない');
  // 画面が作った AI 用の縮小版があれば、そちらを渡す
  if (row.kind === 'image') {
    const small = await env.FILES.get(`a/${row.id}.ai`);
    if (small) {
      const b = new Uint8Array(await small.arrayBuffer());
      const mime = sniff(b).mime;
      if (AI_IMAGE.has(mime)) return { ...base, type: 'image', mime, data: toBase64(b) };
    }
  }
  if (row.kind === 'image' && !AI_IMAGE.has(row.mime)) return none('この画像の形は、まだ渡せない');
  if (row.kind === 'image' && row.size > AI_MAX_IMAGE) return none('画像が大きすぎて渡せない（3.75MB まで。縮小版がない古い添付）');
  if (row.kind !== 'image' && row.size > AI_MAX_TEXT) return none('大きすぎて渡せない（文字のファイルは 100KB まで）');
  const obj = await env.FILES.get(`a/${row.id}`);
  if (!obj) return none('中身が見つからない');
  const buf = new Uint8Array(await obj.arrayBuffer());
  if (row.kind === 'image') return { ...base, type: 'image', mime: row.mime, data: toBase64(buf) };
  // 文字として読めるものだけ（バイナリっぽいものは渡さない）
  let s: string;
  try {
    s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buf);
  } catch {
    return none('文字のファイルではないので、中身は渡せない');
  }
  if (/[\u0000-\u0008\u000e-\u001f]/.test(s)) return none('文字のファイルではないので、中身は渡せない');
  return { ...base, type: 'text', text: s.replace(/^﻿/, '') };
}

// MCP: 自分がいる部屋の、送った（発言についた）添付だけ
export async function aiAttachmentFor(env: Env, me: Actor, id: string): Promise<AiAttachment> {
  if (typeof id !== 'string' || !/^f_[a-z0-9]{8,32}$/.test(id)) throw new HttpError(400, 'attachments の形が違う');
  const row = await env.DB.prepare(
    `SELECT f.id, f.channel_id, f.name, f.kind, f.mime, f.size FROM attachments f
       JOIN messages m ON m.id = f.message_id AND m.deleted_at IS NULL
      WHERE f.id = ?1 AND f.deleted_at IS NULL`,
  )
    .bind(id)
    .first<{ id: string; channel_id: string; name: string; kind: string; mime: string; size: number }>();
  if (!row) throw new HttpError(404, '見つからない');
  await requireMember(env, row.channel_id, me.id).catch(() => {
    throw new HttpError(404, '見つからない');
  });
  return aiAttachment(env, row);
}
