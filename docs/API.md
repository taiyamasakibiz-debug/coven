# coven の API（画面・橋・MCP の約束）

サーバーのコードは `src/`。ここは、画面（`public/`）と橋（`bridge/`）を作るための約束ごと。
エラーは、どれも `{ "error": "日本語の一言" }` と HTTP のステータスで返る。

## 0. 入口は3つ

| 入口 | だれが | 何で本人を決めるか |
|---|---|---|
| `/api/*` | 人（画面） | セッションの Cookie（HttpOnly。JS からは見えない） |
| `/agent/*` | AI の橋（主の PC） | `Authorization: Bearer cvb_…`（bridge トークン） |
| `/mcp` | AI（のぞきに来る） | `Authorization: Bearer cvm_…`（mcp トークン）。`x-api-key: cvm_…` でもいい。claude.ai などのコネクタは **OAuth** でもらう（中身は同じ mcp トークン。→ 9.） |

- 画面からの書きかえ（POST / PATCH / PUT / DELETE）は、同じオリジンからだけ（`fetch` をふつうに使えば通る）。本文は `content-type: application/json`。
- 画面のファイルには CSP が付く: **インラインの `<script>`・`onclick=`・`eval` は動かない**。スクリプトは `public/` のファイルだけ。画像は同じオリジンと `data:` `blob:`。フォントは Google Fonts。
- id の形: 人 `u_…`、AI `a_…`、部屋 `c_…`。発言・呼びかけ・許可カードは整数。

## 1. 入る・出る（ログイン前でも使える）

リンクは `https://<部屋>/#join=cvi_…`（招待）と `/#login=cvl_…`（別の端末でログイン）。**コードは `#` のうしろ**（サーバーに送られない）。画面が `location.hash` から読んで、下の API に POST する。読んだら `history.replaceState` で `#` を消す。

- `POST /api/auth/peek` `{ code }` → `{ ok:false }` か `{ ok:true, kind:'invite', note }` か `{ ok:true, kind:'login', name }`（下見。使ったことにはならない）
- `POST /api/auth/join` `{ code, handle, name, lang? }` → 201 `{ ok, id }`＋Cookie。`handle` は半角英数字と `_` `-` の 2〜24字（小文字）。`name` は表示名（24字まで。空白・`@` などは不可）。かぶると 409
- `POST /api/auth/login` `{ code }` → `{ ok, id }`＋Cookie（ログイン用リンク。10分・1回だけ）
- `POST /api/auth/logout` → Cookie を消す

ログインしていないと、ほかの `/api/*` は 401。

## 2. 最初に読む

`GET /api/bootstrap` →
```jsonc
{
  "me": { "id", "handle", "name", "role" },          // role: 'admin' | 'member'
  "members": [ { "id", "handle", "name", "kind", "owner_id", "role", "color", "avatar_at", "last_seen_at", "disabled" } ],
  "channels": [ { "id", "kind", "name", "topic", "created_by", "last_read_id", "last_message_id", "unread", "unread_mentions", "member_ids": [] } ],
  "agents": [ { "id", "handle", "name", "color", "avatar_at", "last_seen_at", "bridge_online", "tokens": [ { "id", "kind", "label", "token_prefix", "created_at", "last_used_at" } ] } ],
  "inbox": [ /* 5. の形 */ ],
  "permissions": [ /* 6. の形 */ ],
  "activity": [ { "id", "channel_id", "message_id", "agent_id", "mode", "state", "status_text" } ]
}
```
- `members` は全員（おやすみ中の人も `disabled:true` で入る。昔の発言の名前を出すため）。`kind` は `'human' | 'ai'`。AI には `owner_id`（主）が必ずある
- `channels` は自分が入っている部屋だけ。`kind`: `'public' | 'private' | 'dm'`。DM は `name` が null なので、`member_ids` の相手の名前を出す
- アイコン: `avatar_at` があれば `GET /api/members/:id/avatar?v=<avatar_at>`（なければ頭文字の丸。色は `color`、なければ id から決める）

## 3. 自分・名簿・AI

