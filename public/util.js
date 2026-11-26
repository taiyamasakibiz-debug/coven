// 小さな道具。DOM は必ず createElement / textContent で組み立てる（innerHTML は使わない）。
import { isJa, tr, dot } from './i18n.js';

/**
 * 要素を作る。文字はぜんぶテキストノードとして入る（HTML として解釈されない）。
 * props: class / text / data / on<event> / そのほかは属性か DOM のプロパティ。
 * style 属性は CSP で止まるので、ここからは渡さない（色は el.style.setProperty で）。
 */
export function h(tag, props, ...kids) {
  const n = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = String(v);
      else if (k === 'data') for (const [dk, dv] of Object.entries(v)) n.dataset[dk] = String(dv);
      else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
      else if (typeof v === 'boolean' || typeof v === 'number') {
        if (k in n) n[k] = v;
        else n.setAttribute(k, v === true ? '' : String(v));
      } else n.setAttribute(k, String(v));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    n.append(kid);
  }
  return n;
}

export const $ = (sel, root = document) => root.querySelector(sel);

/* ---------- 時刻 ---------- */

const pad = (n) => String(n).padStart(2, '0');
const WEEK = '日月火水木金土'; // i18n-ja

export function parseDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

export const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
// 時刻: 日本語は 24 時間の 09:05、英語は 9:05 AM
const CLOCK_EN = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
export const fmtClock = (d) => (isJa ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : CLOCK_EN.format(d));

// 日付: 日本語は「11月23日（月）」、英語は「Mon, Nov 23」（年が違うときは年も付く）
const DAY_EN = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const DAY_YEAR_EN = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const SHORT_EN = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const SHORT_YEAR_EN = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export function fmtDay(d) {
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const today = dayKey(d) === dayKey(now);
  if (!isJa) return today ? `Today, ${SHORT_EN.format(d)}` : (sameYear ? DAY_EN : DAY_YEAR_EN).format(d);
  const y = sameYear ? '' : `${d.getFullYear()}年`; // i18n-ja
  if (today) return `きょう ${d.getMonth() + 1}月${d.getDate()}日（${WEEK[d.getDay()]}）`; // i18n-ja
  return `${y}${d.getMonth() + 1}月${d.getDate()}日（${WEEK[d.getDay()]}）`; // i18n-ja
}

// 「11月23日 09:05」/「Nov 23, 9:05 AM」（パネルや長押しメニューの日時）
export function fmtDateTime(d) {
  const sameYear = d.getFullYear() === new Date().getFullYear();
  if (!isJa) return `${(sameYear ? SHORT_EN : SHORT_YEAR_EN).format(d)}, ${fmtClock(d)}`;
  const y = sameYear ? '' : `${d.getFullYear()}年`; // i18n-ja
  return `${y}${d.getMonth() + 1}月${d.getDate()}日 ${fmtClock(d)}`; // i18n-ja
}

// 一覧用: きょうなら時刻だけ、ほかの日は日付つき
export function fmtStamp(iso) {
  const d = parseDate(iso);
  if (!d) return '';
  if (dayKey(d) === dayKey(new Date())) return fmtClock(d);
  return isJa ? `${d.getMonth() + 1}/${d.getDate()} ${fmtClock(d)}` : `${SHORT_EN.format(d)}, ${fmtClock(d)}`;
}

// 「いま／さっき／2時間前」。急かさない言い方にする
export function ago(iso) {
  const d = parseDate(iso);
  if (!d) return { label: tr('まだ'), now: false };
  const min = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000));
  if (min < 5) return { label: tr('いま'), now: true };
  if (min < 60) return { label: tr('さっき'), now: false };
  if (min < 60 * 24) return { label: tr('{0}時間前', Math.floor(min / 60)), now: false };
  return { label: tr('{0}日前', Math.floor(min / (60 * 24))), now: false };
}

/* ---------- メンバーの色とアイコン ---------- */

