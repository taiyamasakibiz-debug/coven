// スマホの発言の操作。
//   - 長押し: まわりをぼかして、上に絵文字の列、まんなかにその発言、下に操作の一覧（返信・スレッドで返す・コピー・書きなおす・消す）
//   - 右にスワイプ: 返信の矢印が出る。離すと「返信」か「スレッドで返す」を選べる（スレッドの中では、すぐ返信）
// DOM は h() で組み立てる（innerHTML は使わない）。CSP に合わせて、位置は style.setProperty だけで動かす。
import { tr } from './i18n.js';
import { h } from './util.js';
import { QUICK } from './messages.js';

const HOLD_MS = 450;
const MOVE_CANCEL = 10;
const SWIPE_MAX = 88;
const SWIPE_FIRE = 56;

const SKIP = 'a, button, textarea, input, select, summary, video, audio, .msg-attach img';

let openSheet = null; // いま開いている長押しの一覧（1つだけ）

function buzz() {
  try {
    if (navigator.vibrate) navigator.vibrate(10);
  } catch (_) {
    /* 震えなくてもいい */
  }
}

function closeSheet() {
  if (!openSheet) return;
  const { root, prevFocus, onKey } = openSheet;
  openSheet = null;
  document.removeEventListener('keydown', onKey, true);
  root.classList.add('is-leaving');
  setTimeout(() => root.remove(), 160);
  if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true });
}

/** 長押しの一覧を開く */
function showSheet(list, li, m) {
  closeSheet();
  const rect = li.querySelector('.msg-main')?.getBoundingClientRect() || li.getBoundingClientRect();
  const doIt = (name, data) => {
    closeSheet();
    list.run(name, m, data);
  };

  const bar = h('div', { class: 'ts-bar', role: 'group', 'aria-label': tr('リアクション') },
    ...QUICK.map((e) => h('button', { type: 'button', class: 'ts-emoji', 'aria-label': tr('{0} を付ける・外す', e), text: e, onclick: () => doIt('rx', { emoji: e }) })),
    h('button', { type: 'button', class: 'ts-emoji ts-more', 'aria-label': tr('ほかの絵文字'), text: '＋', onclick: () => doIt('rx-more') }));

  // 発言の写し（さわれない）。元の場所に重ねて、浮いて見えるようにする
  const copy = (li.querySelector('.msg-main') || li).cloneNode(true);
  copy.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
  copy.querySelectorAll('button, a, video').forEach((n) => n.setAttribute('tabindex', '-1'));
  const mine = li.classList.contains('mine');
  // msg（と mine）を付けておくと、吹き出しの見た目がそのまま写る
  const card = h('div', { class: `ts-card msg${mine ? ' mine' : ''}`, 'aria-hidden': 'true' }, copy);

  const menu = h('div', { class: 'ts-menu', role: 'menu', 'aria-label': tr('この発言にすること') },
    ...list.actionsFor(m).map((a) => h('button', {
      type: 'button',
      role: 'menuitem',
      class: `ts-item${a.danger ? ' is-danger' : ''}`,
      onclick: () => doIt(a.act),
    }, h('span', { class: `ts-icon ts-icon-${a.act}`, 'aria-hidden': 'true' }), h('span', { text: a.label }))));

  const panel = h('div', { class: `ts-panel${mine ? ' is-mine' : ''}` }, bar, card, menu);
  const root = h('div', { class: 'ts-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('発言の操作') },
    h('div', { class: 'ts-backdrop', onclick: closeSheet }), panel);
  document.body.append(root);
  // 長押しといっしょに文字が選ばれていたら、外す
  try {
    window.getSelection()?.removeAllRanges();
  } catch (_) {
    /* なくてもいい */
  }
  // 開いた指が触れているあいだは、写しの文字も選べない。一度指を離したら、もう一度の長押しで選べる
  root.classList.add('is-held');
  const release = () => {
    root.classList.remove('is-held');
    document.removeEventListener('touchend', release, true);
    document.removeEventListener('touchcancel', release, true);
  };
  document.addEventListener('touchend', release, true);
  document.addEventListener('touchcancel', release, true);

  // 置き場所: 発言のもとの高さに合わせる。はみ出すなら、画面の中に収める
  const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  const maxCard = Math.min(rect.height, vh * 0.42);
  card.style.setProperty('--ts-card-max', `${Math.round(maxCard)}px`);
  const panelH = panel.getBoundingClientRect().height;
  const barH = bar.getBoundingClientRect().height + 12;
  let top = rect.top - barH;
  top = Math.max(12, Math.min(top, vh - panelH - 12));
  panel.style.setProperty('--ts-top', `${Math.round(top)}px`);

  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSheet();
    }
  };
  document.addEventListener('keydown', onKey, true);
  openSheet = { root, prevFocus: document.activeElement, onKey };
  // 次のコマで開く（裏のタブで rAF が止まっていても開くように、setTimeout も使う）
  setTimeout(() => root.classList.add('is-open'), 16);
  // 指で開いたので、はじめの項目に選択の枠は出さない（読み上げのために、一覧そのものにだけ注目を移す）
  menu.setAttribute('tabindex', '-1');
  menu.focus({ preventScroll: true });
}

