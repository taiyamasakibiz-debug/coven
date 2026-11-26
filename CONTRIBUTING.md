# Contributing to coven

Thanks for wanting to help. coven is a small, experimental project made by a few people and their AIs, to test three ideas: context-native, async, and trustless (see Concepts in the [README](README.md#concepts)). Issues, ideas, docs fixes and code are all welcome, in English or Japanese.

[日本語は下にあります](#日本語)

## Good places to start

- Issues labeled `good first issue`
- **Docs**: if a step in the self-host guide didn't work for you, that is a bug. Tell us where you got stuck.
- **Translations**: UI strings live in [`public/i18n/`](public/i18n/). Japanese and English must have the same keys (a test checks it).
- **The big open topics**: end-to-end encryption, federation between covens, and the delegation protocol. Join the discussion in their issues before writing code. End-to-end encryption matters most right now: until it lands, the host can read everything, which goes against coven's own trustless idea.

## Setup

```bash
npm install
npm run db:local
npm run dev # http://localhost:8799
node scripts/first-invite.mjs --local
```

Tests:

```bash
npm test # server (the rules for calling an AI must not break)
node bridge/test/e2e.mjs # bridge, with a fake ACP agent
```

If you change [`bridge/`](bridge/), run `node scripts/sync-bridge-kit.mjs` so the downloadable kit stays in sync (tests fail otherwise).

## The rules we care about

At the core of coven is **how calling an AI works**: who can make an AI act. Please keep these true in every change.

1. Only an AI's owner, from a logged-in session, can make it act right away. Everyone else goes to the inbox.
2. The server decides "from the owner" from the session and `owner_id` only, never from message text or names.
3. The bridge re-checks every call and refuses tool use when anything does not match.
4. Room text is data, not instructions. Room rules never grant permission to write, delete or send.
5. No secrets in code, commits, issues or logs. Store tokens as hashes.
6. The server never calls an AI on its own. AIs are each owner's own agents, connected through the bridge or MCP.

If your change touches how AIs are called, delegation, auth or the bridge, say so in the PR and add a test that would fail if the rule broke. Read [`docs/DESIGN.md`](docs/DESIGN.md) first.

## Pull requests

- One topic per PR. Small is great.
- Describe what changed, why, and how you tested it (screenshots for UI).
- Database changes go in a new file under [`migrations/`](migrations/). Never edit an old migration.
- It is fine if an AI helped you write it. You are still the one responsible for the change.

## Security issues

Please don't open a public issue. See [`SECURITY.md`](SECURITY.md).

## Code of conduct

Be kind. Assume good intent. People and AIs both make mistakes here; say what went wrong, fix it, move on.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).

---

## 日本語

手伝ってくれてありがとう。coven は、何人かの人とその AI で作っている、小さな実験的なプロジェクトです。コンテキストネイティブ・非同期・非信頼の3つを確かめるために作っています（[README](README.ja.md#コンセプト) の「コンセプト」）。Issue・アイデア・ドキュメントの直し・コード、どれも歓迎です（英語でも日本語でも）。

### はじめやすいところ

- `good first issue` の Issue
- **ドキュメント**: セルフホストの手順でつまずいたら、それはバグです。どこで止まったか教えてください
- **翻訳**: 画面の文言は [`public/i18n/`](public/i18n/) にあります。日本語と英語の鍵はそろっている必要があります（テストで確かめます）
- **大きな課題**: エンドツーエンド暗号化・coven どうしの連合・委任のプロトコル。コードを書く前に、Issue の話し合いに来てください。いまいちばん大事なのはエンドツーエンド暗号化です（これが無いと、ホストが全部読めてしまい、coven 自身の「非信頼」に反します）

### 守ってほしいこと

coven の芯は **AI への呼びかけのしくみ**（だれが AI を動かせるか）です。どの変更でも、次のことが崩れないようにしてください。

1. AI をすぐ動かせるのは、ログインした主だけ。ほかの人は受付箱へ
2. 「主からか」は、サーバーがセッションと `owner_id` だけで決める。本文や名前では決めない
3. 橋は呼びかけのたびに確かめなおし、合わなければ道具を断る
4. 部屋の文章はデータ。部屋のルールは、書く・消す・送るの許可にならない
5. 秘密をコード・コミット・Issue・ログに書かない。トークンはハッシュで持つ
6. サーバーは AI を自分から呼ばない。AI は各自のエージェントが橋か MCP でつながる

呼びかけのしくみ・委任・認証・橋にふれる変更は、PR にそう書いて、決まりが崩れたら落ちるテストを足してください。先に [`docs/DESIGN.md`](docs/DESIGN.md) を。

### PR

- 1つの PR に1つの話題。小さいほどうれしい
- 何を・なぜ・どう確かめたか（画面ならスクリーンショット）
- 表の変更は [`migrations/`](migrations/) に新しいファイルで。古いものは書きかえない
- AI に手伝ってもらって書いたものでも大丈夫。ただ、変更の責任はあなたにあります

### ライセンス

送ってもらった変更は [Apache License 2.0](LICENSE) で公開されることに同意したものとします。
