// 発言の一覧（部屋の表と、スレッドのパネルの両方で使う）。
// 1つの発言 = 1つの <li>。変わった発言だけ、その <li> を作りなおす（全部は描きなおさない）。
import { tr, listSep } from './i18n.js';
import { h, avatar, renderBody, mentionKeys, parseDate, fmtClock, fmtDay, dayKey, ago, isTouch } from './util.js';
import { S, act, member, nameOf, ownerLabel, myAgent, isWsAdmin } from './state.js';
import { buildAttachments } from './attach.js';
import { enableTouchActions } from './touch-actions.js';
import { enablePcActions, openPcMenu } from './pc-actions.js';

export const QUICK = ['👍', '❤️', '😂', '🙏', '👀', '✨'];
const LONG_CHARS = 700;
const LONG_LINES = 14;
const GROUP_GAP_MS = 10 * 60 * 1000;

/* ---------- 呼びかけ（calls）の小さな印 ---------- */

function callMark(c) {
  const a = member(c.agent_id);
  const name = a ? a.name : 'AI';
  const line = (...kids) => h('p', { class: 'msg-call' }, ...kids);
  const spark = () => h('span', { class: 'spark', 'aria-hidden': 'true', text: '✦ ' });

  if (c.state === 'done' || c.state === 'working') return null; // working は下の「考え中」に任せる
  if (c.state === 'failed') return line(tr('{0}は、答えられなかった', name));
  if (c.state === 'dismissed') return line(tr('{0}への呼びかけは、下げられた', name));
  if (c.state !== 'waiting') return null;

  if (c.mode === 'run') {
    const mine = myAgent(c.agent_id);
    if (mine && !mine.bridge_online) {
      const hasMcp = mine.tokens.some((t) => t.kind === 'mcp');
      return line(spark(), hasMcp
        ? tr('{0}を呼んだ（橋がつながってないよ。{1}がのぞきに来たら答える）', name, name)
        : tr('{0}を呼んだ。でも、橋がつながってないよ', name));
    }
    return line(spark(), tr('{0}を呼んだ', name));
  }
  // inbox
  if (c.approved) return line(tr('📮 主が OK した。{0}は、読むだけで答えるよ', name));
  const owner = a ? nameOf(a.owner_id) : tr('主');
  const p = line(tr('📮 {0}の受付箱に入ったよ（主の{1}さんか、{2}が見に来たときに答えるよ）', name, owner, name));
  if (a && S.me && a.owner_id === S.me.id) {
    p.append(h('button', { type: 'button', class: 'btn-link', data: { act: 'inbox' }, text: tr('受付箱を見る') }));
  }
  return p;
}

/* ---------- 1つの発言 ---------- */

function buildTools(m, ctx) {
  // PC: マウスをのせると「⋯」だけ出る。押すと、右クリックと同じ一覧
  if (!isTouch()) {
    return h('div', { class: 'msg-tools is-mini', role: 'group', 'aria-label': tr('この発言にすること') },
      h('button', { type: 'button', class: 'tool tool-menu', data: { act: 'menu' }, 'aria-label': tr('この発言の操作（右クリックでも開けるよ）'), 'aria-haspopup': 'menu', text: '⋯' }));
  }
  const mine = S.me && m.author_id === S.me.id;
  // 消せるのは、書いた本人か、このワークスペースの管理者（サーバーと同じ決まり）
  const admin = isWsAdmin();
  const tools = h('div', { class: 'msg-tools', role: 'group', 'aria-label': tr('この発言にすること') });
  for (const e of QUICK) {
    tools.append(h('button', { type: 'button', class: 'tool tool-emoji', data: { act: 'rx', emoji: e }, 'aria-label': tr('{0} を付ける・外す', e), text: e }));
  }
  tools.append(h('button', { type: 'button', class: 'tool', data: { act: 'rx-more' }, 'aria-label': tr('ほかの絵文字でリアクション'), text: '＋' }));
  tools.append(h('span', { class: 'tool-sep', 'aria-hidden': 'true' }));
  tools.append(h('button', { type: 'button', class: 'tool', data: { act: 'reply' }, text: tr('返事') }));
  if (!ctx.inThread) tools.append(h('button', { type: 'button', class: 'tool', data: { act: 'thread' }, text: tr('スレッドで返す') }));
  if (mine && String(m.body ?? '').trim()) tools.append(h('button', { type: 'button', class: 'tool', data: { act: 'edit' }, text: tr('書きなおす') }));
  if (mine || admin) tools.append(h('button', { type: 'button', class: 'tool tool-danger', data: { act: 'delete' }, text: tr('消す') }));
  return tools;
}

