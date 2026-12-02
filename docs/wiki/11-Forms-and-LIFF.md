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

**いつ効くか（サーバが実行時に決める）**

- `showIf` が効くかどうかは、**サーバがその時点の DB の状態から決める**。条件は次の 4 つ全部:
  1. `fields` のどれかに `showIf` がある
  2. 送信 webhook（`onSubmitWebhookUrl`）が無い
  3. そのフォームを参照するウェビナー CTA（`webinar_ctas.form_id`）が無い
  4. **`fields` 全体が、下の「保存時の検査」と同じ厳しい検査を通る**。保存時の 400 と実行時の判定は同じ 1 つの関数（`fieldDefinitionError`）を使う。旧 worker で保存した定義や DB に直接書いた定義が通らないときは、`showIf` は効かず、画面も送信も 9c089f1 と同じになる。サーバのログに `[forms] showIf disabled for form <id>: <理由>; fix the form definition` を 1 行出す（フォーム ID と項目名だけ。回答・選択肢の文・秘密は出さない）。定義を直せば効くようになる
- 公開のフォーム取得（`GET /api/forms/:id`、LIFF 画面が読む）は、この判定結果を `showIfEnabled: true | false` で返す。LIFF のフォーム画面（`apps/worker/src/client/form.ts`）は**このフラグだけを見て**出し分ける（画面が webhook の有無などから自分で判定することはない）。フラグを知らない古い画面は全項目を出す。管理者向けの GET には含めない。
- 送信（submit）も同じ関数で判定する。「効かない」なら、`showIf` 対応前とまったく同じ動作（全項目の必須検査、何も捨てない）。
- 画面を開いてから送るまでの間に定義や状態が変わった場合は、次の「開いたままの画面」で 409 にする（何も保存しない）。
- ウェビナー画面内のフォームは全項目を表示・必須判定する。ウェビナー CTA が付いているフォームは上の条件 3 で `showIf` が効かないので、ウェビナー画面とサーバの判定は食い違わない。
- `x_username` は、`showIf` が効くフォームでは普通の項目として `showIf` に従う。ただし画面は `x_username` を常に文字入力欄として描くので、type は `text` でなければならない（検査で確かめる）。

**開いたままの画面（`formVersion`）**

- 公開 GET は、画面が使った定義の印 `formVersion`（`v2:<showIf が効くなら 1、効かないなら 0>:<ハッシュ>`）も返す。ハッシュは、`fields` をキーの順にそろえた JSON の SHA-256 の先頭 16 桁（表示と送信の判定はすべて `fields` から決まる）。`fields` を変えるとハッシュが変わり、webhook やウェビナー CTA の付け外しで `showIf` が効く・効かないが変わると先頭の 0/1 が変わる。
- 回答の保存（`submit_count`・`updated_at` の更新）や、名前・説明など判定に関わらない編集では印は変わらない。同じ定義を開いた 2 人が順に送っても、どちらも通る。
- LIFF 画面は、`showIf` が効くときだけ、submit に `formVersion` を付けて送る（効かないときは付けない。送る JSON は `showIf` 対応前と同じ）。
- サーバは、次のどちらかのとき、送られてきた印が今の印と違う（または無い）なら、**何も保存せずに 409**（`フォームが更新されました。開き直してください`）を返す。画面はこの文をそのまま出す。
  - 今 `showIf` が効いている（例: ウェビナー画面を開いた後に CTA が外れて `showIf` が足された。ウェビナー画面や古い LIFF 画面は印を送らないので 409）。
  - 画面が `showIf` の効いている状態で作られた（印が `v2:1:` で始まる）のに、その後に定義や状態が変わった（例: CTA が付いて効かなくなった）。
- `showIf` の効かないフォームで、`showIf` を使わずに作られた画面（印が無い、または `v2:0:`）の送信では、印を見ない（`showIf` 対応前と同じ）。

**書き込み時の拒否（早めに知らせるための補助）**

組み合わせて使えないものは、保存時にも 400 で知らせる。ただし原子的ではない（同時に書き込まれるとすり抜けうる）ので、**正は上の実行時の判定**。すり抜けた場合は `showIf` が効かなくなるだけ。

- `POST /api/forms`・`PUT /api/forms/:id` で、`showIf` を含む `fields` と webhook の組み合わせになるもの（PUT は送らなかった値を今の値として判定。`showIf` も webhook も送らない PUT は検査しない）。
- `PUT /api/forms/:id` で、ウェビナー CTA が使っているフォームに `showIf` を足すもの。
- `PUT /api/webinars/:id/ctas` で、`showIf` を持つフォームを CTA に指定するもの（`form_uses_show_if`）。

`PUT /api/forms/:id` は `showIf` 対応前と同じ無条件の更新（版の検査や 409 は無い。同時に更新すると後から書いた側が勝つ）。

**判定のしかた**

