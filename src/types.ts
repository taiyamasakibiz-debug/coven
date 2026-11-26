import type { Hub } from './hub';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  HUB: DurableObjectNamespace<Hub>;
  FILES: R2Bucket;
  // プッシュ通知（VAPID）。公開鍵と subject は vars、秘密の鍵は secret（wrangler secret put VAPID_PRIVATE_JWK）
  VAPID_PUBLIC_KEY?: string;
  // 'dev' なら開発用の coven（PWA にしない など）
  APP_STAGE?: string;
  VAPID_SUBJECT?: string;
  VAPID_PRIVATE_JWK?: string;
  // 試し用: プッシュを送ってもいい host（手元のテストだけ）
  PUSH_TEST_HOSTS?: string;
  // 試し用: 送らなかった添付を何ミリ秒で消すか（ふだんは無し＝1日）
  CLEANUP_PENDING_MS?: string;
  // ワークスペースの外の道具（MCP）の口をオンにする（'1' のときだけ。既定はオフ）
  TOOLS_ENABLED?: string;
  // 外の道具の API キーを暗号にする鍵（32バイトの base64・secret）
  TOOLS_SECRET_KEY?: string;
  // 試し用: 入口として http で使っていい host（手元のテストだけ）
  MCP_TEST_HOSTS?: string;
}

export interface Member {
  id: string;
  handle: string;
  name: string;
  kind: 'human' | 'ai';
  owner_id: string | null;
  role: 'admin' | 'member';
}

// リクエストの主。入口ごとに決まる（画面 = セッション、橋 = bridge トークン、MCP = mcp トークン）
export interface Actor extends Member {
  via: 'session' | 'bridge' | 'mcp';
  session_id?: number;
  token_id?: number;
  // この端末で、最後に顔・指紋（パスキー）で確かめた時刻
  verified_at?: string | null;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