function buildThreadLink(m) {
  const when = m.last_reply_at ? ago(m.last_reply_at).label : '';
  return h('button', { type: 'button', class: 'msg-thread', data: { act: 'thread' }, 'aria-label': tr('スレッドの返事 {0}件を開く', m.reply_count) },
    h('span', { 'aria-hidden': 'true', text: '↳' }),
    m.thread_title ? h('b', { class: 'msg-thread-title', text: m.thread_title }) : null,
    tr('返事 {0}件', m.reply_count),
    when ? h('span', { class: 'msg-thread-when', text: when }) : null);
}

function buildMessage(m, ctx, expanded) {
  const author = member(m.author_id);
  const mine = S.me && m.author_id === S.me.id;
  const li = h('li', { class: 'msg', data: { id: m.id } });
  if (mine) li.classList.add('mine');
  if (author && author.kind === 'ai') li.classList.add('is-ai');
  if (ctx.inThread && m.thread_root == null) li.classList.add('is-root');

  const d = parseDate(m.created_at);
  const head = h('div', { class: 'msg-head' },
    h('span', { class: 'msg-name', text: author ? author.name : tr('だれか') }),
    author && author.kind === 'ai' ? h('span', { class: 'ai-tag', text: ownerLabel(author) }) : null,
    d ? h('time', { class: 'msg-time', datetime: m.created_at, text: fmtClock(d) }) : null);
  const main = h('div', { class: 'msg-main' }, head);

  if (m.deleted) {
    // 消した発言は、スレッドの返事が残っているときだけ跡を出す
    li.classList.add('is-gone');
    main.append(h('p', { class: 'msg-gone', text: tr('（消された発言）') }));
    if (!ctx.inThread && m.reply_count > 0) main.append(buildThreadLink(m));
    li.append(h('div', { class: 'msg-avatar' }, mine ? null : avatar(author, 32)), main);
    return li;
  }

  if (m.reply_to) {
    const who = m.reply_author_id ? nameOf(m.reply_author_id) : '';
    const excerpt = String(m.reply_excerpt ?? '').replace(/\s+/g, ' ').trim();
    main.append(h('button', { type: 'button', class: 'msg-quote', data: { act: 'quote' }, 'aria-label': tr('{0}の発言への返事。元の発言へ移動', who) },
      h('span', { class: 'msg-quote-mark', 'aria-hidden': 'true', text: '↳' }),
      h('span', { class: 'msg-quote-who', text: who }),
      h('span', { class: 'msg-quote-text', text: excerpt ? `「${excerpt}」` : tr('への返事') })));
  }

  const body = String(m.body ?? '');
  const atts = buildAttachments(m.attachments);
  if (body.trim() || !atts) {
    const text = h('div', { class: 'msg-text' });
    // @全員 は、人が書いたときだけ（サーバーと同じ）。自分も呼ばれていたら、自分あての色に
    const au = member(m.author_id);
    const everyone = au && au.kind === 'human' && /@(?:全員|everyone(?![A-Za-z0-9_-]))/i.test(body) && S.me ? m.mentions.includes(S.me.id) : null;
    renderBody(text, body, mentionKeys(m.mentions.map(member), S.me ? S.me.id : null, everyone));
    main.append(text);
  }
  if (atts) main.append(atts);

  const long = body.length > LONG_CHARS || body.split('\n').length > LONG_LINES;
  if (long) {
    const open = expanded.has(m.id);
    if (!open) li.classList.add('is-long');
    main.append(h('button', { type: 'button', class: 'msg-more', data: { act: 'more' }, 'aria-expanded': String(open), text: open ? tr('たたむ') : tr('つづきを読む') }));
  }

  if (m.edited_at) main.append(h('p', { class: 'msg-edited', text: tr('（書きなおした）') }));

  if (m.reactions.length) {
    const rx = h('div', { class: 'msg-rx' });
    for (const r of m.reactions) {
      const on = !!S.me && r.member_ids.includes(S.me.id);
      const names = r.member_ids.map(nameOf).join(listSep);
      rx.append(h('button', {
        type: 'button', class: 'rx', data: { act: 'rx', emoji: r.emoji }, 'aria-pressed': String(on), title: names,
        'aria-label': tr('{0} {1}人（{2}）。{3}', r.emoji, r.member_ids.length, names, on ? tr('押すと外れる') : tr('押すと付く')),
      }, h('span', { 'aria-hidden': 'true', text: r.emoji }), h('span', { class: 'rx-count', 'aria-hidden': 'true', text: r.member_ids.length })));
    }
    main.append(rx);
  }

  if (!ctx.inThread && m.reply_count > 0) main.append(buildThreadLink(m));

  const marks = m.calls.map(callMark).filter(Boolean);
  if (marks.length) main.append(h('div', { class: 'msg-calls' }, marks));

  li.append(h('div', { class: 'msg-avatar' }, mine ? null : avatar(author, 32)), main, buildTools(m, ctx));
  return li;
}