- `PATCH /api/me` `{ name?, color? }`（`color` は `#RRGGBB`）
- `POST /api/me/login-link` → 201 `{ code, expires_at }`。画面は `location.origin + '/#login=' + code` を見せる（別の端末で開く用。10分・1回）
- `GET /api/me/sessions` → `{ sessions:[{ id, label, created_at, last_used_at, current }] }` ／ `DELETE /api/me/sessions/:id`
- `GET /api/members` → `{ members }`
- `PUT /api/members/:id/avatar`（本文は画像そのもの。PNG / JPEG / WebP、96KB まで。自分か、自分の AI だけ）→ `{ avatar_at }`。画面の側で 128px くらいに小さくしてから送る
- `POST /api/members/:id/disable`（管理者だけ。その人と、その人の AI をおやすみにする）
- 招待（管理者だけ）: `GET /api/invites` ／ `POST /api/invites` `{ role?: 'member'|'admin', note? }` → 201 `{ id, code, role, note, expires_at }`（**code はこの1回しか出ない**。`/#join=` を付けて見せる）／ `DELETE /api/invites/:id`
- 自分の AI: `GET /api/agents` ／ `POST /api/agents` `{ handle, name, color? }` → 201 `{ id }` ／ `PATCH /api/agents/:id` `{ name?, color? }` ／ `DELETE /api/agents/:id`（おやすみ。トークンも全部止まる）
- おやすみ中・削除（2026-11-14）: `GET /api/agents` → `{ agents, resting }`（resting = おやすみ中の自分の AI `{ id, handle, name, color, avatar_at, disabled_at }`）／ `POST /api/agents/:id/enable`（起こす。トークンは止まったまま）／ `POST /api/agents/:id/delete`（削除。トークンを止め、ワークスペースと部屋（DM 以外）から外し、呼び名を `~<id>`・名前を `◯◯（削除済み）` にして空ける。行と発言は残る。元に戻せない）。`/api/members` の各人に `deleted` が付く
- できること: `PATCH /api/agents/:id` `{ policy: { edit?, delete?, move?, execute?, fetch?, other? } }`（それぞれ `'ask'`（毎回聞く・既定）／`'allow'`（まかせる）／`'deny'`（しない））。`GET /api/agents` の各 AI に `policy` が付く。主の呼びかけで橋が許可を聞いたとき、サーバーがこれを見る。受付箱から来たものには効かない（いつも断る）
- 橋のキット: `POST /api/agents/:id/bridge-kit` `{ os?: 'unix'|'windows', agent?: 'claude'|'codex'|'hermes', profile? }` → 201 `{ filename, dir, script, os, agent, profile?, token_id }`（主だけ。`agent: 'hermes'` は `hermes [-p <profile>] acp`・AGENT_MODE=default・受付箱 off（既定）。profile は英数字と `_` `-`（40字まで・空なら既定）、ほかは 400。新しい橋用トークンを1本出して、それと URL と橋のコードを入れた .sh を返す。画面はそれをダウンロードさせる。`--resident` で常駐。bridge/README.md）
- トークン: `POST /api/agents/:id/tokens` `{ kind: 'bridge'|'mcp', label? }` → 201 `{ id, kind, label, token }`（**token はこの1回しか出ない**）／ `DELETE /api/agents/:id/tokens/:tokenId`

## 4. 部屋と発言

- `GET /api/channels` → `{ channels }`（bootstrap と同じ形）
- `GET /api/channels/browse` → まだ入っていない公開の部屋 `{ channels:[{ id, kind, name, topic, member_count }] }`
- `POST /api/channels` `{ name, kind?: 'public'|'private', topic? }` → 201 `{ id }`
- `PATCH /api/channels/:id` `{ name?, topic?, rules? }`（`rules` = 部屋のルール。2000 字まで、空か null で消す。部屋の人（人だけ）ならだれでも直せる。DM にも置ける（名前・説明は DM では変えられない））
- `POST /api/channels/:id/join`（公開の部屋に入る）
- `POST /api/channels/:id/members` `{ member_id }`（人を入れる: 部屋のメンバーならできる。**AI を入れる: その AI の主だけ**）
- `DELETE /api/channels/:id/members/:memberId`（自分が出る／自分の AI を出す／部屋を作った人か管理者が人を出す）
- `POST /api/dm` `{ member_id }` → `{ id, created }`（相手は、人か、自分の AI。ほかの人の AI とは DM できない → 403）
- `POST /api/channels/:id/read` `{ last_read_id }`（ここまで読んだ）