// coven の4色（杏・藍・薄ピンク・青灰）＋近い落ち着いた色。紫は ✦ 専用なので入れない
export const PALETTE = [
  '#E3A27A', '#2E3550', '#F2C4CE', '#7FA6B2',
  '#C9B27C', '#8FA98B', '#B9785F', '#4E6A6B',
  '#D8B7A0', '#5F7896', '#A9C0A0', '#9A8570',
];

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export const isColor = (v) => typeof v === 'string' && COLOR_RE.test(v);

function hashId(id) {
  let x = 2166136261;
  for (const ch of String(id)) {
    x ^= ch.codePointAt(0);
    x = Math.imul(x, 16777619);
  }
  return x >>> 0;
}

export function memberColor(m) {
  if (m && isColor(m.color)) return m.color.toUpperCase();
  return PALETTE[hashId(m ? m.id : '?') % PALETTE.length];
}

function luminance(hex) {
  const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = v.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const INK_DARK = '#2A2620';
const INK_LIGHT = '#F6F0E2';

// 色の上の文字は、濃いインクと明るい地のうち、読みやすいほう
export function onColor(hex) {
  const l = luminance(hex);
  const cDark = (l + 0.05) / (luminance(INK_DARK) + 0.05);
  const cLight = (luminance(INK_LIGHT) + 0.05) / (l + 0.05);
  return cDark >= cLight ? INK_DARK : INK_LIGHT;
}

export function paint(node, m) {
  const c = memberColor(m);
  // CSP: style 属性ではなく CSSOM で渡す
  node.style.setProperty('--m-bg', c);
  node.style.setProperty('--m-fg', onColor(c));
  node.classList.toggle('is-dark-bg', luminance(c) < 0.08);
}

export function avatar(m, size = 40, opts = {}) {
  const span = h('span', { class: `avatar av-${size}`, 'aria-hidden': 'true' });
  paint(span, m);
  const initial = Array.from((m && m.name) || '?')[0] || '?';
  if (m && m.avatar_at && /^[a-z0-9_]+$/.test(m.id)) {
    const img = h('img', {
      alt: '',
      width: size,
      height: size,
      decoding: 'async',
      src: `/api/members/${m.id}/avatar?v=${encodeURIComponent(m.avatar_at)}`,
    });
    img.addEventListener('error', () => {
      img.remove();
      span.classList.remove('has-img');
      span.textContent = initial;
    });
    span.classList.add('has-img');
    span.append(img);
  } else {
    span.textContent = initial;
  }
  if (opts.lamp) span.classList.add('is-now');
  if (opts.away) span.classList.add('is-away');
  return span;
}

/* ---------- 本文（軽い飾り）。DOM を組み立てる ---------- */

const ASCII_WORD = /[A-Za-z0-9_-]/;
const ASCII_NAME = /^[\x21-\x7e]+$/;

// 発言の mentions（id）から、本文の @名前 / @handle を探すための鍵を作る
// everyoneMe: @全員 で自分も呼ばれた（null なら @全員 は飾らない）
export function mentionKeys(members, meId, everyoneMe = null) {
  const keys = [];
  if (everyoneMe != null) {
    keys.push({ key: '全員', ascii: false, me: everyoneMe }); // i18n-ja（打つ言葉。サーバーの @全員 と同じ）
    keys.push({ key: 'everyone', ascii: true, me: everyoneMe });
  }
  for (const m of members) {
    if (!m) continue;
    keys.push({ key: m.handle.toLowerCase(), ascii: true, me: m.id === meId });
    keys.push({ key: m.name.toLowerCase(), ascii: ASCII_NAME.test(m.name), me: m.id === meId });
  }
  keys.sort((a, b) => b.key.length - a.key.length);
  return keys;
}

// サーバー（messages.ts の extractMentions）と同じ当て方
function appendWithMentions(box, text, keys) {
  if (!keys || !keys.length || text.indexOf('@') < 0) {
    box.append(text);
    return;
  }
  const lower = text.toLowerCase();
  let last = 0;
  let i = -1;
  while ((i = lower.indexOf('@', i + 1)) >= 0) {
    for (const k of keys) {
      if (!lower.startsWith(k.key, i + 1)) continue;
      if (k.ascii) {
        const next = lower[i + 1 + k.key.length];
        if (next && ASCII_WORD.test(next)) continue;
      }
      const end = i + 1 + k.key.length;
      if (i > last) box.append(text.slice(last, i));
      box.append(h('span', { class: `mention${k.me ? ' is-me' : ''}`, text: text.slice(i, end) }));
      last = end;
      i = end - 1;
      break;
    }
  }
  if (last < text.length) box.append(text.slice(last));
}

// リンクにするのは http:// と https:// だけ
function safeLink(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const a = h('a', { rel: 'noopener noreferrer', target: '_blank', text: raw });
  a.href = u.href;
  return a;
}

const INLINE_RE = /`([^`\n]+)`|\*\*([^\s*](?:[^\n]*?[^\s*])?)\*\*|(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)/g;

function appendInline(box, text, keys) {
  let last = 0;
  for (const hit of text.matchAll(INLINE_RE)) {
    let end = hit.index + hit[0].length;
    let node = null;
    if (hit[1] !== undefined) {
      node = h('code', { class: 'code-inline', text: hit[1] });
    } else if (hit[2] !== undefined) {
      node = h('strong');
      appendWithMentions(node, hit[2], keys);
    } else {
      // 文のおわりの句読点やかっこは、URL に入れない
      let url = hit[3];
      for (;;) {
        const tail = url[url.length - 1];
        if (/[.,;:!?'*]/.test(tail)) url = url.slice(0, -1);
        else if (tail === ')' && !url.includes('(')) url = url.slice(0, -1);
        else if (tail === ']' && !url.includes('[')) url = url.slice(0, -1);
        else break;
      }
      node = safeLink(url);
      if (!node) continue;
      end = hit.index + url.length;
    }
    if (hit.index > last) appendWithMentions(box, text.slice(last, hit.index), keys);
    box.append(node);
    last = end;
  }
  if (last < text.length) appendWithMentions(box, text.slice(last), keys);
}

const FENCE_RE = /```[^\n`]*\n?([\s\S]*?)```/g;

/** 本文を box に入れる。`コード`・```かたまり```・**太字**・URL・メンションのチップ。 */
export function renderBody(box, text, keys) {
  const body = String(text ?? '');
  let last = 0;
  for (const hit of body.matchAll(FENCE_RE)) {
    if (hit.index > last) appendInline(box, body.slice(last, hit.index).replace(/\n$/, ''), keys);
    box.append(h('pre', { class: 'code-block' }, h('code', { text: hit[1].replace(/\n$/, '') })));
    last = hit.index + hit[0].length;
  }
  if (last < body.length) appendInline(box, last ? body.slice(last).replace(/^\n/, '') : body, keys);
}

/* ---------- いろいろ ---------- */

export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/;

export const isTouch = () => !!(window.matchMedia && window.matchMedia('(hover: none)').matches);
export const isNarrow = () => !!(window.matchMedia && window.matchMedia('(max-width: 759.98px)').matches);

// LINE などのアプリ内ブラウザは、Cookie が続かなかったりするので、ふつうのブラウザで開いてもらう
export function inAppBrowser() {
  return /\bLine\/|FBAN|FBAV|FB_IAB|Instagram|Twitter|MicroMessenger|KAKAOTALK|TikTok|musical_ly/i.test(navigator.userAgent || '');
}

export function deviceLabel(ua) {
  const s = String(ua || '');
  if (!s) return tr('どこかの端末');
  const os = /iPhone/.test(s) ? 'iPhone'
    : /iPad/.test(s) ? 'iPad'
    : /Android/.test(s) ? 'Android'
    : /Macintosh|Mac OS X/.test(s) ? 'Mac'
    : /Windows/.test(s) ? 'Windows'
    : /CrOS/.test(s) ? 'Chromebook'
    : /Linux/.test(s) ? 'Linux' : '';
  const br = /\bLine\//.test(s) ? 'LINE'
    : /Edg\//.test(s) ? 'Edge'
    : /Firefox\/|FxiOS/.test(s) ? 'Firefox'
    : /Chrome\/|CriOS/.test(s) ? 'Chrome'
    : /Safari\//.test(s) ? 'Safari' : '';
  const out = [os, br].filter(Boolean).join(` ${dot} `);
  return out || s.slice(0, 40);
}

export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {
    /* 下の古いやり方で試す */
  }
  try {
    const ta = h('textarea', { class: 'sr-only', readonly: '', 'aria-hidden': 'true' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

// アイコン用: まんなかを正方形に切って size px に小さくし、JPEG にする（サーバーは 96KB まで）
export async function shrinkImage(file, size = 128) {
  if (!file || !/^image\//.test(file.type)) throw new Error(tr('画像のファイルを選んでね'));
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth;
    const hgt = img.naturalHeight;
    const s = Math.min(w, hgt);
    if (!s) throw Object.assign(new Error(tr('この画像は読めなかった')), { shrinkMsg: true });
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFCF5';
    ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (w - s) / 2, (hgt - s) / 2, s, s, 0, 0, size, size);
    for (const q of [0.86, 0.7, 0.5]) {
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', q));
      if (blob && blob.size <= 96 * 1024) return blob;
    }
    throw Object.assign(new Error(tr('画像を小さくできなかった')), { shrinkMsg: true });
  } catch (e) {
    if (e instanceof Error && e.shrinkMsg) throw e; // 上で出した、画面に見せる文言
    throw new Error(tr('この画像は読めなかった。ほかの画像で試してね'));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ---------- お知らせ・確認 ---------- */

export function toast(text, isError = false) {
  const box = $('#toasts');
  if (!box || !text) return;
  const t = h('p', { class: `toast${isError ? ' is-error' : ''}`, text });
  box.append(t);
  while (box.children.length > 3) box.firstElementChild.remove();
  setTimeout(() => t.remove(), isError ? 6000 : 3200);
}

function openDialog(build) {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: 'dialog' });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { dlg.close(); } catch (_) { /* もう閉じている */ }
      dlg.remove();
      resolve(v);
    };
    build(dlg, finish);
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      finish(null);
    });
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) finish(null); // 外側（うしろの幕）を押したら閉じる
    });
    document.body.append(dlg);
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
  });
}

