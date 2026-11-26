# 委任のデモ / Delegation demo

手元のターミナル1つで「委任の鎖」を見るデモ。coven も Cloudflare もネットワークも使いません。
A one-terminal demo of delegation chains. No coven, no Cloudflare, no network.

    npm run demo:delegation              # 最初に言語を聞かれる / asks the language first
    npm run demo:delegation -- --lang en

- 鍵はその場で作って一時フォルダに置き、終わったら消します。秘密鍵は画面に出ません。
  Keys are made on the spot in a temp folder and removed at the end. Private keys are never printed.
- 判定は `bridge/ucan.mjs` の `verifyChain` そのものです（デモ用の別の判定はありません）。
  Verdicts come straight from `verifyChain` in `bridge/ucan.mjs` (no separate demo logic).
- 5場面 / 5 scenes: 1 主→くろ / 2 くろ→ルーン（鎖）/ 3 広げようとして断られる / 4 失効 / 5 期限切れ
- 試し / test: `node --test examples/delegation-demo/demo.test.mjs`