/* ---------- 一覧 ---------- */

export class MessageList {
  /**
   * @param {HTMLUListElement} ul
   * @param {{ inThread?: boolean }} opts
   */
  constructor(ul, opts = {}) {
    this.ul = ul;
    this.ctx = { inThread: !!opts.inThread };
    this.items = [];          // id の昇順
    this.byId = new Map();
    this.nodes = new Map();
    this.expanded = new Set();
    this.editing = null;
    this.onReply = null;      // 「返事」を押したとき
    ul.addEventListener('click', (e) => this.onClick(e));
    // スマホ: 長押しで、絵文字と操作の一覧。右にスワイプで、返信かスレッドで返すか
    if (isTouch()) enableTouchActions(this);
    else enablePcActions(this);
  }

  /** この発言で、いまできること（スマホの長押しの一覧で使う） */
  actionsFor(m) {
    const mine = S.me && m.author_id === S.me.id;
    const admin = isWsAdmin();
    const list = [{ act: 'reply', label: tr('返信') }];
    if (!this.ctx.inThread) list.push({ act: 'thread', label: tr('スレッドで返す') });
    if (String(m.body ?? '').trim()) list.push({ act: 'copy', label: tr('コピー') });
    if (mine && String(m.body ?? '').trim()) list.push({ act: 'edit', label: tr('書きなおす') });
    if (mine || admin) list.push({ act: 'delete', label: tr('消す'), danger: true });
    return list;
  }

  /** 操作を1つする（ボタン・長押しの一覧・スワイプの、どこからでも） */
  run(name, m, data = {}) {
    switch (name) {
      case 'rx':
        act.react(m, data.emoji);
        break;
      case 'rx-more':
        act.reactAsk(m, data.at || null);
        break;
      case 'reply':
        this.closeTools();
        if (this.onReply) this.onReply(m);
        break;
      case 'thread':
        this.closeTools();
        act.openThread(m.thread_root ?? m.id);
        break;
      case 'copy':
        act.copy(String(m.body ?? ''));
        break;
      case 'edit':
        this.closeTools();
        this.startEdit(m.id);
        break;
      case 'delete':
        act.deleteMessage(m);
        break;
      default:
        break;
    }
  }

  get size() { return this.items.length; }
  get lastId() { return this.items.length ? this.items[this.items.length - 1].id : 0; }
  get firstId() { return this.items.length ? this.items[0].id : 0; }
  get(id) { return this.byId.get(id) || null; }
  has(id) { return this.byId.has(id); }

  // 消した発言を出すのは: 表では、スレッドの返事が残っているとき。スレッドでは、根だけ
  visible(m) {
    if (!m.deleted) return true;
    return this.ctx.inThread ? m.thread_root == null : m.reply_count > 0;
  }