export async function confirmDialog({ title, text, ok = 'OK', cancel = tr('やめる'), danger = false }) {
  const v = await openDialog((dlg, finish) => {
    const okBtn = h('button', { type: 'button', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, text: ok, onclick: () => finish(true) });
    if (title) dlg.append(h('h2', { class: 'dialog-title', text: title }));
    dlg.append(
      h('p', { class: 'dialog-text', text }),
      h('div', { class: 'dialog-actions' },
        h('button', { type: 'button', class: 'btn', text: cancel, autofocus: true, onclick: () => finish(null) }),
        okBtn),
    );
  });
  return v === true;
}

export function askText({ title, label, placeholder = '', ok = 'OK', maxLength = 100, value = '' }) {
  return openDialog((dlg, finish) => {
    const input = h('input', { class: 'input', type: 'text', maxlength: maxLength, placeholder, autocomplete: 'off', 'aria-label': label || title });
    input.value = value;
    const form = h('form', { method: 'dialog' },
      h('h2', { class: 'dialog-title', text: title }),
      label ? h('p', { class: 'hint', text: label }) : null,
      input,
      h('div', { class: 'dialog-actions' },
        h('button', { type: 'button', class: 'btn', text: tr('やめる'), onclick: () => finish(null) }),
        h('button', { type: 'submit', class: 'btn btn-primary', text: ok })),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const v = input.value.trim();
      finish(v || null);
    });
    dlg.append(form);
    setTimeout(() => input.focus(), 0);
  });
}

// 中身が同じなら描きなおさない（入力中の文字や開いた折りたたみを守る）
const sigs = new WeakMap();
export function renderIfChanged(node, data, render, force = false) {
  const sig = JSON.stringify(data);
  if (!force && sigs.get(node) === sig) return false;
  // 中で何か書いている途中なら、いまは触らない（次の機会に描く）
  const active = document.activeElement;
  if (!force && (node.querySelector('[data-editing], details.fold[open]')
    || (active && node.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)))) {
    return false;
  }
  sigs.set(node, sig);
  render();
  return true;
}