/** スワイプのあと: 返信かスレッドで返すかを選ぶ小さな一覧 */
function showChooser(list, li, m) {
  closeSheet();
  const rect = li.getBoundingClientRect();
  const doIt = (name) => {
    closeSheet();
    list.run(name, m);
  };
  const box = h('div', { class: 'ts-chooser', role: 'menu', 'aria-label': tr('返し方') },
    h('button', { type: 'button', role: 'menuitem', class: 'ts-item', onclick: () => doIt('reply') },
      h('span', { class: 'ts-icon ts-icon-reply', 'aria-hidden': 'true' }), h('span', { text: tr('返信') })),
    h('button', { type: 'button', role: 'menuitem', class: 'ts-item', onclick: () => doIt('thread') },
      h('span', { class: 'ts-icon ts-icon-thread', 'aria-hidden': 'true' }), h('span', { text: tr('スレッドで返す') })));
  const root = h('div', { class: 'ts-sheet is-light', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('返し方') },
    h('div', { class: 'ts-backdrop', onclick: closeSheet }), box);
  document.body.append(root);
  const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  const bh = box.getBoundingClientRect().height;
  const top = Math.max(12, Math.min(rect.top + rect.height / 2 - bh / 2, vh - bh - 12));
  box.style.setProperty('--ts-top', `${Math.round(top)}px`);
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSheet();
    }
  };
  document.addEventListener('keydown', onKey, true);
  openSheet = { root, prevFocus: document.activeElement, onKey };
  // 次のコマで開く（裏のタブで rAF が止まっていても開くように、setTimeout も使う）
  setTimeout(() => root.classList.add('is-open'), 16);
  box.setAttribute('tabindex', '-1');
  box.focus({ preventScroll: true });
}

/** MessageList に、スマホの長押しとスワイプをつける */
export function enableTouchActions(list) {
  const ul = list.ul;
  ul.classList.add('is-touch');
  let st = null; // { li, m, x, y, timer, mode: null|'hold'|'swipe'|'scroll', dx, fired }

  const reset = () => {
    if (!st) return;
    clearTimeout(st.timer);
    const { li } = st;
    li.classList.remove('is-holding', 'is-swiping', 'is-swipe-ready');
    li.style.removeProperty('--swipe-x');
    st = null;
  };

  // 指が触れているあいだは、発言の文字を選ばせない（長押しの一覧と、iPhone の文字選択がかぶらないように）
  const unpress = () => document.documentElement.classList.remove('is-pressing');
  ul.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || list.editing != null) return;
    const li = e.target.closest('.msg');
    if (!li || !ul.contains(li) || e.target.closest(SKIP)) return;
    const m = list.get(Number(li.dataset.id));
    if (!m || m.deleted) return;
    const t = e.touches[0];
    st = { li, m, x: t.clientX, y: t.clientY, mode: null, dx: 0, fired: false };
    document.documentElement.classList.add('is-pressing');
    li.classList.add('is-holding');
    st.timer = setTimeout(() => {
      if (!st || st.mode) return;
      st.mode = 'hold';
      buzz();
      const { li: l, m: mm } = st;
      reset();
      showSheet(list, l, mm);
    }, HOLD_MS);
  }, { passive: true });

  ul.addEventListener('touchmove', (e) => {
    if (!st) return;
    const t = e.touches[0];
    const dx = t.clientX - st.x;
    const dy = t.clientY - st.y;
    if (!st.mode) {
      if (Math.abs(dx) < MOVE_CANCEL && Math.abs(dy) < MOVE_CANCEL) return;
      clearTimeout(st.timer);
      st.li.classList.remove('is-holding');
      // 右へ、横の動きが大きいときだけスワイプ。ほかはふつうのスクロール
      st.mode = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.4 ? 'swipe' : 'scroll';
      if (st.mode === 'swipe') st.li.classList.add('is-swiping');
    }
    if (st.mode !== 'swipe') return;
    if (e.cancelable) e.preventDefault();
    st.dx = Math.max(0, Math.min(SWIPE_MAX, dx));
    st.li.style.setProperty('--swipe-x', `${st.dx}px`);
    const ready = st.dx >= SWIPE_FIRE;
    if (ready && !st.fired) buzz();
    st.fired = ready;
    st.li.classList.toggle('is-swipe-ready', ready);
  }, { passive: false });

  const end = () => {
    if (!st) return;
    const { mode, fired, li, m } = st;
    reset();
    if (mode === 'swipe' && fired) {
      if (list.ctx.inThread) list.run('reply', m);
      else showChooser(list, li, m);
    }
  };
  ul.addEventListener('touchend', (e) => {
    unpress();
    end(e);
  });
  ul.addEventListener('touchcancel', () => {
    unpress();
    reset();
  });
  // ブラウザの長押しメニュー（コピー・共有など）は出さない。代わりに coven の一覧を出す
  ul.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.msg') && !e.target.closest('a, img, video, textarea, input')) e.preventDefault();
  });
}
