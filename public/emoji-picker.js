// 絵文字の一覧（iPhone の絵文字の一覧に寄せる）。
//   - スマホ: 下から出るシート（つまみを下に引くか、まわりを押すと閉じる）
//   - PC: 押したところに出る小さな窓
//   - 上に検索（日本語・英語・ひらがな/カタカナどちらでも）、その下にカテゴリ、「よく使う」はこの端末に覚える
// データは public/emoji-ja.json（emojibase-data, MIT。作り方は scripts/build-emoji.mjs）。開いたときだけ読む。
// 絵は端末の文字で描く（iPhone なら Apple の絵文字）。
import { tr } from './i18n.js';
import { h, isTouch, isNarrow } from './util.js';

const RECENT_KEY = 'coven.emoji.recent';
const RECENT_MAX = 24;
const SECTIONS = [
  { icon: '😀', label: tr('顔と気持ち') },
  { icon: '👋', label: tr('人と体') },
  { icon: '🐶', label: tr('動物と自然') },
  { icon: '🍔', label: tr('食べ物と飲み物') },
  { icon: '✈️', label: tr('旅行と場所') },
  { icon: '⚽', label: tr('活動') },
  { icon: '💡', label: tr('もの') },
  { icon: '💕', label: tr('記号') },
  { icon: '🏳️', label: tr('旗') },
];

let dataP = null; // Promise<[[emoji, label, words][]]>
function loadData() {
  if (!dataP) {
    dataP = fetch('/emoji-ja.json', { credentials: 'same-origin' })
      .then((r) => {
        if (!r.ok) throw new Error(tr('絵文字の一覧を読めなかった（{0}）', r.status));
        return r.json();
      })
      .then((d) => d.groups.map((g) => g.map(([e, label, words]) => [e, label, kana(words)])))
      .catch((err) => {
        dataP = null; // 次に開いたときにもう一度
        throw err;
      });
  }
  return dataP;
}