- radio / select / text など（checkbox 以外）: 回答（文字列）が `in` のどれかと一致すれば表示。
- checkbox: チェックした値が 1 つでも `in` に含まれれば表示。
- 比べる前に、回答・`in`・選択肢の改行を LF にそろえ（CRLF・CR → LF）、前後の空白を取り除く（` AI活用 ` と `AI活用` は同じ）。全角・半角や大文字・小文字は区別する（完全一致）。なお選択肢や `in` に CR があると検査を通らないので、`showIf` が効く定義の選択肢に CR は無い。
- 画面の必須チェックも、`showIf` が効くときはサーバと同じ規則（`normalizeAnswer`）で未回答を判定する。空白だけの入力は、送る前に画面で止まる。
- `showIf` が効く画面は、回答をフォームの要素（`#liff-form` など）の中の `input`・`select`・`textarea` からだけ読む。ページの `<head>` にある `<meta name="viewport">` など、同じ `name` を持つ別の要素を項目と取り違えない。
- 送られていない・空白だけの文字列・空配列は「未回答」。「未回答」に当たるのは、`in` に空文字 `""` が含まれるときだけ（`"in": [""]` と書くと「まだ答えていない間だけ出す」になる）。
- `field` の項目が隠れているときは、この項目も隠れる（連鎖する）。

**送信時の扱い（`POST /api/forms/:id/submit`、`showIf` が効くフォーム）**

1. **回答の形の検査**: 送られてきた回答のうち、フォームに定義された項目の値は、type に合う形でなければ 400（checkbox は文字列の配列、それ以外の type は文字列。`null` や数値も 400）。隠れる項目の値も検査する。フォームに無い余計なキーは従来どおり受け付ける。
2. **選択肢の照合**: radio・select の空でない回答と、checkbox の各要素は、その項目の `options` のどれか（改行は LF にそろえて比べる）でなければ 400。未回答の `''` と `[]` は今までどおり受け付ける。選択肢に無いテーマを送って全分岐を隠すことはできない。
3. **条件の評価**: 送られてきた回答で条件を評価し、隠れる項目の値は、保存・友だちメタデータ・自動返信に渡る前に捨てる（画面から送られてきても信用しない）。
4. **必須の検査**: 隠れている項目は対象外。表示される必須項目は、空白だけの文字列と空配列 `[]` も未回答として 400（画面の必須チェックと同じ）。

送られなかった項目は、友だちメタデータを上書きしない。たとえば前回「プログラミング」を選んで `language` を保存した人が、今回「AI活用」を選んで送信しても、メタデータには前回の `language` が残る（今回の回答記録 `form_submissions` には入らない）。

友だちメタデータは全フォームで共有している（従来の仕様）。別のフォームの最終送信や、2 ページ版の途中保存が、同じ名前のメタデータのキーを書くことはある。これは `showIf` の対象外（`showIf` が保証するのは、そのフォームの今回の送信で隠れた回答を、そのフォームの回答記録とメタデータに入れないことだけ）。

**途中保存（`POST /api/forms/:id/partial`）**

- 途中保存を受け付けるのは **2 ページ版のフォーム（`x_username` の項目があり、webhook がある）だけ**。LIFF 画面が途中保存を呼ぶのも 2 ページ版だけ。それ以外のフォームは 400。
- フォームが存在しないときは 404（友だちメタデータに何も書かない）。
- マージするのは、そのフォームの `fields` に定義された `name` を文字列にしたもの（`String(name)`。画面が送るキーと同じ形で、保存済みの数値の名前 `123` は `"123"`）と一致するキーだけ。それ以外のキーは捨てる。2 ページ版の画面が送るのは 1 ページ目の項目（`fields` の一部）だけなので、画面の動作は変わらない。
- `showIf` が効くフォームには webhook が無いので 2 ページ版になりえず、途中保存は受け付けない。相談フォームの回答に途中保存が混じることはない。

**保存時の検査（`POST /api/forms`・`PUT /api/forms/:id`）**

`fields` のどれかに `showIf` があるときだけ、次の場合を 400 で断る。webhook・ウェビナー CTA 以外の項目は、実行時の判定（上の条件 4）と同じ関数で調べる:

