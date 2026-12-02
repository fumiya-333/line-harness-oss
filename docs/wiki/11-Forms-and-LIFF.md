# 11. フォーム & LIFF (Forms and LIFF)

## 概要

L Harnessのフォーム機能は、LINE内で動作するアンケート・回答フォームを提供する。LIFF (LINE Front-end Framework) を利用してLINEアプリ内にWebフォームを表示し、回答データを収集する。フォーム送信時に自動でタグ付与・シナリオ登録・メタデータ保存を実行できる。

L社の「回答フォーム」に相当する機能。

## データモデル

### forms テーブル

```sql
CREATE TABLE forms (
  id TEXT PRIMARY KEY,                                                 -- UUID
  name TEXT NOT NULL,                                                  -- フォーム名
  description TEXT,                                                    -- 説明文
  fields TEXT NOT NULL DEFAULT '[]',                                   -- JSON: フィールド定義の配列
  on_submit_tag_id TEXT REFERENCES tags (id) ON DELETE SET NULL,       -- 送信時に付与するタグ
  on_submit_scenario_id TEXT REFERENCES scenarios (id) ON DELETE SET NULL, -- 送信時に登録するシナリオ
  save_to_metadata INTEGER NOT NULL DEFAULT 1,                         -- 回答をfriends.metadataに保存するか
  is_active INTEGER NOT NULL DEFAULT 1,                                -- 受付中/停止
  submit_count INTEGER NOT NULL DEFAULT 0,                             -- 送信数キャッシュ
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

### form_submissions テーブル

```sql
CREATE TABLE form_submissions (
  id TEXT PRIMARY KEY,                                    -- UUID
  form_id TEXT NOT NULL REFERENCES forms (id) ON DELETE CASCADE,
  friend_id TEXT REFERENCES friends (id) ON DELETE SET NULL,  -- NULL=匿名回答
  data TEXT NOT NULL DEFAULT '{}',                         -- JSON: 回答データ
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_form_submissions_form ON form_submissions (form_id);
CREATE INDEX idx_form_submissions_friend ON form_submissions (friend_id);
```

## フィールド定義

`fields` カラムはJSON配列で、各フィールドは以下の構造:

### FormField 型

```typescript
interface FormField {
  name: string        // フィールド識別子（英数字、回答データのキーになる）
  label: string       // 表示ラベル（日本語OK）
  type: 'text' | 'email' | 'tel' | 'number' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'date'
  required?: boolean  // 必須項目か（デフォルト: false）
  options?: string[]  // select, radio, checkbox で使用する選択肢
  placeholder?: string // プレースホルダーテキスト
  showIf?: { field: string; in: string[] } // 条件表示（下記）
}
```

### 条件表示（showIf）

前の回答に応じて項目を出し分けるには `showIf` を付ける。`field` に別の項目の `name`、`in` に「この回答のときだけ出す」値を並べる。

```json
[
  { "name": "topic", "label": "相談テーマ", "type": "radio", "required": true, "options": ["AI活用", "プログラミング"] },
  { "name": "ai_tools", "label": "使っているAIツール", "type": "text", "required": true, "showIf": { "field": "topic", "in": ["AI活用"] } },
  { "name": "language", "label": "学びたい言語", "type": "select", "required": true, "options": ["Python", "JavaScript"], "showIf": { "field": "topic", "in": ["プログラミング"] } }
]
```

**対応範囲（webhook の無い 1 ページのフォームだけ）**

- `showIf` が効くのは、**送信 webhook（`onSubmitWebhookUrl`）を持たないフォーム**を LIFF のフォーム画面（`apps/worker/src/client/form.ts`）で開いたときだけ。1 ページのフォームとして表示される。
- **webhook と `showIf` は併用できない。** 保存時（`POST /api/forms`・`PUT /api/forms/:id`）に、`showIf` を含む `fields` と webhook の組み合わせは 400 で断る。PUT は更新後の状態で判定する（送らなかった値は今の値のまま）。`fields` も webhook も変えない PUT（名前の変更など）は検査しない。
- 検査より前から DB にある「`showIf` と webhook が同居するフォーム」では、`showIf` を完全に無視する。全項目を表示し、回答は何も捨てず、必須は全項目（`showIf` が無いフォームとまったく同じ動作）。X-Link の 2 ページ版・途中保存・webhook の URL テンプレートと本文は、この場合だけに出てくるので、`showIf` の影響を受けない。
- **ウェビナーの CTA と `showIf` は併用できない。** ウェビナー画面内のフォームは全項目を表示・必須判定するため、両方向で 400 にする: ウェビナーの CTA（`PUT /api/webinars/:id/ctas`）に `showIf` を持つフォームを指定したとき（`form_uses_show_if`）と、ウェビナーの CTA が使っているフォームの `fields` に `PUT /api/forms/:id` で `showIf` を足したとき。
  - 実行時には、フォームがウェビナーから開かれたか LIFF から開かれたかをサーバは区別できない。だから、書き込み時の拒否で組み合わせを防ぐ。この検査より前から DB にある組み合わせでは、ウェビナー画面は従来どおり全項目を表示・必須判定し、サーバは `showIf` に合わない回答を捨てる（画面で答えた分岐外の回答は保存されない）。
- `x_username` に特別扱いは無い。webhook の無いフォームでは普通の項目として `showIf` に従う。

**判定のしかた**

- radio / select / text など（checkbox 以外）: 回答（文字列）が `in` のどれかと一致すれば表示。
- checkbox: チェックした値が 1 つでも `in` に含まれれば表示。
- 比べる前に、回答も `in` の値も前後の空白を取り除く（` AI活用 ` と `AI活用` は同じ）。全角・半角や大文字・小文字は区別する（完全一致）。
- 送られていない・空白だけの文字列・空配列は「未回答」。「未回答」に当たるのは、`in` に空文字 `""` が含まれるときだけ（`"in": [""]` と書くと「まだ答えていない間だけ出す」になる）。
- `field` の項目が隠れているときは、この項目も隠れる（連鎖する）。

**送信時の扱い（`POST /api/forms/:id/submit`、`showIf` が効くフォーム）**

1. **回答の形の検査**: 送られてきた回答のうち、フォームに定義された項目の値は、type に合う形でなければ 400（checkbox は文字列の配列、それ以外の type は文字列。`null` や数値も 400）。隠れる項目の値も検査する。フォームに無い余計なキーは従来どおり受け付ける。
2. **条件の評価**: 送られてきた回答で条件を評価し、隠れる項目の値は、保存・友だちメタデータ・自動返信に渡る前に捨てる（画面から送られてきても信用しない）。
3. **必須の検査**: 隠れている項目は対象外。表示される必須項目は、空白だけの文字列と空配列 `[]` も未回答として 400（画面の必須チェックと同じ）。

送られなかった項目は、友だちメタデータを上書きしない。たとえば前回「プログラミング」を選んで `language` を保存した人が、今回「AI活用」を選んで送信しても、メタデータには前回の `language` が残る（今回の回答記録 `form_submissions` には入らない）。

**途中保存（`POST /api/forms/:id/partial`、2 ページ版の 1 ページ目用）**

- フォームが存在しないときは 404（友だちメタデータに何も書かない）。
- マージするのは、そのフォームの `fields` に定義された `name` のキーだけ。それ以外のキーは捨てる。2 ページ版の画面が送るのは 1 ページ目の項目（`fields` の一部）だけなので、画面の動作は変わらない。
- `showIf` が効くフォームには 400 を返す（そのフォームは 1 ページなので途中保存を使わない）。`showIf` の無いフォームと、上の「同居」のフォームは、上の 2 点の範囲で従来どおり保存する。

**保存時の検査（`POST /api/forms`・`PUT /api/forms/:id`）**

`fields` のどれかに `showIf` があるときだけ、次の場合を 400 で断る:

- webhook との併用（上記）
- ウェビナーの CTA が使っているフォームへの追加（PUT。上記）
- `name` の重複
- `name` に制御文字（U+0000〜U+001F、U+007F）が入っている（HTML が改行などを書き換えるため、画面で項目を見つけられなくなる）
- `name` が `__proto__`・`constructor`・`prototype`（オブジェクトの予約キーと衝突するため）
- 空白だけの選択肢（`options`）がある（空白は「未回答」と区別できないため）
- `showIf` の形が壊れている（`field` が文字列でない・`in` が文字列の配列でない）
- 存在しない項目を指す
- 自分自身を指す
- 循環している

`showIf` が 1 つも無い `fields` は従来どおり検査しない。

**同時更新（`PUT /api/forms/:id`）**

PUT は楽観ロックで書き込む。読み込んで検査した行と、`updated_at`・`fields`・`onSubmitWebhookUrl` が同じときだけ更新する。間に別の更新が入っていたら何も書かずに 409 を返す（読み直してやり直す）。2 人が同時に「`showIf` を足す」「webhook を足す」を送っても、両方が通って組み合わさることはない。
検査を通さずに保存された定義（DB を直接書き換えた場合など）に壊れた `showIf`・存在しない項目への参照・循環があっても、その項目は「表示する」側に倒す。

**互換性**

- `showIf` が効かないフォーム（`showIf` の無いフォーム・webhook 同居のフォーム）では、LIFF 画面が送る JSON は `showIf` 対応前とまったく同じ。

**デプロイの順序**

- `showIf` に対応していない旧 worker に `showIf` 付きの `fields` を入れると、`showIf` は無視される。旧画面では全分岐の項目が表示され、旧サーバは全分岐の必須項目を要求するため、送信できなくなることがある。
- 順序は、**worker のデプロイを先に、`showIf` 付き `fields` の反映を後に**する。

### フィールドタイプ一覧

| type | 説明 | options必要 | 用途 |
|---|---|---|---|
| `text` | テキスト入力 | 不要 | 名前、自由記述 |
| `email` | メールアドレス | 不要 | メール収集 |
| `tel` | 電話番号 | 不要 | 電話番号収集 |
| `number` | 数値入力 | 不要 | 年齢、数量 |
| `textarea` | 複数行テキスト | 不要 | 長文回答 |
| `select` | ドロップダウン | 必要 | 都道府県、カテゴリ |
| `radio` | ラジオボタン | 必要 | 単一選択 |
| `checkbox` | チェックボックス | 必要 | 複数選択 |
| `date` | 日付選択 | 不要 | 生年月日、希望日 |

### フィールド定義例

```json
[
  { "name": "full_name", "label": "お名前", "type": "text", "required": true, "placeholder": "山田太郎" },
  { "name": "email", "label": "メールアドレス", "type": "email", "required": true },
  { "name": "phone", "label": "電話番号", "type": "tel" },
  { "name": "age", "label": "年齢", "type": "number" },
  { "name": "prefecture", "label": "お住まいの都道府県", "type": "select", "required": true, "options": ["東京都", "大阪府", "愛知県", "その他"] },
  { "name": "interest", "label": "興味のあるプラン", "type": "radio", "options": ["ベーシック", "プロ", "エンタープライズ"], "required": true },
  { "name": "features", "label": "気になる機能", "type": "checkbox", "options": ["ステップ配信", "リッチメニュー", "フォーム", "スコアリング"] },
  { "name": "message", "label": "ご質問・ご要望", "type": "textarea" },
  { "name": "preferred_date", "label": "希望日", "type": "date" }
]
```

## LIFF統合

### LIFFとは

LIFF (LINE Front-end Framework) は、LINEアプリ内でWebアプリを開くための仕組み。フォームをLIFF内で開くことで:

- LINEユーザーIDを自動取得（ログイン不要）
- LINEアプリ内のネイティブUIで表示
- 友だちとフォーム回答を自動紐付け

### LIFF設定

1. LINE Developers Consoleで LIFF アプリを作成
2. エンドポイントURLにフォーム表示ページを設定
3. `LIFF_URL` 環境変数に LIFF URL（例: `https://liff.line.me/2009554425-xxxxxxxx`）を設定

### フォーム表示URL

LIFFアプリ内のフォーム表示URLは以下の形式:

```
https://liff.line.me/{LIFF_ID}?formId={FORM_UUID}
```

LIFF SDKがユーザーのプロフィール（`lineUserId`）を取得し、フォーム送信時に自動的に付与する。

## フォーム送信フロー

```
1. 友だちがLIFFフォームを開く
2. LIFF SDK → liff.getProfile() で lineUserId を取得
3. ユーザーがフォームに記入して送信
4. POST /api/forms/:id/submit に送信データ + lineUserId を送信
5. サーバー側処理:
   a. lineUserId → friends テーブルからfriendIdを解決
   b. 必須フィールドのバリデーション
   c. form_submissions にデータ保存
   d. forms.submit_count をインクリメント
   e. 副作用を実行（以下は best-effort、失敗しても送信は成功扱い）:
      - save_to_metadata=1 なら friends.metadata にマージ保存
      - on_submit_tag_id があればタグ付与
      - on_submit_scenario_id があればシナリオ登録
6. 成功レスポンスを返す
```

### 自動アクション

| 設定 | 動作 | 用途 |
|---|---|---|
| `onSubmitTagId` | フォーム送信時に指定タグを友だちに付与 | 「セミナー申込済み」タグ等 |
| `onSubmitScenarioId` | フォーム送信時に指定シナリオに登録 | 申込後のフォローアップシナリオ |
| `saveToMetadata` | 回答データを `friends.metadata` にマージ保存 | 名前・メール等をプロフィールに反映 |

### メタデータへの保存

`saveToMetadata: true` の場合、回答データが `friends.metadata` JSON にマージされる:

```json
// 既存の metadata
{ "utm_source": "instagram" }

// フォーム回答データ
{ "full_name": "田中太郎", "email": "tanaka@example.com", "age": 30 }

// マージ後の metadata
{ "utm_source": "instagram", "full_name": "田中太郎", "email": "tanaka@example.com", "age": 30 }
```

## カレンダー予約LIFF

L HarnessはGoogle Calendar連携機能も備えており、LIFF内で予約フォームを表示できる。詳細は `calendar_bookings` テーブルと `/api/calendar/*` エンドポイントを参照。

予約フォームでは:
1. 空き枠をGoogle Calendar APIから取得して表示
2. ユーザーが日時を選択
3. 予約データをL Harness + Google Calendarに保存
4. 友だちにリマインダーを自動登録可能（12-Reminders.md参照）

---

## APIエンドポイント

### フォーム一覧取得

```bash
curl -X GET "https://your-worker.your-subdomain.workers.dev/api/forms" \
  -H "Authorization: Bearer YOUR_API_KEY"
```

**レスポンス:**

```json
{
  "success": true,
  "data": [
    {
      "id": "form-uuid-1",
      "name": "セミナー申込フォーム",
      "description": "3月セミナーへの参加申込",
      "fields": [
        { "name": "full_name", "label": "お名前", "type": "text", "required": true },
        { "name": "email", "label": "メール", "type": "email", "required": true }
      ],
      "onSubmitTagId": "tag-uuid-seminar",
      "onSubmitScenarioId": "scenario-uuid-followup",
      "saveToMetadata": true,
      "isActive": true,
      "submitCount": 15,
      "createdAt": "2026-03-20T10:00:00.000",
      "updatedAt": "2026-03-22T14:00:00.000"
    }
  ]
}
```

### フォーム詳細取得

```bash
curl -X GET "https://your-worker.your-subdomain.workers.dev/api/forms/FORM_UUID" \
  -H "Authorization: Bearer YOUR_API_KEY"
```

### フォーム作成

```bash
curl -X POST "https://your-worker.your-subdomain.workers.dev/api/forms" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "無料相談申込",
    "description": "AIコンサルティング無料相談のお申込み",
    "fields": [
      { "name": "full_name", "label": "お名前", "type": "text", "required": true },
      { "name": "company", "label": "会社名", "type": "text" },
      { "name": "email", "label": "メールアドレス", "type": "email", "required": true },
      { "name": "phone", "label": "電話番号", "type": "tel" },
      { "name": "budget", "label": "予算感", "type": "select", "options": ["10万円以下", "10-50万円", "50-100万円", "100万円以上"] },
      { "name": "details", "label": "ご相談内容", "type": "textarea", "required": true }
    ],
    "onSubmitTagId": "tag-uuid-consultation-applied",
    "onSubmitScenarioId": "scenario-uuid-consultation-followup",
    "saveToMetadata": true
  }'
```

**レスポンス (201):**

```json
{
  "success": true,
  "data": {
    "id": "new-form-uuid",
    "name": "無料相談申込",
    "description": "AIコンサルティング無料相談のお申込み",
    "fields": [...],
    "onSubmitTagId": "tag-uuid-consultation-applied",
    "onSubmitScenarioId": "scenario-uuid-consultation-followup",
    "saveToMetadata": true,
    "isActive": true,
    "submitCount": 0,
    "createdAt": "2026-03-22T10:00:00.000",
    "updatedAt": "2026-03-22T10:00:00.000"
  }
}
```

### フォーム更新

```bash
curl -X PUT "https://your-worker.your-subdomain.workers.dev/api/forms/FORM_UUID" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "無料相談申込（更新版）",
    "isActive": false
  }'
```

### フォーム削除

```bash
curl -X DELETE "https://your-worker.your-subdomain.workers.dev/api/forms/FORM_UUID" \
  -H "Authorization: Bearer YOUR_API_KEY"
```

### フォーム回答一覧取得

```bash
curl -X GET "https://your-worker.your-subdomain.workers.dev/api/forms/FORM_UUID/submissions" \
  -H "Authorization: Bearer YOUR_API_KEY"
```

**レスポンス:**

```json
{
  "success": true,
  "data": [
    {
      "id": "submission-uuid-1",
      "formId": "FORM_UUID",
      "friendId": "friend-uuid-1",
      "data": {
        "full_name": "田中太郎",
        "email": "tanaka@example.com",
        "phone": "090-1234-5678",
        "budget": "10-50万円",
        "details": "AI活用の相談をしたいです"
      },
      "createdAt": "2026-03-22T14:30:00.000"
    }
  ]
}
```

### フォーム送信（LIFF/公開エンドポイント）

認証不要。LIFFアプリから呼び出される。

```bash
curl -X POST "https://your-worker.your-subdomain.workers.dev/api/forms/FORM_UUID/submit" \
  -H "Content-Type: application/json" \
  -d '{
    "lineUserId": "U1234567890abcdef",
    "data": {
      "full_name": "佐藤花子",
      "email": "sato@example.com",
      "budget": "50-100万円",
      "details": "チャットボットの導入を検討中"
    }
  }'
```

`friendId` で直接指定することも可能:

```bash
curl -X POST "https://your-worker.your-subdomain.workers.dev/api/forms/FORM_UUID/submit" \
  -H "Content-Type: application/json" \
  -d '{
    "friendId": "friend-uuid-123",
    "data": { "full_name": "佐藤花子", "email": "sato@example.com" }
  }'
```

**レスポンス (201):**

```json
{
  "success": true,
  "data": {
    "id": "submission-uuid",
    "formId": "FORM_UUID",
    "friendId": "friend-uuid-123",
    "data": { "full_name": "佐藤花子", "email": "sato@example.com" },
    "createdAt": "2026-03-22T15:00:00.000"
  }
}
```

**バリデーションエラー (400):**

```json
{
  "success": false,
  "error": "お名前 は必須項目です"
}
```

**フォーム停止中 (400):**

```json
{
  "success": false,
  "error": "This form is no longer accepting responses"
}
```

---

## 活用パターン

### パターン1: セミナー申込 → フォローアップシナリオ

```bash
# 1. セミナーフォローアップシナリオを作成
# 2. 「セミナー申込済み」タグを作成
# 3. フォーム作成（タグ+シナリオ連動）
curl -X POST ".../api/forms" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"セミナー申込","fields":[{"name":"name","label":"お名前","type":"text","required":true}],"onSubmitTagId":"SEMINAR_TAG_ID","onSubmitScenarioId":"FOLLOWUP_SCENARIO_ID","saveToMetadata":true}'
```

### パターン2: プログレッシブプロファイリング

複数のフォームを段階的に使って情報収集:

1. 初回: 名前・メールのみ（簡単）
2. 2回目: 会社名・予算感（関心が深まった段階で）
3. 3回目: 詳細な要件（商談前）

各フォームで `saveToMetadata: true` にすると、`friends.metadata` に回答が蓄積される。

## ソースコード参照

- Worker APIルート: `apps/worker/src/routes/forms.ts`
- DB クエリ: `packages/db/src/forms.ts`
- SDK リソース: `packages/sdk/src/resources/forms.ts`
- LIFF/認証ルート: `apps/worker/src/routes/liff.ts`
- マイグレーション: `packages/db/migrations/007_forms.sql`
