// 入力欄（部屋の表と、スレッドのパネルで同じものを使う）。
// - Enter で送る・Shift+Enter で改行（スマホは「送る」ボタン。変換中の Enter では送らない）
// - @ を打つと、部屋にいる人の候補。自分の AI には「✦ すぐ動く」、ほかの人の AI には「📮 受付箱」
// - 送れなかったら、本文を消さずに一言出す
// - 添付: 📎・貼り付け・ドラッグ＆ドロップで、先に上げておいて（POST /api/channels/:id/attachments）、送るとき id を渡す
import { tr, trServer, dot } from './i18n.js';
import { h, avatar, isTouch } from './util.js';
import { S, ownerLabel, nameOf } from './state.js';
import { api } from './api.js';
import { icon } from './icons.js';
import { MAX_BYTES, MAX_COUNT, fmtSize, kindIcon } from './attach.js';

let seq = 0;

const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const p2 = (n) => String(n).padStart(2, '0');

function pastedName(file) {
  const d = new Date();
  const ext = MIME_EXT[file.type] || (/\.([a-z0-9]{1,5})$/i.exec(file.name || '') || [])[1] || 'png';
  return tr('貼り付け-{0}{1}{2}-{3}{4}{5}.{6}', d.getFullYear(), p2(d.getMonth() + 1), p2(d.getDate()), p2(d.getHours()), p2(d.getMinutes()), p2(d.getSeconds()), ext);
}

const hasFiles = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');

/**
 * @param {{ placeholder: string, label: string, candidates: () => any[], channelId: () => string|null,
 *           onSend: (text: string, replyTo: number|null, attachmentIds: any[]) => Promise<void> }} opts
 */