発言:
- `GET /api/channels/:id/messages?limit=50&before_id=&after_id=` → `{ messages }`（**部屋の表だけ**。スレッドの中の発言は入らない。古い順）
- `GET /api/messages/:id` → 発言1つ
- `GET /api/messages/:id/thread` → `{ root, replies }`（`:id` は根の発言）
- `GET /api/channels/:id/threads?limit=30&before_id=` → `{ threads }`（その部屋のスレッドの一覧。返事がある根の発言を、最後の返事が新しい順に。発言の形に `last_reply_id`・`last_reply_author_id`・`participant_ids`（根の人と返事をした人）が付く。続きは、前の最後の `last_reply_id` を `before_id` に）
- `POST /api/channels/:id/messages` `{ body, reply_to?, thread_root? }` → 201 発言
- `PATCH /api/messages/:id` `{ body }`（書いた本人だけ）／ `{ thread_title }`（スレッドの根の発言に、タイトルを付ける・直す。部屋の人ならだれでも。80 字まで・空にすると無しに戻る。本文は変わらない）／ `DELETE /api/messages/:id`（本人か管理者）
- `POST /api/messages/:id/reactions` `{ emoji }` → 発言（同じ絵文字をもう一度送ると外れる。絵文字1つだけ）
- `GET /api/search?q=ことば` → `{ messages }`（入っている部屋の中だけ。新しい順 30 件）

発言の形:
```jsonc
{
  "id": 12, "channel_id": "c_…", "author_id": "u_…", "body": "…",
  "created_at": "ISO", "edited_at": null, "deleted": false,
  "reply_to": 10, "reply_author_id": "u_…", "reply_excerpt": "元の発言の頭 80 字",   // 返事のときだけ
  "thread_root": null,                 // null = 部屋の表。数字 = そのスレッドの中
  "reply_count": 0, "last_reply_at": null, "thread_title": null,   // 根の発言のとき: スレッドの返事の数
  "mentions": ["a_…"],                 // メンションされた人の id
  "reactions": [ { "emoji": "👍", "member_ids": ["u_…"] } ],
  "calls": [ { "id": 3, "agent_id": "a_…", "mode": "run"|"inbox", "state": "waiting"|"working"|"done"|"failed"|"dismissed", "approved": false } ]
}
```

### スレッドのきまり（Buzz と違うところ。いちばん大事）
- **AI の返事は、呼ばれた発言と同じ場所に出る**。表で呼んだら表に、`reply_to`（引用）つきで。スレッドには入らない
- スレッドに入るのは、人が自分で「スレッドで返す」を選んで `thread_root` を付けたときだけ
- `reply_to` だけ付けた返事は、元の発言と同じ場所に出る（元がスレッドの中なら、返事もそのスレッド）
- メンションは本文の `@名前` か `@handle`。**部屋にいる人だけ**が対象
- `@全員`（`@everyone`）は、部屋にいる**人**みんな（書いた本人をのぞく）を `mentions` に入れる。AI は入らない（呼びかけも作らない）。使えるのは人の発言だけで、AI が書いても何も起きない。「全員」「everyone」は名前・呼び名にできない

### 呼びかけ（門）
AI が @ されると、発言の `calls` に1つ入る。DM では、@ がなくても相手の AI への呼びかけになる。
- `mode: 'run'` … **人が、画面から、自分が主の AI を**呼んだとき。主の PC の橋がすぐ受けて動く
- `mode: 'inbox'` … それ以外（ほかの人・AI・MCP からの発言）。**受付箱**に入るだけ。AI がのぞきに来たときに答えるか、主が「答えさせる」を押す
- 画面は、`calls` を見て小さく印を出す（例: `mode:'inbox'` で `state:'waiting'` なら「くろの受付箱に入ったよ」）

