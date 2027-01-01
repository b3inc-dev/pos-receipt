# 標準のレシートに足す文（発送予定日・スタッフ一覧）

T さんの決定（連絡帳 #39・2027-01-01 15:51）への実装です。Shopify の標準の販売レシート（新しいレシートのエディタ）の下に、
「発送予定日」と「スタッフ一覧」を出します。**既定はオフ**です。

- 書いた日: 2027-01-01（日本時間）
- 「事実」は Shopify の型・ドキュメント・フォーラムで確かめた物。「未確認」は開発ストアで刷って確かめる物

## 1. なぜこの形か

| こと | 中身 | 区分 |
|---|---|---|
| カスタム Liquid | 新しいエディタのカスタム Liquid は `assign`・`capture`・`include`・`render` が使えない。営業日の計算・スタッフ名の重ね除けができない | 事実（ヘルプ「Custom Liquid blocks for printed receipts」） |
| 拡張のレシートのブロック | `pos.receipt-header.block.render`／`pos.receipt-footer.block.render` は、@shopify/ui-extensions 2026.10.3 の型で `@private`。shopify.dev の target の一覧に無い。フォーラム（2026-09-25・11-10）で「開発者のプレビューだけ」「`shopify app dev` がはじく」 | 事実 |
| 代わり | POS Receipt が注文のメタフィールドに **出す文そのもの** を書き、カスタム Liquid はそれを出すだけにする | この実装 |

## 2. 動き

1. 販売の会計が終わると、POS の裏の拡張（`pos.app.ready.data`・画面なし。`extensions/pos-smart-grid/src/ReceiptExtrasBackground.js`）が `transactioncomplete` を受け、`POST /api/receipt-extras/sync` を呼ぶ。店の設定がオフなら呼ばない（オンかどうかは 10 分覚える）
2. サーバー（`app/services/standardReceiptExtras.server.ts`）は注文を読み、計算（`standardReceiptExtras.ts`）して、注文のメタフィールドに書く
   - `pos.receipt_ship_estimate`（1 行の文）例:「発送予定日：2027年01月13日〜2027年01月18日頃」
   - `pos.receipt_staff_list`（1 行の文）例:「スタッフ：山田 / 佐藤」
3. 注文の更新の知らせ（orders/updated）でも同じ計算をし、今の値と違うときだけ書く・消す（会計のときに書けなかった分・返金が付いた注文）。POS の注文だけ。知らせのキューが遅れているときは遅れる
4. 販売レシートのフッターのカスタム Liquid に、管理画面「レシートのデザイン → 標準のレシートに足す文」の「貼る文」を貼る

```liquid
{% if order.metafields.pos.receipt_ship_estimate != blank %}<p>{{ order.metafields.pos.receipt_ship_estimate }}</p>{% endif %}
{% if order.metafields.pos.receipt_staff_list != blank %}<p>{{ order.metafields.pos.receipt_staff_list }}</p>{% endif %}
```

## 3. 決まり（今の Ciara の Liquid と同じ）

| 項目 | 決まり | 店の設定 |
|---|---|---|
| 発送予定日を出す注文 | 配送先（配送先の住所か配送の行）がある POS の注文。返金がある注文には出さない（返金が付いたら消す） | 出す／出さない |
| 数え方 | 注文日（店のタイムゾーン）の次の日から数え、土日と休みの日を除いて 4〜7 営業日あと | 営業日（1〜30）・休みの日（初めに 2026・2027 年の祝日） |
| 文言 | 「発送予定日：{from}〜{to}頃」（日付は「YYYY年MM月DD日」） | 文言 |
| スタッフ | 明細のプロパティ「スタッフ」「担当スタッフ」「販売スタッフ」「staff」「Staff」（大文字小文字は区別しない）を重ねずに「 / 」でつなぐ。無ければ POS のスタッフ（管理画面「スタッフ名」の登録名・登録が無ければ出さない） | 出す／出さない・前の文字・つなぎ・プロパティ名・POS のスタッフで補うか |

- POS のスタッフの名前は、read_users を使わないため Shopify から読めない。会計のときは POS にピン留めされたスタッフ、知らせのときは注文の `user_id` を、「スタッフ名」の登録で名前にする
- 祝日の一覧は内閣府の一覧から作った。今の Ciara の Liquid の一覧と同じかは **未確認**（T さんの控えと比べる）

## 4. 未確認（開発ストアで刷って確かめる）

1. **会計の直後に自動で刷られる 1 枚目に、メタフィールドの文が間に合うか**。書くまで 1〜3 秒。POS が 1 枚目を刷るときに注文のメタフィールドを取り直すかは分からない。刷り直しでは出る見込み
2. 新しいエディタのカスタム Liquid で `{% if %}` と `order.metafields.pos.…` がそのまま使えるか（`.value` が要るか）
3. `pos.app.ready.data` が API 2026-07 の POS Receipt で動くか（型は 2025.10 から入っている）
4. メタフィールドの定義が無くても Liquid で読めるか

間に合わない場合の控え: POS Receipt の販売レシート（Printing API）の「発送予定とお問い合わせ」ブロックと、「日時・注文番号・スタッフ」ブロック（明細のプロパティのスタッフを「 / 」でつなぐ）で刷る。紙が 2 枚になる。

## 5. 出し方

- ★ 注文に書く（メタフィールドの書き込み）ので HIGH RISK 扱い。main と本番は T さんの承認のあと
- サーバーを出したあと、拡張を出す（`shopify app deploy`・T さんの承認）。拡張が出るまでは、知らせの側だけで書く（遅れることがある）
- 出したあと、店の設定をオンにし、フッターに貼る文を入れ、配送の注文と店頭の注文を 1 件ずつ刷って確かめる