- webhook との併用、ウェビナー CTA が使っているフォームへの追加（上の「書き込み時の拒否」）
- `name` が空でない文字列でない項目がある（`name` の無い項目・空文字・数値など。画面でもサーバでも項目を区別できないため）
- `name` の重複
- `type` が SDK の `FormField.type`（`text`・`email`・`tel`・`number`・`textarea`・`select`・`radio`・`checkbox`・`date`）のどれでもない（`hidden`・未指定・文字列以外など。画面で答えられない欄になるため）
- `name` に制御文字（U+0000〜U+001F、U+007F）が入っている（HTML が改行などを書き換えるため、画面で項目を見つけられなくなる）
- `name` が `__proto__`・`constructor`・`prototype`（オブジェクトの予約キーと衝突するため）、または `_skipWebhook`・`_webhookVerified`・`_webhookResult`（送信時にサーバが消す・上書きする内部用のキーで、画面で答えても保存されないため）
- 選択肢（`options`）か `showIf.in` の値に、LF 以外の制御文字（U+0000〜U+0009、U+000B〜U+001F、U+007F。CR を含む）が入っている（判定では CR を LF にそろえるが、保存時に早めに知らせる）
- radio・select・checkbox の `options` が、空白だけでない文字列を 1 つ以上持つ配列になっていない（`options` が無い・空配列 `[]`・空白だけの選択肢・文字列でない選択肢。必須かどうかは問わない。選べる選択肢が無い欄や、空白の回答は「未回答」と区別できないため）
- `name` が `x_username` の項目の type が `text` でない
- `showIf` の形が壊れている（`field` が文字列でない・`in` が文字列の配列でない）
- 存在しない項目を指す
- 自分自身を指す
- 循環している

`showIf` が 1 つも無い `fields` は従来どおり検査しない。検査を通らない定義が DB にあっても（旧 worker で保存した、DB を直接書き換えたなど）、実行時の判定で `showIf` は効かない（上の条件 4）。

**互換性**

`showIf` が効かないフォーム（`showIf` の無いフォーム、webhook かウェビナー CTA がある `showIf` のフォーム、検査を通らない `showIf` のフォーム）で、`showIf` 対応前（9c089f1）と**同じもの**:

- LIFF 画面の描画（HTML。`name` の無い項目などの旧データ、引用符を含む値の書き方 `escapeHtml` も含めて 9c089f1 と同じ。9c089f1 の画面で作った HTML と比べるテストで確かめている）
- LIFF 画面が送る JSON（`formVersion` は付けない）
- submit の必須検査と保存（何も捨てない）、`PUT /api/forms/:id`（無条件の更新。409 は無い）、管理者向けの GET

**変わるもの**（`showIf` の無いフォームにも及ぶ）:

- 公開 GET（`GET /api/forms/:id`）の応答に `showIfEnabled`（このときは `false`）と `formVersion` が増える。古い画面は無視する。
- 途中保存（`POST /api/forms/:id/partial`）は、2 ページ版のフォーム（`x_username` の項目と webhook がある）だけが受け付ける。それ以外は 400、存在しないフォームは 404。2 ページ版でも、そのフォームの `fields` に無いキーは捨てる。LIFF 画面が送るのは 2 ページ版の 1 ページ目の項目だけなので、画面からの動作は変わらない（外部から直接呼んでいた使い方は変わる）。
- 途中保存の対象外で断るときだけ、400 の応答に専用のコード `code: "PARTIAL_NOT_AVAILABLE"` を付ける（それ以外の 400・404・401 などの形は従来どおり）。
- 2 ページ版の画面は、このコードの 400 を受けたとき（開いた後に webhook が外された、など）だけ、2 ページ目へ進まずに 1 ページ目に留まり、「フォームが更新されました。開き直してください」と出す（入力は画面に残る）。500 などの一時的な失敗、コードの無い 400 やほかの非 2xx、JSON でない応答、通信そのものの失敗は、従来どおり 2 ページ目へ進む（最終送信で回答を記録できる）。成功したときの動作と送る JSON は従来どおり。
- `PUT /api/webinars/:id/ctas` は、`showIf` を持つフォームを CTA に指定すると 400（`form_uses_show_if`）。

**DB の変更（migration 073）**

- 公開 GET と submit がウェビナー CTA の有無を調べるため、D1 の `webinar_ctas.form_id` に索引を足した（`packages/db/migrations/073_webinar_ctas_form_index.sql`。`CREATE INDEX IF NOT EXISTS` だけの追加で、既存データは変えない。`bootstrap.sql` も再生成済み）。
- この問い合わせが失敗すると GET・submit は 500 になる（判定できないまま `showIfEnabled: false` で返すことはしない）。submit は何も保存しない。
- 反映は、このリポジトリの更新の決まりに従う（[26-Manual-Update.md](26-Manual-Update.md)）。公式版は `npx create-line-harness@latest update` が migration を SQL 文単位で適用する（適用済みはスキップ）。独自フォークは、取り込んだ migration をステージングの D1 で確かめてから本番に適用する。`d1 execute --file ... || true` は使わない。新規環境は [21-Deployment.md](21-Deployment.md) の手順で `bootstrap.sql` から作る。

**デプロイの順序**

- `showIf` に対応していない旧 worker に `showIf` 付きの `fields` を入れると、`showIf` は無視される。旧画面では全分岐の項目が表示され、旧サーバは全分岐の必須項目を要求するため、送信できなくなることがある。
- 順序は、**migration 073 の適用と worker のデプロイを先に、`showIf` 付き `fields` の反映を後に**する。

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