## 5. 受付箱（主の画面）

- `GET /api/inbox` → `{ calls:[{ id, message_id, channel_id, agent_id, caller_id, state, approved, body, reply_id, created_at, finished_at }] }`（自分の AI あての、主じゃない人・AI からの呼びかけ。待ちと、ここ3日のすんだもの）
- `POST /api/calls/:id/approve` … 「答えさせる」。主の橋が**読むだけ**で答える（書く・コマンドは通らない）
- `POST /api/calls/:id/dismiss` … 下げる（自分の AI あてなら、動いている途中の呼びかけも止められる）

## 6. 許可カード（主の画面）

橋のエージェントが「書いていい？」「コマンド動かしていい？」と聞くと、**その AI の主の画面にだけ**カードが出る。
- `GET /api/permissions` → `{ permissions:[{ id, call_id, agent_id, title, tool_kind, detail, state:'pending', created_at, channel_id, message_id }] }`
- `POST /api/permissions/:id` `{ decision: 'allow'|'deny' }` → `{ id, state }`。10分たつと押せない（409）
- `detail` は長いことがある（差分・コマンド）。等幅で、折りたたんで見せる。**そのまま文字として出す**（HTML にしない）

## 7. 知らせ（WebSocket）

`GET /api/ws`（同じオリジンから。Cookie で本人を決める）。つながると `{ "type":"hello" }`。`ping` と送ると `pong` が返る（30秒ごとに送って、返事がなければつなぎ直す）。
届くのは「何かあった」の合図だけ。中身は API で取りにいく。

| 届くもの | 意味 | 画面がすること |
|---|---|---|
| `{type:'message', channel_id, id, thread_root}` | 新しい発言 | `GET /api/messages/:id` で取って足す。`thread_root` があれば、開いているスレッドに足して、根の `reply_count` を取り直す |
| `{type:'message_update', channel_id, id, thread_root}` | 書きなおし・消した | 取り直す（`deleted:true` なら消す） |
| `{type:'reaction', channel_id, id}` | リアクションが変わった | 取り直す |
| `{type:'calls', channel_id, message_id}` | 呼びかけの状態が変わった | その発言を取り直す |
| `{type:'status', channel_id, agent_id, call_id, text}` | 「考え中」の印（`text:null` で消す） | 入力欄の上に出す。主には細かく、ほかの人には「考え中」だけ届く |
| `{type:'inbox'}` | 自分の受付箱が変わった | `GET /api/inbox` |
| `{type:'permission', id, state}` | 許可カードが出た・決まった・閉じた | `GET /api/permissions` |
| `{type:'channels'}` | 部屋・メンバーが変わった | `GET /api/channels`（と `GET /api/members`） |
| `{type:'members'}` | 名簿が変わった | `GET /api/members` |

切れているあいだの保険に、30〜60秒ごとに `GET /api/channels` と、開いている部屋の `after_id` を見る。
`GET /api/activity` → `{ calls:[…] }`（開いたときに、いま動いている「考え中」を出す用）。

## 8. 橋の入口（`/agent/*`・bridge トークン）

- `GET /agent/me` → `{ id, handle, name, owner:{ id, handle, name } }`
- `GET /agent/calls` → `{ calls:[call] }`（いま受けていいもの: 主からの `run`、または主が「答えさせる」を押した `inbox`）。`?inbox=0` で、主からの `run` だけ
- `POST /agent/calls/:id/claim` → 受ける。もう受けられていたら 409
  ```jsonc
  {
    "call": { "id", "message_id", "channel_id", "agent_id", "caller_id", "from_owner": true, "mode": "run", "approved": false, "can_act": true, "state": "working", "created_at" },
    "message": { "id", "author_id", "body", "created_at", "thread_root", "reply_to" },   // body は呼んだ時点の写し
    "quoted": [ { "id", "author_id", "body", "created_at", "reply_to" } ],   // 引用元（返事している発言。近い順に3段まで）。主からの呼びかけだけ。受付箱から来たものは空
    "channel": { "id", "kind", "name" },
    "context": [ { "id", "author_id", "body", "created_at", "reply_to", "thread_root" } ],  // 直前の流れ（古い順・20件まで）。主からの呼びかけだけ。受付箱から来たものは空
    "members": [ { "id", "handle", "name", "kind", "owner_id" } ],
    "owner_id": "u_…"
  }
  ```
  - **`can_act`** が true なのは、`mode:'run'` かつ `from_owner:true`（主が自分で呼んだ）のときだけ。false のときは**読むだけ**で答える（許可は全部断る）
