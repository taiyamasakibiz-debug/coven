#!/usr/bin/env node
// プッシュ通知の鍵ペア（VAPID）を作って、画面に1回だけ出す。Deploy ボタンの画面に貼るとき用。
// Makes a push-notification key pair (VAPID) and prints it once, for pasting into the Deploy to Cloudflare form.
//   npm run vapid
// 秘密鍵はファイルに書かない。貼ったら画面を消す（ターミナルの履歴にも残さない）。
// The private key is never written to a file. Clear your terminal after pasting it.
import { makeVapid } from '../packages/create-coven/lib/wizard.mjs';

const k = makeVapid();
console.log(`VAPID_PUBLIC_KEY (not a secret / 秘密ではない):
${k.publicKey}

VAPID_PRIVATE_JWK (secret / 秘密。貼ったら画面を消す — clear the screen after pasting):
${k.privateJwk}`);