  set(list) {
    this.items = list.filter((m) => this.visible(m)).sort((a, b) => a.id - b.id);
    this.byId = new Map(this.items.map((m) => [m.id, m]));
    this.nodes = new Map();
    this.editing = null;
    const frag = document.createDocumentFragment();
    for (const m of this.items) {
      const li = buildMessage(m, this.ctx, this.expanded);
      this.nodes.set(m.id, li);
      frag.append(li);
    }
    this.ul.replaceChildren(frag);
    this.relayout();
  }

  /** 足すか、入れかえる。'added' | 'updated' | 'removed' | 'none' を返す */
  upsert(m, animate = false) {
    if (!m || typeof m.id !== 'number') return 'none';
    if (!this.visible(m)) return this.remove(m.id) ? 'removed' : 'none';
    if (this.byId.has(m.id)) {
      this.byId.set(m.id, m);
      this.items[this.items.findIndex((x) => x.id === m.id)] = m;
      if (this.editing !== m.id) this.redraw(m.id);
      this.relayout();
      return 'updated';
    }
    let i = this.items.findIndex((x) => x.id > m.id);
    if (i < 0) i = this.items.length;
    const li = buildMessage(m, this.ctx, this.expanded);
    if (animate) li.classList.add('is-new');
    const before = i < this.items.length ? this.nodes.get(this.items[i].id) : null;
    this.items.splice(i, 0, m);
    this.byId.set(m.id, m);
    this.nodes.set(m.id, li);
    this.ul.insertBefore(li, before);
    this.relayout();
    return 'added';
  }