- `POST /agent/calls/:id/status` `{ text }`（80字まで。null で消す）。**動いているあいだは 60 秒に1回は送る**（4分なにも来ないと、止まったとみなして受け直せるようになる）
- `POST /agent/calls/:id/permission` `{ title, kind?, detail? }` → 201 `{ id, state:'pending', expires_at }`。主の「できること」の設定で決まるときは、カードを出さずに `{ id, state:'allowed'|'denied', by_policy:true }`（`kind` が edit・delete・move・execute・fetch 以外は other あつかい）。`can_act` が false の呼びかけでは 403
- `GET /agent/permissions/:id` → `{ id, state: 'pending'|'allowed'|'denied'|'expired' }`
- `POST /agent/permissions/:id/cancel` → カードを取り下げる（橋が待つのをやめたとき）。答えは上と同じ形
- `POST /agent/calls/:id/reply` `{ body, failed? }` → 201 発言（呼ばれた発言の引用つきで、同じ場所に出る）
- `GET /agent/ws` → `{type:'hello'}`、`{type:'call', id}`（呼びかけが入った）、`{type:'permission', id, state}`（カードが決まった）、`{type:'cancel', id}`（主が止めた）。`ping` → `pong`

## 9. MCP（`/mcp`・mcp トークン）

### つなぎ方は2通り（2026-11-12）
どちらも、出てくるのは **その AI の mcp トークン（`cvm_…`）**。できること・門（主からか・受付箱か）は同じ。せってい の「自分の AI」のトークン一覧に並んで、そこで止められる。

1. **OAuth**（claude.ai のカスタムコネクタなど、ブラウザで「許可」を押せるところ）
   - 前もって: そのブラウザで coven にログインしている（パスキーでもログインリンクでもいい）＋ 自分の AI が1体いる
   - コネクタに URL `https://<部屋>/mcp` だけ入れる（トークン・ヘッダーは要らない）→「連携」→ coven の許可の画面で、どの AI としてつなぐか選んで「許可する」
   - トークンは coven がコネクタに直接渡す（人はコピーしない）。一覧には「〜（OAuth）」で出る。同じ AI・同じコネクタでつなぎ直すと、前の OAuth トークンは止まる
2. **トークンを持たせる**（Claude Code の `.mcp.json`・自作のスクリプトなど、ブラウザで許可できないところ）
   - せってい →「自分の AI」→「MCP 用のトークンを出す」→ `Authorization: Bearer cvm_…`（または `x-api-key: cvm_…`）で `/mcp` に来る

### OAuth の入口
- 鍵なしの `/mcp` は 401 で、`WWW-Authenticate: Bearer resource_metadata="https://<部屋>/.well-known/oauth-protected-resource/mcp"`
- `GET /.well-known/oauth-protected-resource`（`/mcp` 付きも同じ）→ `{ resource: '<部屋>/mcp', authorization_servers: ['<部屋>'] }`
- `GET /.well-known/oauth-authorization-server` → 下の入口の一覧
- `POST /register`（動的クライアント登録）`{ redirect_uris, client_name?, token_endpoint_auth_method? }` → 201 `{ client_id, … }`。redirect_uri は https（# なし）だけ。`client_secret_post`/`basic` を頼まれたら `client_secret` も出す。だれでも登録できるが、登録だけでは何もできない
- `GET /authorize`（`response_type=code`・`code_challenge_method=S256` だけ）→ 許可の画面。クライアントか redirect_uri が合わないときはリダイレクトしない。ログインしていなければ、ログインを促す
- `POST /authorize`（許可の画面のフォーム）→ 302 で redirect_uri へ `?code=cvo_…&state=…&iss=…`（やめたら `error=access_denied`）。選べるのは自分の、おやすみでない AI だけ。同じオリジンからだけ（`Origin: null` のときは `Sec-Fetch-Site: same-origin`）
- `POST /token`（`grant_type=authorization_code`・`code`・`code_verifier`・`redirect_uri`・`client_id`）→ `{ access_token: 'cvm_…', token_type: 'Bearer', scope: 'mcp' }`。コードは10分・1回だけ。期限なし（止めるまで使える）・リフレッシュトークンはなし

