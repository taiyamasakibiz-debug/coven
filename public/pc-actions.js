// PC の発言の操作。
//   - 発言を右クリック: 押した場所から右下に、小さな一覧（日時・絵文字・返信・スレッドで返す・コピー・書きなおす・消す）
//   - 発言にマウスをのせると出る「⋯」からも、同じ一覧を開ける（右クリックを使わない人・キーボードの人用）
// 発言の上の右クリックは、文字を選んでいても coven の一覧（Mac は右クリックで単語が選ばれてしまうため）。
// リンク・画像・動画の上だけは、ブラウザのふつうの右クリックのまま（画像の保存やリンクのコピーのため）。
// 「⋯」は、人の発言なら吹き出し（なければ添付）のすぐ右上、自分の発言なら吹き出しの左上の外がわに置く。
import { tr } from './i18n.js';
import { h, parseDate, fmtClock, fmtDateTime } from './util.js';
import { QUICK } from './messages.js';

let open = null; // { root, prevFocus, cleanup }

function stamp(iso) {
  const d = parseDate(iso);
  return d ? fmtDateTime(d) : '';
}

export function closePcMenu() {
  if (!open) return;
  const { root, prevFocus, cleanup } = open;
  open = null;
  cleanup();
  root.remove();
  if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus({ preventScroll: true });
}

/** (x, y) を左上にして、右下に開く。はみ出すときは、左や上に折り返す */
export function openPcMenu(list, m, x, y, { keyboard = false } = {}) {
  closePcMenu();
  const doIt = (name, data) => {
    closePcMenu();
    list.run(name, m, data);
  };
  const items = list.actionsFor(m).map((a) => h('button', {
    type: 'button',
    role: 'menuitem',
    class: `pm-item${a.danger ? ' is-danger' : ''}`,
    onclick: () => doIt(a.act),
  }, h('span', { class: `ts-icon ts-icon-${a.act}`, 'aria-hidden': 'true' }), h('span', { text: a.label })));

  const menu = h('div', { class: 'pm-menu', role: 'menu', 'aria-label': tr('この発言にすること'), tabindex: '-1' },
    h('p', { class: 'pm-when', text: stamp(m.created_at) }),
    h('div', { class: 'pm-emoji', role: 'group', 'aria-label': tr('リアクション') },
      ...QUICK.map((e) => h('button', { type: 'button', class: 'pm-e', 'aria-label': tr('{0} を付ける・外す', e), text: e, onclick: () => doIt('rx', { emoji: e }) })),
      h('button', {
        type: 'button',
        class: 'pm-e pm-more',
        'aria-label': tr('ほかの絵文字'),
        text: '＋',
        // 絵文字の一覧は、この一覧があった場所に出す
        onclick: () => {
          const r = menu.getBoundingClientRect();
          doIt('rx-more', { at: { x: r.left, y: r.top } });
        },
      })),
    h('div', { class: 'pm-sep', 'aria-hidden': 'true' }),
    ...items);
  const root = h('div', { class: 'pm-layer' }, menu);
  document.body.append(root);

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const r = menu.getBoundingClientRect();
  let left = x;
  let top = y;
  if (left + r.width > vw - 8) left = Math.max(8, x - r.width);
  if (top + r.height > vh - 8) top = Math.max(8, y - r.height);
  menu.style.setProperty('--pm-x', `${Math.round(left)}px`);
  menu.style.setProperty('--pm-y', `${Math.round(top)}px`);

  const buttons = () => [...menu.querySelectorAll('button')];
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closePcMenu();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const bs = buttons();
      const i = bs.indexOf(document.activeElement);
      const next = e.key === 'ArrowDown' ? (i + 1) % bs.length : (i <= 0 ? bs.length - 1 : i - 1);
      bs[next].focus();
    }
  };
  const onDown = (e) => {
    if (!menu.contains(e.target)) closePcMenu();
  };
  const onScroll = (e) => {
    if (!menu.contains(e.target)) closePcMenu();
  };
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', closePcMenu);
  window.addEventListener('blur', closePcMenu);
  open = {
    root,
    prevFocus: document.activeElement,
    cleanup: () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', closePcMenu);
      window.removeEventListener('blur', closePcMenu);
    },
  };
  // キーボードで開いたら、はじめの操作に。マウスなら、一覧そのものに（選択の枠は出さない）
  if (keyboard) items[0]?.focus();
  else menu.focus({ preventScroll: true });
}

/** MessageList に、PC の右クリックの一覧をつける */
export function enablePcActions(list) {
  const ul = list.ul;
  ul.classList.add('is-pc');

  // 「⋯」を吹き出しのすぐ右上に。マウスをのせた（キーボードで入った）発言ごとに、場所をはかる
  let placed = null;
  const place = (li) => {
    if (!li || li === placed) return;
    placed = li;
    const tools = li.querySelector(':scope > .msg-tools');
    const target = li.querySelector('.msg-text:not(:empty)') || li.querySelector('.msg-atts') || li.querySelector('.msg-main');
    if (!tools || !target) return;
    const lr = li.getBoundingClientRect();
    let tr = target.getBoundingClientRect();
    // 添付の並びは横いっぱいなので、中身（画像・ファイル）の外わくではかる
    if (target.classList.contains('msg-atts') && target.children.length) {
      const rs = [...target.children].map((c) => c.getBoundingClientRect());
      tr = { left: Math.min(...rs.map((r) => r.left)), right: Math.max(...rs.map((r) => r.right)), top: Math.min(...rs.map((r) => r.top)) };
    }
    const w = tools.offsetWidth || 38;
    // 人の発言は吹き出しの右上の角。自分の発言は右端に寄っていて、上に時刻があるので、吹き出しの左上の外がわに
    const mine = li.classList.contains('mine');
    const x = mine
      ? Math.max(0, tr.left - lr.left - w - 6)
      : Math.max(0, Math.min(tr.right - lr.left - 8, lr.width - w - 2));
    const y = mine ? tr.top - lr.top - 4 : tr.top - lr.top - 14;
    li.style.setProperty('--tools-x', `${Math.round(x)}px`);
    li.style.setProperty('--tools-y', `${Math.round(y)}px`);
  };
  ul.addEventListener('mouseover', (e) => place(e.target.closest('.msg')));
  ul.addEventListener('focusin', (e) => place(e.target.closest('.msg')));
  ul.addEventListener('mouseleave', () => { placed = null; });
  ul.addEventListener('contextmenu', (e) => {
    const li = e.target.closest('.msg');
    if (!li || !ul.contains(li) || list.editing != null) return;
    if (e.target.closest('a, img, video, audio, textarea, input')) return; // ブラウザのふつうの右クリック
    const m = list.get(Number(li.dataset.id));
    if (!m || m.deleted) return;
    e.preventDefault();
    const kb = e.button !== 2 && e.clientX === 0 && e.clientY === 0; // キーボードのメニューキー
    if (kb) {
      const r = (li.querySelector('.msg-text') || li).getBoundingClientRect();
      openPcMenu(list, m, r.left + 16, r.bottom, { keyboard: true });
    } else {
      openPcMenu(list, m, e.clientX, e.clientY);
    }
  });
}