export function createComposer(opts) {
  const uid = `cmp${++seq}`;
  let replyTo = null;
  let sending = false;
  let sugg = [];      // いま出している候補
  let suggAt = -1;    // 本文の中の @ の位置
  let active = 0;

  const notice = h('p', { class: 'notice', role: 'status', hidden: true });
  const replyWho = h('span', { class: 'replying-who' });
  const replyText = h('span', { class: 'replying-text' });
  const replying = h('div', { class: 'replying', hidden: true },
    h('span', { class: 'replying-mark', 'aria-hidden': 'true', text: '↳' }),
    replyWho, replyText,
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': tr('返事をやめる'), text: '×', onclick: () => setReply(null) }));
  const list = h('div', { class: 'suggest', id: `${uid}-list`, role: 'listbox', 'aria-label': tr('メンションの候補'), hidden: true });
  const ta = h('textarea', {
    id: `${uid}-body`, rows: 1, placeholder: opts.placeholder, maxlength: 8000, enterkeyhint: isTouch() ? 'enter' : 'send',
    role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': `${uid}-list`, 'aria-haspopup': 'listbox',
  });
  const sendBtn = h('button', { type: 'submit', class: 'send', 'aria-label': tr('送る'), title: tr('送る') }, icon('arrow-up'));
  const fileInput = h('input', { type: 'file', multiple: true, hidden: true, tabindex: -1, 'aria-hidden': 'true' });
  const attachBtn = h('button', { type: 'button', class: 'attach-btn', 'aria-label': tr('画像・動画・ファイルをつける'), title: tr('ファイルをつける') }, icon('plus'));
  const chips = h('ul', { class: 'attach-chips', 'aria-label': tr('つけるもの'), hidden: true });
  const dropHint = h('p', { class: 'drop-hint', 'aria-hidden': 'true', text: tr('ここに落としてね') });
  const form = h('form', { class: 'compose', autocomplete: 'off' },
    notice, replying, list, chips,
    h('div', { class: 'field' },
      h('label', { class: 'sr-only', for: `${uid}-body`, text: opts.label }),
      attachBtn, ta, sendBtn),
    fileInput, dropHint);

  /* ---- 添付 ---- */
  // item: { file, name, size, kind, previewUrl, state: 'up'|'done'|'err', pct, id, xhr, channelId, el, sub, bar }
  let items = [];

  function removeItemSilently(it) {
    if (it.xhr) { try { it.xhr.abort(); } catch (_) { /* もう終わってる */ } }
    if (it.previewUrl) { URL.revokeObjectURL(it.previewUrl); it.previewUrl = null; }
  }

  // 上げ終わっているものは、サーバーからも取り消す（失敗しても、送る前のものは本人にしか見えないので困らない）
  function discardItem(it) {
    const wasDone = it.state === 'done' && it.id != null;
    removeItemSilently(it);
    if (wasDone) api.del(`/api/attachments/${encodeURIComponent(it.id)}`).catch(() => {});
  }

  function subText(it) {
    if (it.state === 'up') return tr('{0} ・ 上げてる… {1}%', fmtSize(it.size), it.pct);
    if (it.state === 'err') return it.err || tr('上げられなかった');
    return fmtSize(it.size);
  }

  const syncSend = () => sendBtn.classList.toggle('is-wait', items.some((it) => it.state === 'up'));

  function paintItem(it) {
    syncSend();
    it.sub.textContent = subText(it);
    it.bar.hidden = it.state !== 'up';
    it.bar.style.setProperty('--pct', `${it.pct}%`);
    it.el.classList.toggle('is-up', it.state === 'up');
    it.el.classList.toggle('is-err', it.state === 'err');
  }

  function buildChip(it) {
    const isImg = it.kind === 'image' && it.previewUrl;
    const thumb = isImg
      ? h('img', { class: 'attach-thumb', alt: '', src: it.previewUrl })
      : h('span', { class: 'attach-ico', 'aria-hidden': 'true', text: kindIcon(it.kind) });
    it.sub = h('span', { class: 'attach-sub' });
    it.bar = h('span', { class: 'attach-bar', 'aria-hidden': 'true' });
    const x = h('button', { type: 'button', class: 'attach-x', 'aria-label': tr('{0} をはずす', it.name), text: '✕', onclick: () => dropItem(it) });
    it.el = h('li', { class: `attach-chip${isImg ? ' is-image' : ''}` },
      thumb,
      h('span', { class: 'attach-meta' }, h('span', { class: 'attach-name', text: it.name }), it.sub),
      x, it.bar);
    paintItem(it);
    return it.el;
  }

  function paintChips() {
    chips.replaceChildren(...items.map((it) => buildChip(it)));
    chips.hidden = items.length === 0;
    syncSend();
  }

  function dropItem(it) {
    items = items.filter((x) => x !== it);
    discardItem(it);
    paintChips();
    setNotice('');
  }

  // AI 用の縮小版: 長い辺 1568px（Claude が中で縮める大きさ）の JPEG。1.5MB に収まるまで質を下げる
  const AI_COPY_FROM = 1_000_000;
  const AI_EDGE = 1568;
  async function uploadAiCopy(file, id) {
    if (typeof createImageBitmap !== 'function') return;
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, AI_EDGE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * k));
    const hh = Math.max(1, Math.round(bmp.height * k));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = hh;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // 透明なところは白に（JPEG は透明を持てない）
    ctx.fillRect(0, 0, w, hh);
    ctx.drawImage(bmp, 0, 0, w, hh);
    if (bmp.close) bmp.close();
    let blob = null;
    for (const q of [0.85, 0.7, 0.5]) {
      blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', q));
      if (blob && blob.size <= 1_400_000) break;
    }
    if (!blob || blob.size > 1_400_000) return;
    const res = await fetch(`/api/attachments/${encodeURIComponent(id)}/ai-copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', Accept: 'application/json' },
      body: blob,
      credentials: 'same-origin',
    });
    if (!res.ok) throw new Error(String(res.status));
  }

  function upload(it) {
    const chId = it.channelId;
    const xhr = new XMLHttpRequest();
    it.xhr = xhr;
    xhr.open('POST', `/api/channels/${encodeURIComponent(chId)}/attachments`);
    xhr.setRequestHeader('x-file-name', encodeURIComponent(it.name));
    xhr.setRequestHeader('Content-Type', it.file.type || 'application/octet-stream');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable || !it.el) return;
      it.pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
      paintItem(it);
    };
    const fail = (msg) => {
      it.xhr = null;
      it.state = 'err';
      it.err = msg;
      if (it.el) paintItem(it);
    };
    xhr.onerror = () => fail(tr('つながらなかった。✕で外して、もういちど試してね'));
    xhr.ontimeout = xhr.onerror;
    xhr.onload = async () => {
      it.xhr = null;
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (_) { data = null; }
      if (xhr.status >= 200 && xhr.status < 300 && data && data.id != null) {
        it.id = data.id;
        it.pct = 100;
        if (data.name) it.name = data.name;
        const kindChanged = data.kind && data.kind !== it.kind;
        if (data.kind) it.kind = data.kind;
        if (data.size != null) it.size = data.size;
        // 大きい写真は、AI 用の縮小版も上げてから「済み」にする（送るのを待たせる。失敗しても送れる）
        if (it.kind === 'image' && it.size > AI_COPY_FROM && items.includes(it)) {
          it.state = 'up';
          if (it.el) paintItem(it);
          await uploadAiCopy(it.file, it.id).catch(() => {});
        }
        it.state = 'done';
        if (!items.includes(it)) { // 上げているあいだに外された → 取り消す
          discardItem(it);
        } else if (kindChanged) paintChips();
        else paintItem(it);
      } else {
        const msg = data && typeof data.error === 'string' && data.error ? trServer(data.error) : tr('上げられなかった（{0}）', xhr.status);
        fail(msg);
      }
    };
    xhr.send(it.file);
  }

  function addFiles(fileList, fromPaste = false) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const chId = opts.channelId ? opts.channelId() : null;
    if (!chId) return setNotice(tr('部屋を選んでからにしてね'), true);
    let skipped = '';
    let full = false;
    for (const file of files) {
      if (items.length >= MAX_COUNT) { full = true; break; }
      if (file.size > MAX_BYTES) { skipped = tr('「{0}」は大きすぎるよ。25MB までだよ', file.name || tr('ファイル')); continue; }
      if (file.size === 0) { skipped = tr('「{0}」は中身が空みたい', file.name || tr('ファイル')); continue; }
      const generic = !file.name || /^image\.[a-z0-9]+$/i.test(file.name);
      const name = fromPaste && generic ? pastedName(file) : (file.name || pastedName(file));
      const kind = /^image\/(png|jpe?g|gif|webp)$/i.test(file.type) ? 'image' : /^video\//i.test(file.type) ? 'video' : 'file';
      const it = {
        file, name, size: file.size, kind, state: 'up', pct: 0, id: null, xhr: null, channelId: chId,
        previewUrl: kind === 'image' ? URL.createObjectURL(file) : null,
      };
      items.push(it);
    }
    paintChips();
    for (const it of items) if (it.state === 'up' && !it.xhr && it.id == null) upload(it);
    if (full) setNotice(tr('1回に {0} 個までだよ', MAX_COUNT), true);
    else if (skipped) setNotice(skipped, true);
    else setNotice('');
  }

  // 部屋を切り替えるとき・パネルを閉じるときに、送っていない添付を片づける
  function discardAll() {
    const old = items;
    items = [];
    for (const it of old) discardItem(it);
    paintChips();
  }

  attachBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = ''; // 同じファイルをもういちど選べるように
  });

  /* ---- ドラッグ＆ドロップ（この入力欄がある部屋の画面・パネルぜんたい） ---- */
  let dropTimer = 0;
  const zone = () => form.closest('.panel, .main');
  const inZone = (e) => {
    const z = zone();
    return !!z && e.target instanceof Node && z.contains(e.target);
  };
  const clearDrop = () => { clearTimeout(dropTimer); form.classList.remove('is-drop'); };
  const onDragOver = (e) => {
    if (!hasFiles(e) || !inZone(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    form.classList.add('is-drop');
    clearTimeout(dropTimer);
    dropTimer = setTimeout(clearDrop, 160);
  };
  const onDrop = (e) => {
    if (!hasFiles(e) || !inZone(e)) return;
    e.preventDefault();
    clearDrop();
    addFiles(e.dataTransfer.files);
  };
  document.addEventListener('dragover', onDragOver);
  document.addEventListener('drop', onDrop);

  /* ---- 貼り付け ---- */
  ta.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    let files = Array.from(cd.files || []);
    if (!files.length) {
      files = Array.from(cd.items || []).filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
    }
    if (!files.length) return; // 文字は、いままでどおり
    e.preventDefault();
    addFiles(files, true);
  });

  /* ---- 高さ ---- */
  function autosize() {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
  }

  function setNotice(text, isError) {
    notice.textContent = text || '';
    notice.classList.toggle('is-error', !!isError);
    notice.hidden = !text;
  }

  /* ---- 返事（引用） ---- */
  function setReply(m) {
    replyTo = m ? m.id : null;
    replying.hidden = !m;
    if (m) {
      replyWho.textContent = tr('{0} への返事', nameOf(m.author_id));
      const ex = String(m.body || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      replyText.textContent = ex ? `「${ex}」` : (m.attachments && m.attachments.length ? tr('（添付）') : '');
      ta.focus();
    }
  }

  /* ---- @ の候補 ---- */
  const EVERYONE_KEYS = ['全員', 'ぜんいん', 'everyone', 'みんな']; // i18n-ja 打つ言葉（どの言語でも同じ。サーバーの @全員 と同じ）
  function closeSuggest() {
    sugg = [];
    suggAt = -1;
    list.hidden = true;
    list.replaceChildren();
    ta.setAttribute('aria-expanded', 'false');
    ta.removeAttribute('aria-activedescendant');
  }

  function gateTag(m) {
    if (m.kind === 'everyone') return h('span', { class: 'gate-tag is-inbox', text: tr('人だけ') });
    if (m.kind !== 'ai') return null;
    if (m.owner_id === S.me.id) return h('span', { class: 'gate-tag is-run', text: tr('✦ すぐ動く') });
    return h('span', { class: 'gate-tag is-inbox' }, icon('mailbox'), tr('受付箱'));
  }

  function paintSuggest() {
    list.replaceChildren();
    sugg.forEach((m, i) => {
      const sub = m.kind === 'everyone' ? m.sub : m.kind === 'ai' ? `@${m.handle} ${dot} ${ownerLabel(m)}` : `@${m.handle}`;
      const item = h('div', {
        class: 'suggest-item', id: `${uid}-opt${i}`, role: 'option', 'aria-selected': String(i === active), data: { i },
      },
        avatar(m, 28),
        h('span', { class: 'suggest-main' }, h('span', { class: 'suggest-name', text: m.name }), h('span', { class: 'suggest-sub', text: sub })),
        gateTag(m));
      list.append(item);
    });
    list.hidden = sugg.length === 0;
    ta.setAttribute('aria-expanded', String(sugg.length > 0));
    if (sugg.length) {
      ta.setAttribute('aria-activedescendant', `${uid}-opt${active}`);
      const cur = list.children[active];
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
    } else {
      ta.removeAttribute('aria-activedescendant');
    }
  }

  function updateSuggest() {
    const caret = ta.selectionStart ?? ta.value.length;
    if (caret !== (ta.selectionEnd ?? caret)) return closeSuggest();
    const before = ta.value.slice(0, caret);
    const hit = /(^|[\s　(（「『、。])@([^\s@　]{0,24})$/.exec(before);
    if (!hit) return closeSuggest();
    const q = hit[2].toLowerCase();
    const all = opts.candidates();
    const scored = [];
    for (const m of all) {
      const n = m.name.toLowerCase();
      const hd = m.handle.toLowerCase();
      const rank = n.startsWith(q) || hd.startsWith(q) ? 0 : n.includes(q) || hd.includes(q) ? 1 : -1;
      if (rank >= 0) scored.push({ m, rank });
    }
    scored.sort((a, b) => a.rank - b.rank);
    // @全員: 部屋の「人」みんなに通知（AI は入れない）。ほかに人が2人以上いる部屋だけ出す
    const people = all.filter((m) => m.kind === 'human').length;
    if (people >= 2 && EVERYONE_KEYS.some((k) => k.startsWith(q))) {
      scored.unshift({ m: { id: 'everyone', name: tr('全員'), handle: 'everyone', kind: 'everyone', color: null, sub: tr('部屋の人 {0}人に通知（AI はのぞく）', people) }, rank: 0 });
    }
    sugg = scored.slice(0, 8).map((x) => x.m);
    suggAt = caret - hit[2].length - 1;
    active = Math.min(active, Math.max(0, sugg.length - 1));
    paintSuggest();
  }

  function pick(i) {
    const m = sugg[i];
    if (!m || suggAt < 0) return;
    const caret = ta.selectionStart ?? ta.value.length;
    ta.setRangeText(`@${m.name} `, suggAt, caret, 'end');
    closeSuggest();
    autosize();
    ta.focus();
  }

  list.addEventListener('mousedown', (e) => e.preventDefault()); // 入力欄のフォーカスを保つ
  list.addEventListener('click', (e) => {
    const item = e.target.closest('.suggest-item');
    if (item) pick(Number(item.dataset.i));
  });

  /* ---- 送る ---- */
  async function send() {
    if (sending) return;
    const text = ta.value;
    if (items.some((it) => it.state === 'up')) return setNotice(tr('上げてるから、ちょっと待ってね'), true);
    const ready = items.filter((it) => it.state === 'done');
    if (!text.trim() && !ready.length) {
      if (items.length) setNotice(tr('上げられなかったものは、✕で外してね'), true);
      return;
    }
    sending = true;
    sendBtn.disabled = true;
    sendBtn.setAttribute('aria-busy', 'true');
    setNotice('');
    closeSuggest();
    // 送っているあいだに次を書きはじめても消えないように、先に欄を空ける。送れなかったら本文を戻す
    const replyMsg = replyTo;
    const replyLabel = [replyWho.textContent, replyText.textContent];
    const sentItems = items;
    const sentChannel = opts.channelId ? opts.channelId() : null;
    items = [];
    paintChips();
    ta.value = '';
    replyTo = null;
    replying.hidden = true;
    autosize();
    try {
      await opts.onSend(text, replyMsg, ready.map((it) => it.id));
      for (const it of sentItems) removeItemSilently(it); // 送れたので、サーバーに取り消しは要らない
    } catch (err) {
      ta.value = ta.value ? `${text}\n${ta.value}` : text;
      if (replyMsg != null && replyTo == null) {
        replyTo = replyMsg;
        [replyWho.textContent, replyText.textContent] = replyLabel;
        replying.hidden = false;
      }
      if ((opts.channelId ? opts.channelId() : null) === sentChannel) {
        items = sentItems.concat(items); // 添付も、そのまま戻す
        paintChips();
      } else {
        for (const it of sentItems) discardItem(it); // 部屋が変わっていたら、戻せない
      }
      autosize();
      setNotice((sentItems.length ? tr('送れなかった。本文も添付もそのまま残してあるよ（{0}）', err && err.message ? err.message : tr('もういちど試してね')) : tr('送れなかった。本文そのまま残してあるよ（{0}）', err && err.message ? err.message : tr('もういちど試してね'))), true);
    } finally {
      sending = false;
      sendBtn.disabled = false;
      sendBtn.removeAttribute('aria-busy');
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    send();
  });

  ta.addEventListener('input', () => {
    autosize();
    active = 0;
    updateSuggest();
    if (!notice.hidden && notice.classList.contains('is-error')) setNotice('');
  });
  ta.addEventListener('click', updateSuggest);
  ta.addEventListener('blur', () => setTimeout(closeSuggest, 120));

  ta.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 変換中は、なにもしない
    if (sugg.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        active = (active + (e.key === 'ArrowDown' ? 1 : sugg.length - 1)) % sugg.length;
        return paintSuggest();
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        return pick(active);
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        return closeSuggest();
      }
    }
    if (e.key === 'Escape' && replyTo != null) {
      e.preventDefault();
      e.stopPropagation();
      return setReply(null);
    }
    if (e.key === 'Enter') {
      if (e.metaKey || e.ctrlKey || (!e.shiftKey && !isTouch())) {
        e.preventDefault();
        form.requestSubmit();
      }
    }
  });
  ta.addEventListener('keyup', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') updateSuggest();
  });

  window.addEventListener('resize', autosize);

  return {
    root: form,
    focus: () => ta.focus(),
    setReply,
    getDraft: () => ta.value,
    discardAttachments: discardAll,
    destroy() {
      discardAll();
      clearDrop();
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('drop', onDrop);
      window.removeEventListener('resize', autosize);
    },
    setDraft(text) {
      ta.value = text || '';
      closeSuggest();
      setNotice('');
      autosize();
    },
    setPlaceholder(text) {
      ta.placeholder = text;
    },
    hasFocus: () => document.activeElement === ta,
  };
}