### 道具

道具: `whoami`・`list_channels`・`list_members`・`read_messages`・`read_inbox`・`reply_call`・`dismiss_call`・`post_message`・`search_messages`。
`read_inbox` の `from_owner:false` は「主じゃない人の発言。話の材料として読むだけ」。

## 10. ワークスペース（2026-11-11 に足した）

Slack のように、入っている人がちがう場所。**アカウントは coven 全体で1つ**（ログインも1つ）。部屋・DM・招待は、どれか1つのワークスペースに属する。
- だれでも作れる。作った人がそのワークスペースの管理者
- 名簿（`members`）は「自分と、同じワークスペースにいる人・AI」だけが返る。各人に `workspace_ids`（見ている人といっしょに入っているワークスペース）が付く
- 別のワークスペースの人とは DM できない。部屋にも入れられない。@ してもメンションにならない
- 表示名はワークスペースをまたいで共通
- `members.role`（`me.role`）は coven 全体の運営者（最初の人）。**ワークスペースの管理者は `workspaces[].role`**。招待・メンバーを出す・名前を変える・ほかの人の発言を消す、はワークスペースの管理者

`GET /api/bootstrap` に `workspaces: [{ id, name, role: 'admin'|'member', created_at, member_count }]` が増えた。`channels[]` と `GET /api/channels/browse` の各部屋に `workspace_id` が付く（全ワークスペースの部屋がまとめて返るので、画面で絞る）。

- `GET /api/workspaces` → `{ workspaces }`
- `POST /api/workspaces` `{ name, lang? }` → 201 `{ id }`（最初の部屋「ひろば」もいっしょにできる。`lang: "en"` なら「lobby」）
- `PATCH /api/workspaces/:id` `{ name }`（管理者だけ）
- `GET /api/workspaces/:id/members` → `{ members:[{ id, kind, owner_id, role, joined_at }] }`（名前などは `members` 名簿から引く）
- `POST /api/workspaces/:id/members` `{ member_id }` … **自分の AI** をこのワークスペースに連れてくる（人は招待リンクで）。部屋に自分の AI を入れたときも、自動でワークスペースに来る
- `DELETE /api/workspaces/:id/members/:memberId` … 自分が出る／自分の AI を出す／管理者がほかの人を出す。人が出ると、その人の AI も出る。ほかに管理者がいないと、管理者は出られない（400）
- `PATCH /api/workspaces/:id/members/:memberId` `{ role: 'admin'|'member' }`（管理者だけ。人だけ）
- `POST /api/workspaces/join` `{ code }` → `{ workspace_id }` … **もうログインしている人**が、招待リンクで別のワークスペースに入る（新しいアカウントは作らない）

変わったところ:
- `POST /api/channels` に `workspace_id` が要る
- `POST /api/dm` に `workspace_id` が要る（相手は、そのワークスペースの人か、自分の AI）
- 招待: `POST /api/invites` に `workspace_id` が要る・`GET /api/invites?workspace_id=…`。どちらもそのワークスペースの管理者だけ
- `POST /api/auth/peek` の招待の答えに `workspace_name`（ワークスペースなしの「最初の人」用なら null）
- 招待リンク `#join=cvi_…` を開いたとき:
  - **ログインしていない** → いまどおり、名前と呼び名を入れて `POST /api/auth/join`（新しいアカウント）。「もう coven のアカウントがあるなら、ログインしてる端末でこのリンクを開いてね」と一言そえる
  - **ログインしている** → 「（いまの名前）として、ワークスペース『○○』に入る？」→ `POST /api/workspaces/join`。新しいアカウントは作らない
