// あとから追える記録。足すだけ。失敗しても本体の操作は止めない
import type { Env } from './types';
import { now } from './util';

export async function audit(
  env: Env,
  actorId: string | null,
  action: string,
  target?: string | null,
  detail?: string | null,
): Promise<void> {
  try {
    await env.DB.prepare('INSERT INTO audit (at, actor_id, action, target, detail) VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(now(), actorId, action, target ?? null, detail ? detail.slice(0, 500) : null)
      .run();
  } catch (e) {
    console.warn('audit failed', action, e);
  }
}