// カタカナをひらがなに（「ねこ」で「ネコ」も見つかるように）
function kana(s) {
  return String(s).toLowerCase().replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function readRecent() {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, RECENT_MAX) : [];
  } catch (_) {
    return [];
  }
}
function remember(e) {
  try {
    const next = [e, ...readRecent().filter((x) => x !== e)].slice(0, RECENT_MAX);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch (_) {
    /* 覚えられなくても使える */
  }
}

// ひらがなで打ったときに、漢字の言葉にも当たるように（データの言葉は漢字が多い）
const READING = {
  わらう: '笑', わらい: '笑', えがお: '笑顔', なく: '泣', なき: '泣', なみだ: '涙', おこる: '怒', いかり: '怒',
  かお: '顔', こころ: '心', あい: '愛', すき: '好', うれしい: '嬉', かなしい: '悲', たのしい: '楽', びっくり: '驚',
  おどろく: '驚', つかれ: '疲', ねむい: '眠', ねる: '寝', あせ: '汗', こまる: '困', はずかしい: '恥', かんがえる: '考',
  おめでとう: '祝', いわい: '祝', ありがとう: '感謝', かんしゃ: '感謝', はくしゅ: '拍手', おねがい: '願', いのり: '祈',
  て: '手', め: '目', くち: '口', みみ: '耳', あし: '足', ひと: '人', おとこ: '男', おんな: '女', こども: '子',
  いぬ: '犬', ねこ: '猫', とり: '鳥', さかな: '魚', うま: '馬', うし: '牛', ぶた: '豚', さる: '猿', くま: '熊', むし: '虫',
  はな: '花', き: '木', くさ: '草', ほし: '星', つき: '月', たいよう: '太陽', そら: '空', あめ: '雨', ゆき: '雪',
  かみなり: '雷', かぜ: '風', ひ: '火', ほのお: '炎', みず: '水', うみ: '海', やま: '山',
  たべもの: '食', のみもの: '飲', さけ: '酒', おちゃ: '茶', ごはん: 'ご飯', にく: '肉', やさい: '野菜', くだもの: '果物',
  くるま: '車', でんしゃ: '電車', ひこうき: '飛行機', ふね: '船', いえ: '家', がっこう: '学校',
  おんがく: '音楽', うた: '歌', ほん: '本', かね: '金', おかね: 'お金', じかん: '時', でんわ: '電話', てがみ: '手紙',
  しろ: '白', くろ: '黒', あか: '赤', あお: '青', きいろ: '黄', みどり: '緑', ばつ: 'バツ', まる: '丸',
};
function alts(word) {
  const out = [word];
  for (const [k, v] of Object.entries(READING)) {
    // 打っている途中（「わら」）でも当たるように、2文字からは先頭一致で
    if (k === word || (word.length >= 2 && k.startsWith(word))) out.push(kana(v));
  }
  return out;
}

let current = null; // いま開いている一覧（1つだけ）

/**
 * 絵文字を1つ選んでもらう。閉じたら null。
 * at: PC で窓を出す場所（左上の点）。なければ画面のまんなか
 */
export function pickEmoji({ at = null, title = tr('リアクション') } = {}) {
  if (current) current.finish(null);
  const sheet = isTouch() || isNarrow();
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const search = h('input', {
      class: 'ep-search',
      type: 'search',
      placeholder: tr('絵文字を検索'),
      autocomplete: 'off',
      enterkeyhint: 'search',
      'aria-label': tr('絵文字を検索'),
    });
    const tabs = h('div', { class: 'ep-tabs', role: 'tablist', 'aria-label': tr('カテゴリ') });
    const body = h('div', { class: 'ep-body' }, h('p', { class: 'ep-note', text: tr('読みこみ中…') }));
    const handle = sheet ? h('div', { class: 'ep-grab', 'aria-hidden': 'true' }) : null;
    const panel = h('div', {
      class: `ep-panel ${sheet ? 'is-sheet' : 'is-pop'}`,
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': title,
    },
    handle,
    sheet ? h('h2', { class: 'ep-title', text: title }) : null,
    h('div', { class: 'ep-search-wrap' }, search),
    tabs,
    body);
    const backdrop = h('div', { class: 'ep-backdrop' });
    const root = h('div', { class: `ep-layer${sheet ? ' is-sheet' : ''}` }, backdrop, panel);
    document.body.append(root);

    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      current = null;
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      if (value) remember(value);
      root.classList.remove('is-open');
      setTimeout(() => root.remove(), sheet ? 220 : 120);
      if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus({ preventScroll: true });
      resolve(value || null);
    };
    current = { finish };
    backdrop.addEventListener('click', () => finish(null));

    // PC: 押したところから右下に。はみ出すなら折り返す
    const place = () => {
      if (sheet) return;
      const r = panel.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let x = at ? at.x : (vw - r.width) / 2;
      let y = at ? at.y : (vh - r.height) / 2;
      if (x + r.width > vw - 8) x = Math.max(8, vw - r.width - 8);
      if (y + r.height > vh - 8) y = Math.max(8, (at ? at.y - r.height : vh - r.height - 8));
      panel.style.setProperty('--ep-x', `${Math.round(Math.max(8, x))}px`);
      panel.style.setProperty('--ep-y', `${Math.round(Math.max(8, y))}px`);
    };
    const onResize = () => place();
    place();
    window.addEventListener('resize', onResize);

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    };
    document.addEventListener('keydown', onKey, true);

    // スマホ: つまみ（と見出し）を下に引いたら閉じる
    if (sheet) {
      let startY = null;
      let dy = 0;
      const grabZone = [handle, panel.querySelector('.ep-title')];
      grabZone.forEach((z) => z && z.addEventListener('touchstart', (e) => {
        startY = e.touches[0].clientY;
        dy = 0;
        panel.classList.add('is-dragging');
      }, { passive: true }));
      panel.addEventListener('touchmove', (e) => {
        if (startY == null) return;
        dy = Math.max(0, e.touches[0].clientY - startY);
        panel.style.setProperty('--ep-drag', `${dy}px`);
        if (e.cancelable) e.preventDefault();
      }, { passive: false });
      const end = () => {
        if (startY == null) return;
        startY = null;
        panel.classList.remove('is-dragging');
        panel.style.removeProperty('--ep-drag');
        if (dy > 90) finish(null);
      };
      panel.addEventListener('touchend', end);
      panel.addEventListener('touchcancel', end);
    }

    setTimeout(() => root.classList.add('is-open'), 16);
    // PC はすぐ検索に打てるように。スマホはキーボードでシートが隠れるので、押されるまで待つ
    if (!sheet) search.focus({ preventScroll: true });
    else {
      panel.setAttribute('tabindex', '-1');
      panel.focus({ preventScroll: true });
    }

    loadData().then((groups) => {
      if (done) return;
      build(groups);
    }).catch((err) => {
      if (done) return;
      body.replaceChildren(h('p', { class: 'ep-note', text: err.message || tr('絵文字の一覧を読めなかった') }));
    });

    function cell(e, label) {
      return h('button', { type: 'button', class: 'ep-e', 'aria-label': label || e, title: label || '', text: e, data: { e } });
    }

    function build(groups) {
      const recent = readRecent();
      const secs = [];
      const sectionEls = [];
      if (recent.length) secs.push({ icon: '🕘', label: tr('よく使う'), items: recent.map((e) => [e, '']) });
      groups.forEach((items, i) => secs.push({ ...SECTIONS[i], items }));

      const list = h('div', { class: 'ep-list' });
      const tabBtns = secs.map((s, i) => h('button', {
        type: 'button',
        class: 'ep-tab',
        role: 'tab',
        'aria-label': s.label,
        title: s.label,
        text: s.icon,
        onclick: () => {
          search.value = '';
          showAll();
          list.scrollTop = sectionEls[i].offsetTop - list.offsetTop;
          setActive(i);
        },
      }));
      tabs.replaceChildren(...tabBtns);
      secs.forEach((s) => {
        const sec = h('section', { class: 'ep-sec' },
          h('h3', { class: 'ep-sec-title', text: s.label }),
          h('div', { class: 'ep-grid' }, ...s.items.map(([e, label]) => cell(e, label))));
        sectionEls.push(sec);
        list.append(sec);
      });
      const results = h('div', { class: 'ep-grid' });
      const resultBox = h('section', { class: 'ep-sec ep-results', hidden: true },
        h('h3', { class: 'ep-sec-title', text: tr('見つかった絵文字') }), results);
      const empty = h('p', { class: 'ep-note', hidden: true, text: tr('見つからなかった…ちがう言葉でさがしてみて') });
      list.prepend(resultBox, empty);
      body.replaceChildren(list);

      let active = -1;
      function setActive(i) {
        if (i === active) return;
        active = i;
        tabBtns.forEach((b, j) => {
          b.classList.toggle('is-active', j === i);
          b.setAttribute('aria-selected', j === i ? 'true' : 'false');
        });
      }
      setActive(0);
      list.addEventListener('scroll', () => {
        if (!resultBox.hidden) return;
        const y = list.scrollTop + 12;
        let i = 0;
        sectionEls.forEach((s, j) => {
          if (s.offsetTop - list.offsetTop <= y) i = j;
        });
        setActive(i);
      }, { passive: true });

      function showAll() {
        resultBox.hidden = true;
        empty.hidden = true;
        sectionEls.forEach((s) => { s.hidden = false; });
      }

      const all = groups.flat();
      let firstHit = null;
      search.addEventListener('input', () => {
        const q = kana(search.value.trim());
        if (!q) {
          firstHit = null;
          showAll();
          return;
        }
        const words = q.split(/\s+/).map(alts);
        // 名前に当たる → 言葉の頭に当たる → どこかに当たる、の順に並べる
        const scored = [];
        for (const it of all) {
          const w = it[2];
          const sw = ` ${w}`;
          const lab = kana(it[1]);
          let score = 0;
          let ok = true;
          for (const xs of words) {
            let best = 9;
            for (const x of xs) {
              if (lab.startsWith(x)) best = Math.min(best, 0);
              else if (lab.includes(x)) best = Math.min(best, 1);
              else if (sw.includes(` ${x}`)) best = Math.min(best, 2);
              else if (w.includes(x)) best = Math.min(best, 3);
            }
            if (best === 9) {
              ok = false;
              break;
            }
            score += best;
          }
          if (ok) scored.push([score, it]);
        }
        const hits = scored.sort((x, y) => x[0] - y[0]).slice(0, 240).map((x) => x[1]);
        firstHit = hits[0] ? hits[0][0] : null;
        results.replaceChildren(...hits.map(([e, label]) => cell(e, label)));
        sectionEls.forEach((s) => { s.hidden = true; });
        resultBox.hidden = hits.length === 0;
        empty.hidden = hits.length !== 0;
        list.scrollTop = 0;
      });
      search.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          if (firstHit) finish(firstHit);
        }
      });

      list.addEventListener('click', (e) => {
        const b = e.target.closest('.ep-e');
        if (b) finish(b.dataset.e);
      });
    }
  });
}