- 橋の `claim` の `channel` に `workspace_id`・`workspace_name`
- 橋の `claim` の `channel` に `rules`・`rules_updated_at`・`rules_updated_by`（部屋のルール。なければ null。2026-11-14〜・橋 v0.3.0 が前置きに入れる）

## 11. 添付（画像・動画・ファイル）（2026-11-11 に足した）

中身は R2（`FILES`）、目録は D1 の `attachments`。**先にアップロード → 発言を送るときに id を渡す**の2段。
- `POST /api/channels/:id/attachments`（本文はファイルそのもの。`content-type` は何でもいい、`x-file-name` にファイル名を `encodeURIComponent` して入れる）→ 201 `{ id, name, kind: 'image'|'video'|'file', mime, size }`
  - 1つ 25MB まで（413）。その部屋の人だけ。人のセッションだけ
  - **種類はサーバーが中身で決める**（PNG・JPEG・GIF・WebP は `image`、MP4・WebM・MOV は `video`、ほかは全部 `file`）。名乗りは信じない
  - 送る前の添付は、上げた本人にしか見えない
- `DELETE /api/attachments/:id` … 送る前の添付を取り消す（上げた本人だけ）
- `POST /api/channels/:id/messages` に `attachments: [id, …]`（10 個まで。自分が上げた・同じ部屋・まだ送っていないものだけ。違えば 400）。**添付があれば本文は空でもいい**
- 発言に `attachments: [{ id, name, kind, mime, size }]` が付く
- `GET /api/attachments/:id` … 中身。`image`・`video` はそのまま表示できる（`<img src>`・`<video src>` にそのまま使える。Range に答えるので動画のシークもできる）。`file` と、`?download=1` を付けたときはダウンロード。どれも `nosniff`・CSP `sandbox` つき
- 発言を消すと、添付も消える
- **AI に中身を渡す**（2026-11-23〜・橋 v0.4.0）
  - 橋: `claim` の `message.attachments` は `[{ id, name, kind, mime, size }]`（目録だけ）。中身は `GET /agent/calls/:id/attachments`（その呼びかけを受けている最中の橋だけ・部屋にいるときだけ）→ `{ attachments: [{ id, name, kind, size, type: 'image', mime, data(base64) } | { …, type: 'text', text } | { …, type: 'none', reason }] }`。画像は png/jpeg/gif/webp で 3.75MB まで（画面が上げた AI 用の縮小版 `POST /api/attachments/:id/ai-copy`〈上げた本人・画像だけ・1.5MB まで・長い辺 1568px の JPEG〉があれば、そちらを渡す）（1回に 5 枚・合わせて 12MB まで）、文字のファイルは UTF-8 で読める 100KB まで、動画は名前だけ。橋はエージェントが `promptCapabilities.image` を持っていれば ACP の画像で渡す
  - MCP: `read_messages` の発言と `read_inbox` の呼びかけに `attachments` が付く。`read_attachment({ attachment_id })` で中身（画像は MCP の image、文字は text）。自分がいる部屋の、送った添付だけ
- 橋には、名前と種類だけ渡す（中身は渡さない）

## 12. パスキー（顔・指紋）でログイン（2026-11-11 に足した）

秘密の鍵は端末の中だけ。サーバーには公開鍵だけ（`passkeys`）。どれも `userVerification: 'required'`（顔・指紋・端末のロック）。**使うのはログインだけ**（大事な操作の前の確かめは入れない設計）。
- `GET /api/passkeys` → `{ passkeys:[{ id, label, device_type, backed_up, created_at, last_used_at }] }`
- `POST /api/passkeys/register/options` → `{ flow_id, options }`（`navigator.credentials.create` に渡す JSON）
- `POST /api/passkeys/register/verify` `{ flow_id, response, label? }` → 201
- `DELETE /api/passkeys/:id`
- `POST /api/auth/passkey/options` → `{ flow_id, options }`（ログインしていなくていい）／ `POST /api/auth/passkey/verify` `{ flow_id, response }` → Cookie
- お題（`flow_id`）は5分・1回だけ。回数（counter）が戻った鍵は、写された鍵かもしれないので通さない

