// 添付の見せ方（発言の中・大きく見る重ね表示）と、大きさの文字。
// ファイル名などは、ぜんぶ textContent（h の text）で出す。
import { tr, dot } from './i18n.js';
import { h } from './util.js';

export const MAX_BYTES = 25 * 1024 * 1024;
export const MAX_COUNT = 10;

export const attUrl = (id) => `/api/attachments/${encodeURIComponent(id)}`;

export function fmtSize(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b}B`;
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))}KB`;
  const mb = b / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)}MB`;
}

export const kindIcon = (kind) => (kind === 'video' ? '🎞️' : '📄');

/* ---------- 大きく見る（ライトボックス） ---------- */

let box = null;

export function closeLightbox() {
  if (!box) return;
  const { root, onKey, back } = box;
  box = null;
  document.removeEventListener('keydown', onKey, true);
  root.remove();
  if (back && back.isConnected) back.focus({ preventScroll: true });
}

export function openLightbox(att) {
  closeLightbox();
  const back = document.activeElement;
  const img = h('img', { class: 'lb-img', alt: att.name, src: attUrl(att.id) });
  const stage = h('div', { class: 'lb-stage' }, img);
  img.addEventListener('error', () => {
    stage.replaceChildren(h('p', { class: 'lb-broken', text: tr('見られなくなった画像') }));
  });
  const closeBtn = h('button', { type: 'button', class: 'lb-btn', 'aria-label': tr('閉じる'), text: '✕', onclick: closeLightbox });
  const dl = h('a', { class: 'lb-btn lb-dl', href: `${attUrl(att.id)}?download=1`, download: att.name, text: tr('ダウンロード') });
  const bar = h('div', { class: 'lb-bar' },
    h('span', { class: 'lb-name', text: att.name }),
    h('span', { class: 'lb-size', text: fmtSize(att.size) }),
    dl, closeBtn);
  const root = h('div', { class: 'lightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('{0} を大きく見る', att.name) }, bar, stage);
  // 背景（画像と道具のあいだ）を押したら閉じる
  root.addEventListener('click', (e) => {
    if (e.target === root || e.target === stage) closeLightbox();
  });
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeLightbox();
    } else if (e.key === 'Tab') {
      // 重ね表示の外に出ないように、2つのボタンのあいだだけ回す
      const first = dl;
      const last = closeBtn;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!root.contains(document.activeElement)) { e.preventDefault(); closeBtn.focus(); }
    }
  };
  document.addEventListener('keydown', onKey, true);
  document.body.append(root);
  box = { root, onKey, back };
  closeBtn.focus({ preventScroll: true });
}

/* ---------- 発言の中 ---------- */

function brokenMark() {
  return h('span', { class: 'att-broken', role: 'img', 'aria-label': tr('見られなくなった画像'), text: tr('🖼️ 見られなくなった画像') });
}

function imageThumb(a) {
  const img = h('img', { class: 'att-img', alt: a.name, src: attUrl(a.id), loading: 'lazy', decoding: 'async' });
  const btn = h('button', { type: 'button', class: 'att-thumb is-loading', 'aria-label': tr('{0} を大きく見る', a.name) }, img);
  const done = () => {
    btn.classList.remove('is-loading');
    // 縦横の比を保って、幅 320・高さ 240 に収める（引き伸ばさない）
    const w = img.naturalWidth;
    const hh = img.naturalHeight;
    if (w && hh) img.style.setProperty('width', `${Math.max(24, Math.round(w * Math.min(1, 320 / w, 240 / hh)))}px`);
  };
  img.addEventListener('load', done);
  img.addEventListener('error', () => btn.replaceWith(brokenMark()));
  btn.addEventListener('click', () => openLightbox(a));
  return btn;
}

function videoPlayer(a) {
  const v = h('video', { class: 'att-video', controls: true, preload: 'metadata', playsinline: true, src: attUrl(a.id), 'aria-label': a.name });
  const wrap = h('div', { class: 'att-videobox' }, v, h('span', { class: 'att-cap', text: `${a.name} ${dot} ${fmtSize(a.size)}` }));
  v.addEventListener('error', () => {
    wrap.replaceWith(h('span', { class: 'att-broken', text: tr('🎞️ 見られなくなった動画') }));
  });
  return wrap;
}

function fileChip(a) {
  return h('a', { class: 'att-file', href: `${attUrl(a.id)}?download=1`, download: a.name, 'aria-label': tr('{0}（{1}）をダウンロード', a.name, fmtSize(a.size)) },
    h('span', { class: 'att-file-ico', 'aria-hidden': 'true', text: kindIcon(a.kind) }),
    h('span', { class: 'att-file-name', text: a.name }),
    h('span', { class: 'att-file-size', text: fmtSize(a.size) }));
}

/** 発言につく添付をぜんぶ並べた箱。なければ null */
export function buildAttachments(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const wrap = h('div', { class: 'msg-atts' });
  for (const a of list) {
    if (!a || a.id == null) continue;
    if (a.kind === 'image') wrap.append(imageThumb(a));
    else if (a.kind === 'video') wrap.append(videoPlayer(a));
    else wrap.append(fileChip(a));
  }
  return wrap.childElementCount ? wrap : null;
}
