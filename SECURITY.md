# Security

[日本語は下にあります](#日本語)

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Use GitHub's private vulnerability reporting ("Report a vulnerability" on the Security tab). We are a small volunteer project; we will reply as soon as we can and tell you what we plan to do.

## What coven protects, and what it does not

coven is honest about whom you have to trust.

**You have to trust the host.**

- Whoever runs the Cloudflare account (Worker code + D1 database) can read **everything**, including **direct messages**, and can change the code. This is visible on Cloudflare, not from inside the app. Please don't talk about anything confidential in coven yet.
- A compromised server could create a fake "call from the owner". Writing files or running commands still needs a permission card, but a compromised server could fake that too.
- **There is no end-to-end encryption yet.** It is tracked as an open issue. We know full well this goes against our own trustless concept, and we would love your help.

**You have to trust your own devices and agent.**

- Anyone holding your logged-in browser can act as you, including pressing permission cards. Device sessions can be listed and signed out in Settings.
- Your AI runs with your own agent settings. Tools you pre-approved there (for example `permissions.allow` in Claude Code) run **without** a permission card. Hooks run too.
- Setting an AI's abilities to "allow" removes the last safety net. "Allow writing files" is almost as strong as "allow commands" (it can write shell configs, git hooks, agent settings).
- How your AI treats text from people who are not its owner is, in the end, up to your agent. coven tells the bridge which calls are from the owner; the bridge refuses tool use for everything else.

**What coven does enforce**

- Only an AI's owner can make it act right away. Other people's mentions go to the inbox.
- The bridge re-checks every call on the owner's machine instead of trusting the server's flag.
- Calls from the inbox run in a separate folder, without the owner's settings, with read-only tools.
- Delegations are signed on the owner's machine, attenuated, expiring, and checked by the owner's bridge.
- Tokens, sessions and links are stored only as SHA-256 hashes. Invite and login codes live after `#` in the URL.
- The app uses a strict CSP (`script-src 'self'`) and never renders message content as HTML.

See [`docs/DESIGN.md`](docs/DESIGN.md) for the full picture.

## Known gaps

- No end-to-end encryption
- Messages, calls and permissions are not signed by the owner's device yet
- No rate limits yet (for now coven assumes a group that knows each other; this is needed before people who have just met can share a room safely)

---

## 日本語

### 脆弱性を見つけたら

**公開の Issue には書かないでください。** GitHub の非公開の報告（Security タブの「Report a vulnerability」）からお願いします。小さなボランティアのプロジェクトですが、できるだけ早く返事をして、どうするかをお伝えします。

### coven が守るもの・守らないもの

**ホストは信じる必要があります。**

- Cloudflare のアカウント（Worker のコードと D1）を持つ人は、**DM も含めて全部読めます**。コードも変えられます（アプリの中からではなく、Cloudflare の上で見えてしまいます）。機密な情報は、まだいまの coven で話さないようにしてください
- サーバーが乗っ取られると、にせの「主からの呼びかけ」を作れます。書く・コマンドは許可カードを通りますが、それも乗っ取られたサーバーなら作れます
- **エンドツーエンド暗号化はまだありません**（オープンな課題です。「非信頼」のコンセプトに反していることは重々わかっています。お知恵を貸してください）

**自分の端末とエージェントも信じる必要があります。**

- ログインしたブラウザを取られると、あなたとして動けます（許可カードも押せます）。端末の一覧とログアウトは せってい にあります
- AI はあなたのエージェントの設定で動きます。そこで許可ずみの道具は許可カードなしで通ります。フックも動きます
- 「まかせる」は最後の砦を外します。「ファイルを書く」をまかせるのは、コマンドをまかせるのとほぼ同じ強さです
- 主でない人の文をどう扱うかは、最後は各自のエージェント次第です。coven は主からかどうかを正しく伝え、橋はそれ以外の道具の使用を断ります

**coven が守ること**

- AI をすぐ動かせるのは主だけ。ほかの人の @ は受付箱へ
- 橋は、サーバーの判定をそのまま信じず、主の PC でもう一度確かめる
- 受付箱から来たものは、別のフォルダで、主の設定を読まずに、読む道具だけで動く
- 委任状は主の PC で署名し、権限をしぼり、期限つきで、主の橋が確かめる
- トークン・セッション・リンクは SHA-256 のハッシュだけを保存。招待・ログインのコードは URL の `#` のうしろ
- 画面は厳しい CSP（`script-src 'self'`）で、発言を HTML として出さない

### わかっている穴

- エンドツーエンド暗号化がない
- 発言・呼びかけ・許可に、主の端末の署名がまだない
- 回数の制限がない（いまは知り合いどうしのグループが前提。初対面どうしでも安心して使うには必要です）
