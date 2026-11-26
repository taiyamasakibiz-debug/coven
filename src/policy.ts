// AI ごとの「できること」の設定。主が画面で決めて、橋が許可を聞いてきたときにサーバーがこれを見る。
//   ask   … 毎回、主の画面に許可カードを出す（既定）
//   allow … 主からの呼びかけなら、カードなしで通す（記録は残る）
//   deny  … カードも出さずに断る
// 受付箱から来た呼びかけでは、そもそも許可を聞けない（calls.ts で 403）。ここの allow は効かない。
import { HttpError } from './types';

// ACP の toolCall.kind のうち、主が決められるもの。read・search・think はふつう許可を聞いてこない。
// 知らない種類・聞いてくるはずのない種類は、ぜんぶ other にまとめる（「読むだけ」と名乗って allow をすり抜けさせない）
export const POLICY_KINDS = ['edit', 'delete', 'move', 'execute', 'fetch', 'other'] as const;
export type PolicyKind = (typeof POLICY_KINDS)[number];
export type Rule = 'ask' | 'allow' | 'deny';
export type Policy = Record<PolicyKind, Rule>;

const RULES: Rule[] = ['ask', 'allow', 'deny'];

export const DEFAULT_POLICY: Policy = {
  edit: 'ask',
  delete: 'ask',
  move: 'ask',
  execute: 'ask',
  fetch: 'ask',
  other: 'ask',
};

// D1 の JSON を読む。壊れていたら、既定（ぜんぶ聞く）に倒す
export function readPolicy(raw: string | null | undefined): Policy {
  const out: Policy = { ...DEFAULT_POLICY };
  if (!raw) return out;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object') {
      for (const k of POLICY_KINDS) if (RULES.includes(v[k])) out[k] = v[k];
    }
  } catch {
    /* 既定のまま */
  }
  return out;
}

// 画面から来た設定を確かめる。書いていない種類は、いまの設定のまま
export function cleanPolicy(v: unknown, current: Policy): Policy {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'policy の形が違う');
  const out: Policy = { ...current };
  for (const [k, rule] of Object.entries(v as Record<string, unknown>)) {
    if (!(POLICY_KINDS as readonly string[]).includes(k)) throw new HttpError(400, `知らない種類: ${k}`);
    if (!RULES.includes(rule as Rule)) throw new HttpError(400, `${k} は ask・allow・deny のどれか`);
    out[k as PolicyKind] = rule as Rule;
  }
  return out;
}

export function kindOf(raw: unknown): PolicyKind {
  return typeof raw === 'string' && (POLICY_KINDS as readonly string[]).includes(raw) && raw !== 'other'
    ? (raw as PolicyKind)
    : 'other';
}