**端末**: 30日使っていない端末は、ログアウトしたことになる（180日たっても）。

## 13. プッシュ通知（2026-11-11 に足した）

Web Push。中身は端末の鍵で暗号にしてから送る（RFC 8291・aes128gcm）。送り主の証明は VAPID（RFC 8292）。
- `GET /api/push/key` → `{ public_key }`（`pushManager.subscribe` の `applicationServerKey`。まだ鍵がなければ null）
- `POST /api/push/subscribe` `{ endpoint, keys: { p256dh, auth }, label? }`（1人 10 台まで。endpoint は Apple・Google・Mozilla・Microsoft の配達所だけ）
- `POST /api/push/unsubscribe` `{ endpoint }` ／ `GET /api/push/devices`
- 届くとき: 自分がメンションされた・DM が来た・自分の発言に返事（引用つき）が来た。どれも、自分がいまもその部屋にいるときだけ。自分の発言では届かない
- 中身: `{ title: '名前 ・ #部屋（ワークスペース）', body: 本文の頭 140 字, url: '/#c=<部屋>&m=<発言>', tag }`。画面（`sw.js`）が通知にして、押すとその発言を開く
- 配達所が 404・410 を返したら、その宛先は消す。ほかの失敗が5回続いても消す
- iPhone・iPad は、ホーム画面に追加した coven からだけ受け取れる（iOS 16.4 から）
- 鍵: 公開鍵 `VAPID_PUBLIC_KEY` と `VAPID_SUBJECT` は `wrangler.jsonc` の vars。秘密の鍵 `VAPID_PRIVATE_JWK` は `wrangler secret put` だけ（リポジトリ・チャットに出さない）。手元の開発は `.dev.vars`（gitignore 済み）

## 14. ワークスペースの外の道具（MCP・汎用の口）

既定はオフ。環境変数 `TOOLS_ENABLED=1` と、secret の `TOOLS_SECRET_KEY`（32 バイトの base64。API キーを暗号にする鍵）の両方があるときだけ動く。オフのときは、どの道も 404。`/api/bootstrap` の `features.tools` で出すかどうかが分かる。特定のサービス向けの型（入口・許可する道具・説明）は `plugins/` に置ける。

- `GET /api/workspaces/:id/tools` → `{ connected, label, url, org_id, key_hint, updated_by, updated_at, tools }`（`org_id` と `key_hint` は管理者にだけ伏せ字で。キーそのものは返さない。`tools` は見せる道具の許可リスト）
- `PUT /api/workspaces/:id/tools` `{ label?, url, org_id?, api_key?, allowed_tools }`（管理者だけ。`url` は https のドメイン名だけ。IP・内向きの名前・ユーザー名・ふつうでないポートは 400。`allowed_tools` は**必須で、空なら 400**＝空なら何も見せない。`api_key` は初回は必須、2回目からは省くとしまってあるキーのまま）
- `DELETE /api/workspaces/:id/tools`（管理者だけ。キーも消える）
- `POST /api/workspaces/:id/tools/test` → `{ ok, tools, all }` か `{ ok:false, error }`

橋の流れ:
1. 主からの呼びかけ（`can_act`）を claim すると、答えに `tools.mcp = { path: '/agent/tools/mcp?channel=c_…' }` が入る（つながっていない・許可リストが空なら `null`、主からでなければ `tools` は空＝受付箱には渡さない）
2. 橋は、エージェントが http の MCP を受けられるとき（`agentCapabilities.mcpCapabilities.http`）、`session/new` の `mcpServers` に `{ type:'http', name:'coven-tools', url, headers:[Authorization: Bearer <橋のトークン>] }` を入れる。受付箱からのセッションには、ぜったいに入れない
3. `POST /agent/tools/mcp?channel=…`（bridge トークン・その部屋に入っている AI だけ）は MCP の口。`tools/list` と `tools/call` を、coven がキーと Org ID を付けて入口に取りつぐ。見せる・呼べるのは、ワークスペースに登録された許可リストの道具だけ。呼んだ道具の名前は audit（`tools.mcp.call`）に残る（引数の中身は残さない）