  /** まとめて足す（古い発言を読みこんだとき）。並べなおしは最後に1回だけ */
  addMany(list) {
    let added = 0;
    for (const m of list) {
      if (!m || typeof m.id !== 'number' || this.byId.has(m.id) || !this.visible(m)) continue;
      this.items.push(m);
      this.byId.set(m.id, m);
      added++;
    }
    if (!added) return 0;
    this.items.sort((a, b) => a.id - b.id);
    let ref = null;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const m = this.items[i];
      let li = this.nodes.get(m.id);
      if (!li) {
        li = buildMessage(m, this.ctx, this.expanded);
        this.nodes.set(m.id, li);
      }
      if (li.parentNode !== this.ul || li.nextSibling !== ref) this.ul.insertBefore(li, ref);
      ref = li;
    }
    this.relayout();
    return added;
  }

  remove(id) {
    if (!this.byId.has(id)) return false;
    this.items = this.items.filter((x) => x.id !== id);
    this.byId.delete(id);
    const li = this.nodes.get(id);
    if (li) li.remove();
    this.nodes.delete(id);
    if (this.editing === id) this.editing = null;
    this.relayout();
    return true;
  }

  redraw(id) {
    const m = this.byId.get(id);
    const old = this.nodes.get(id);
    if (!m || !old) return;
    const li = buildMessage(m, this.ctx, this.expanded);
    if (old.classList.contains('is-open')) li.classList.add('is-open');
    // 道具のボタンにフォーカスがあったら、作りなおしたあとも同じ所に戻す
    const active = document.activeElement;
    const focusAct = active && old.contains(active) && active.dataset ? active.dataset.act : null;
    const focusEmoji = focusAct ? active.dataset.emoji : null;
    const inTools = focusAct ? !!active.closest('.msg-tools') : false;
    old.replaceWith(li);
    this.nodes.set(id, li);
    if (focusAct) {
      const scope = inTools ? li.querySelector('.msg-tools') : li;
      const sel = focusEmoji ? `[data-act="${focusAct}"][data-emoji="${CSS.escape(focusEmoji)}"]` : `[data-act="${focusAct}"]`;
      const next = (scope && scope.querySelector(sel)) || li.querySelector(sel);
      if (next) next.focus({ preventScroll: true });
    }
  }

  /** 名前やアイコン・橋の状態が変わったとき。filter があれば、当てはまる発言だけ */
  rerender(filter) {
    for (const m of this.items) {
      if (this.editing === m.id) continue;
      if (!filter || filter(m)) this.redraw(m.id);
    }
    this.relayout();
  }

  // 話し手が変わるところで間を空け、同じ人の続きは名前と時刻を隠す。日付が変わったら区切り
  relayout() {
    let prev = null;
    let prevDay = null;
    let prevAt = 0;
    for (const m of this.items) {
      const li = this.nodes.get(m.id);
      if (!li) continue;
      const d = parseDate(m.created_at);
      const day = d ? dayKey(d) : '';
      const at = d ? d.getTime() : 0;
      const newDay = day !== prevDay;
      const start = !prev || newDay || prev.author_id !== m.author_id || !!m.reply_to || prev.deleted || m.deleted
        || at - prevAt > GROUP_GAP_MS || (this.ctx.inThread && prev.thread_root == null);
      li.classList.toggle('is-start', start);
      li.classList.toggle('is-cont', !start);
      if (newDay && d && !(this.ctx.inThread && !prev)) li.dataset.day = fmtDay(d);
      else delete li.dataset.day;
      prev = m;
      prevDay = day;
      prevAt = at;
    }
  }

  /** その発言まで動かして、ちょっと灯す。なければ false */
  flash(id) {
    const li = this.nodes.get(id);
    if (!li) return false;
    li.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    li.classList.remove('is-flash');
    void li.offsetWidth;
    li.classList.add('is-flash');
    return true;
  }

  closeTools() {
    for (const li of this.ul.querySelectorAll('.msg.is-open')) li.classList.remove('is-open');
  }

  onClick(e) {
    const li = e.target.closest('.msg');
    if (!li || !this.ul.contains(li)) return;
    const id = Number(li.dataset.id);
    const m = this.byId.get(id);
    if (!m) return;
    const btn = e.target.closest('[data-act]');
    if (!btn) {
      return;
    }
    switch (btn.dataset.act) {
      case 'rx':
      case 'rx-more':
      case 'reply':
      case 'thread':
      case 'edit':
      case 'delete':
        this.run(btn.dataset.act, m, { emoji: btn.dataset.emoji });
        break;
      case 'menu': {
        const r = btn.getBoundingClientRect();
        // キーボード（Enter・スペース）で押したときは、はじめの操作に移る
        openPcMenu(this, m, r.left, r.bottom + 4, { keyboard: e.detail === 0 });
        break;
      }
      case 'quote':
        // 元の発言は、同じ場所（表かスレッド）にある。なければ取りにいく
        if (!this.flash(m.reply_to)) act.goToMessage(m.channel_id, m.reply_to);
        break;
      case 'more':
        if (this.expanded.has(id)) this.expanded.delete(id);
        else this.expanded.add(id);
        this.redraw(id);
        this.relayout();
        break;
      case 'inbox':
        act.openPanel({ type: 'inbox' });
        break;
      default:
        break;
    }
  }

  startEdit(id) {
    if (this.editing != null) this.stopEdit();
    const m = this.byId.get(id);
    const li = this.nodes.get(id);
    if (!m || !li) return;
    const textEl = li.querySelector('.msg-text');
    if (!textEl) return;
    this.editing = id;
    li.classList.add('is-editing');
    li.classList.remove('is-long');
    const more = li.querySelector('.msg-more');
    if (more) more.remove();

    const ta = h('textarea', { class: 'input', rows: 3, 'aria-label': tr('発言を書きなおす'), maxlength: 8000 });
    ta.value = m.body;
    const err = h('p', { class: 'err', role: 'alert', hidden: true });
    const save = h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('書きなおす') });
    const form = h('form', { class: 'msg-edit', data: { editing: '1' } }, ta, err,
      h('div', { class: 'msg-edit-actions' },
        h('button', { type: 'button', class: 'btn btn-small', text: tr('やめる'), onclick: () => this.stopEdit() }),
        save));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = ta.value.trim();
      if (!body) return;
      if (body === m.body) return this.stopEdit();
      save.disabled = true;
      try {
        const updated = await act.saveEdit(m, body);
        this.editing = null;
        this.upsert(updated);
      } catch (ex) {
        err.textContent = tr('書きなおせなかった（{0}）', ex.message);
        err.hidden = false;
        save.disabled = false;
      }
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.stopEdit();
      } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isTouch()) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    textEl.replaceWith(form);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  stopEdit() {
    const id = this.editing;
    if (id == null) return;
    this.editing = null;
    this.redraw(id);
    this.relayout();
  }
}
