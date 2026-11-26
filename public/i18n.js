// 画面の日英対応。
// - 鍵は「いまの日本語の文言」そのもの。日本語のときは辞書を引かず、文言をそのまま出す（日本語は変えない）。英語は /i18n/en.json
// - 言語の決め方: せっていの選択（localStorage の coven.lang = 'ja' | 'en'）→ なければ navigator.language（ja 以外は英語）
// - 辞書にない文言は、そのまま日本語で出して console.warn（英語のときだけ）。test/i18n.test.mjs で ja.json と en.json の鍵のそろいも見ている
// - 引数は {0} {1} の位置で入れる: tr('{0} に許可したよ', name)
// - 人や AI が書いた発言の中身は訳さない（ここを通さない）


const LANG_KEY = 'coven.lang';
export const LANGS = ['ja', 'en'];

function storedLang() {
  try {
    const v = localStorage.getItem(LANG_KEY);
    return LANGS.includes(v) ? v : null;
  } catch (_) {
    return null;
  }
}

/** せっていで選んだ言語（なければ null = 自動） */
export const langChoice = () => storedLang();

export function detectLang() {
  const nav = String((navigator.languages && navigator.languages[0]) || navigator.language || 'ja').toLowerCase();
  return nav.startsWith('ja') ? 'ja' : 'en';
}

export const lang = storedLang() || detectLang();
export const isJa = lang === 'ja';
/** 文のなかの区切りの点（日本語は ・、英語は ·）と、ならべるときの区切り */
export const dot = isJa ? '・' : '·';
export const listSep = isJa ? '、' : ', ';
/** Intl などに渡す言語タグ */
export const locale = isJa ? 'ja-JP' : 'en-US';

/** 'ja' | 'en' を覚える。null なら自動に戻す。画面は開きなおして切りかえる */
export function setLang(v) {
  try {
    if (LANGS.includes(v)) localStorage.setItem(LANG_KEY, v);
    else localStorage.removeItem(LANG_KEY);
  } catch (_) {
    /* 覚えられなくても、いまの画面は変わらないだけ */
  }
}

document.documentElement.lang = lang;

let dict = {};
if (!isJa) {
  try {
    const res = await fetch('/i18n/en.json', { credentials: 'same-origin' });
    if (res.ok) dict = await res.json();
  } catch (_) {
    dict = {};
  }
}

const warned = new Set();
// 英語の単複: 値を '1のとき||それ以外' と書くと、最初の引数が 1 かどうかで選ぶ（"1 person||{0} people"）
const pick = (s, args) => (s.includes('||') ? s.split('||')[Number(args[0]) === 1 ? 0 : 1] : s);
const fill = (s, args) => (args.length ? pick(s, args).replace(/\{(\d+)\}/g, (m, i) => (Number(i) < args.length ? String(args[i]) : m)) : s);

// 同じ日本語でも英語が変わるとき（「メンバー」= 役割 / 一覧の見出し）は、鍵の後ろに @@文脈 を付ける。日本語のときは @@以降は出さない
const CTX_RE = /@@[a-z0-9_-]+$/;

/** 文言を引く。tr('{0} に許可したよ', name) */
export function tr(key, ...args) {
  if (isJa) return fill(key.replace(CTX_RE, ''), args);
  const v = dict[key];
  if (typeof v === 'string') return fill(v, args);
  if (!warned.has(key)) {
    warned.add(key);
    console.warn('[i18n] en にない文言:', key);
  }
  return fill(key.replace(CTX_RE, ''), args);
}

// サーバーが返すエラー文言（日本語）を、画面で訳す。
// 値の入る文言（「長すぎる（{0}字まで）」）は、{0} のところを取り出して当てはめる。取り出した値も、辞書にあれば訳す
let patterns = null;
let serverKeys = [];
if (!isJa) {
  try {
    const res = await fetch('/i18n/server-keys.json', { credentials: 'same-origin' });
    if (res.ok) serverKeys = await res.json();
  } catch (_) {
    serverKeys = [];
  }
}
function buildPatterns() {
  patterns = [];
  for (const k of serverKeys) {
    if (typeof dict[k] !== 'string' || !/\{\d+\}/.test(k)) continue;
    const parts = k.split(/\{\d+\}/);
    const order = [...k.matchAll(/\{(\d+)\}/g)].map((m) => Number(m[1]));
    const src = '^' + parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.+?)') + '$';
    patterns.push({ key: k, re: new RegExp(src, 's'), order });
  }
  patterns.sort((a, b) => b.key.length - a.key.length);
}

export function trServer(msg) {
  if (isJa || typeof msg !== 'string' || !msg) return msg;
  if (serverKeys.includes(msg) && typeof dict[msg] === 'string') return dict[msg];
  if (!patterns) buildPatterns();
  for (const p of patterns) {
    const m = p.re.exec(msg);
    if (!m) continue;
    const args = [];
    m.slice(1).forEach((v, i) => {
      args[p.order[i]] = typeof dict[v] === 'string' ? dict[v] : v;
    });
    return fill(dict[p.key], args);
  }
  if (JA_RE.test(msg) && !warned.has(msg)) {
    warned.add(msg);
    console.warn('[i18n] en にないサーバーの文言:', msg);
  }
  return msg;
}

// 最初から HTML に書いてある文言（index.html）を訳す。日本語のときは何もしない
const JA_RE = /[\u3041-\u309f\u30a0-\u30fa\u30fc-\u30ff\u3400-\u9fff]/;
const ATTRS = ['aria-label', 'placeholder', 'title', 'content', 'alt'];
export function translateStatic(root = document) {
  if (isJa) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const t = n.nodeValue.trim();
    if (!t || !JA_RE.test(t) || n.parentNode.closest('script,style,noscript')) continue;
    n.nodeValue = n.nodeValue.replace(t, () => tr(t));
  }
  for (const el of root.querySelectorAll('[aria-label],[placeholder],[title],meta[name="description"]')) {
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (v && JA_RE.test(v)) el.setAttribute(a, tr(v));
    }
  }
  // 見出しの添え字（Rooms 部屋）は、英語では要らない
  for (const el of root.querySelectorAll('.side-head h2 .jp')) el.remove();
  document.title = tr(document.title);
}
translateStatic();
