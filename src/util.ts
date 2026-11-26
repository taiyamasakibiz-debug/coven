import { HttpError } from './types';

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

export const now = () => new Date().toISOString();
export const later = (ms: number) => new Date(Date.now() + ms).toISOString();

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const ID_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789';

// 長いランダムな文字列（トークン・セッション・リンク）。1文字 6 bit × 43 = 258 bit
export function randomToken(bytes = 43): string {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (const b of a) s += B64URL[b & 63];
  return s;
}

export function randomId(prefix: string, len = 10): string {
  const a = crypto.getRandomValues(new Uint8Array(len));
  let s = prefix;
  for (const b of a) s += ID_CHARS[b & 31];
  return s;
}

export async function readJson(request: Request, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const ct = request.headers.get('content-type') ?? '';
  if (!ct.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'JSON で送ってね');
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, '大きすぎる');
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'JSON が読めない');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'JSON の形が違う');
  return v as Record<string, unknown>;
}

export function str(v: unknown, name: string, opts: { min?: number; max: number; trim?: boolean }): string {
  if (typeof v !== 'string') throw new HttpError(400, `${name} が要るよ`);
  const s = opts.trim === false ? v : v.trim();
  if (s.length < (opts.min ?? 1)) throw new HttpError(400, `${name} が空だよ`);
  if (s.length > opts.max) throw new HttpError(400, `${name} が長すぎる（${opts.max}字まで）`);
  return s;
}

export function optStr(v: unknown, name: string, max: number): string | null {
  if (v === undefined || v === null || v === '') return null;
  return str(v, name, { max });
}

export function intParam(u: URL, k: string): number | undefined {
  const v = u.searchParams.get(k);
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// 呼び名のきまり
export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/;
// 名前に使えない字: 空白・@ などの記号・かっこ（「アリス（あなたの主）」のような名乗りを作らせない）・
// 見えない字や書式の字（見た目が同じ別の名前を作らせない）・単独の結合文字・異体字セレクタ・ハングルのうめ字
const NAME_BAD =
  /[\s@#<>"'`\\/()\[\]{}（）［］｛｝【】「」『』〔〕＜＞《》\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zs}\p{Zl}\p{Zp}\p{M}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u3164\u115F\u1160\uFFA0]/u;

// 発言の本文をととのえる。行の区切りは \n だけにして、ほかの制御文字・向きを変える字は落とす
// （\r や U+2028 で「橋の行そっくり」の行を作らせない）
export function cleanBody(v: string): string {
  return v
    .replace(/\r\n?|[\u000b\u000c\u0085\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .trim();
}

export function cleanHandle(v: unknown): string {
  const s = str(v, '呼び名', { max: 24 }).toLowerCase();
  if (!HANDLE_RE.test(s)) throw new HttpError(400, '呼び名は半角の英数字・_・- で 2〜24字（先頭は英数字）');
  return s;
}

// 表示名。NFKC でそろえる（半角カナ・全角英数・合成できる濁点を、ふつうの字にする）
export function cleanName(v: unknown): string {
  const s = str(v, '名前', { max: 24 }).normalize('NFKC');
  if (!s || s.length > 24) throw new HttpError(400, '名前は 24字まで');
  if (NAME_BAD.test(s)) throw new HttpError(400, '名前に、空白・@・かっこなどの記号や、見えない字は使えないよ');
  return s;
}

// かぶりを見るための鍵（小文字にそろえる）
export const nameKey = (name: string) => name.toLowerCase();

export const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function cleanColor(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !COLOR_RE.test(v)) throw new HttpError(400, '色は #RRGGBB の形で');
  return v.toUpperCase();
}
