// 「知らせ係」。Durable Object ひとつ（名前 'coven'）で、WebSocket をつなぎっぱなしにする。
// - 画面: tag 'u:<人の id>'。その人が見ていい知らせだけ届く（宛先は Worker が決める）
// - 橋:   tag 'b:<AI の id>'。自分あての呼びかけ・許可の答えが届く
// 中身（発言・呼びかけ・許可）は D1 が本体。ここは知らせるだけで、何も覚えない。
// Hibernation の API なので、つながっているだけのあいだはお金がかからない。
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './types';

export type HubEvent =
  | { type: 'message'; channel_id: string; id: number; thread_root: number | null }
  | { type: 'message_update'; channel_id: string; id: number; thread_root: number | null }
  | { type: 'reaction'; channel_id: string; id: number }
  | { type: 'status'; channel_id: string; agent_id: string; call_id: number; text: string | null }
  | { type: 'calls'; channel_id: string; message_id: number }
  | { type: 'inbox' }
  | { type: 'permission'; id: number; state: string }
  | { type: 'channels' }
  | { type: 'members' }
  | { type: 'call'; id: number }
  | { type: 'cancel'; id: number }
  | { type: 'bye' };

const TAG_RE = /^(u|b):[a-z0-9_]+$/;

export class Hub extends DurableObject<Env> {
  // Worker が認証を済ませてから、tag をつけてここへ回してくる（DO は外から直接は呼べない）
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('websocket only', { status: 426 });
    }
    const tag = new URL(request.url).searchParams.get('tag') ?? '';
    if (!TAG_RE.test(tag)) return new Response('bad tag', { status: 400 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [tag]);
    // 橋がつながった → みんなの画面の灯りを取りなおしてもらう
    if (tag.startsWith('b:')) this.toScreens({ type: 'members' });
    // 'ping' には DO を起こさずに 'pong' を返す
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    server.send(JSON.stringify({ type: 'hello' }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async send(tags: string[], event: HubEvent): Promise<number> {
    const data = JSON.stringify(event);
    let n = 0;
    for (const tag of new Set(tags)) {
      for (const ws of this.ctx.getWebSockets(tag)) {
        try {
          ws.send(data);
          n++;
        } catch {
          /* 切れかけのものは放っておく（close で片づく） */
        }
      }
    }
    return n;
  }

  // 画面ぜんぶに知らせる（名簿・在席のように、だれが見てもいいものだけ）
  toScreens(event: HubEvent): void {
    const data = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      if (!this.ctx.getTags(ws).some((t) => t.startsWith('u:'))) continue;
      try {
        ws.send(data);
      } catch {
        /* 切れかけ */
      }
    }
  }

  async broadcast(event: HubEvent): Promise<void> {
    this.toScreens(event);
  }

  // いま、つながっている数（橋がいるかどうかを画面に出す用）
  async online(tags: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const tag of tags) out[tag] = this.ctx.getWebSockets(tag).length;
    return out;
  }

  // セッションやトークンを無効にしたとき、つながっているものを切る
  async kick(tags: string[]): Promise<void> {
    for (const tag of tags) {
      for (const ws of this.ctx.getWebSockets(tag)) {
        try {
          ws.close(4001, 'signed out');
        } catch {
          /* もう閉じている */
        }
      }
    }
  }

  async webSocketMessage(): Promise<void> {
    // こちらから知らせるだけ。届いたものは読まない
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const wasBridge = this.ctx.getTags(ws).some((t) => t.startsWith('b:'));
    try {
      ws.close(code, reason);
    } catch {
      /* もう閉じている */
    }
    // 橋が切れた → みんなの画面の灯りを取りなおしてもらう
    if (wasBridge) this.toScreens({ type: 'members' });
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    if (this.ctx.getTags(ws).some((t) => t.startsWith('b:'))) this.toScreens({ type: 'members' });
  }
}

const hub = (env: Env) => env.HUB.get(env.HUB.idFromName('coven'));
export const userTag = (id: string) => `u:${id}`;
export const bridgeTag = (id: string) => `b:${id}`;

// 知らせが失敗しても、発言そのものは成功のまま（画面はポーリングでも追いつく）
export async function notify(env: Env, tags: string[], event: HubEvent): Promise<void> {
  if (!tags.length) return;
  try {
    await hub(env).send(tags, event);
  } catch (e) {
    console.warn('hub notify failed', e);
  }
}

// 名簿が変わった（人が入った・名前や色やアイコンが変わった・AI ができた／おやすみした）
export async function notifyMembers(env: Env): Promise<void> {
  try {
    await hub(env).broadcast({ type: 'members' });
  } catch (e) {
    console.warn('hub broadcast failed', e);
  }
}

export async function online(env: Env, tags: string[]): Promise<Record<string, number>> {
  if (!tags.length) return {};
  try {
    return await hub(env).online(tags);
  } catch {
    return {};
  }
}

export async function kick(env: Env, tags: string[]): Promise<void> {
  try {
    await hub(env).kick(tags);
  } catch (e) {
    console.warn('hub kick failed', e);
  }
}

export function connect(env: Env, request: Request, tag: string): Promise<Response> {
  const url = new URL(request.url);
  url.pathname = '/connect';
  url.search = `?tag=${encodeURIComponent(tag)}`;
  return hub(env).fetch(new Request(url, request));
}
