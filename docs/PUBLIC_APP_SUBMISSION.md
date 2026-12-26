# 公開アプリ（POS Receipt）申請の準備メモ

T さんの決定（2026-12-20 22:18 / 12/26 11:25）: POS Receipt は 2 番目の公開申請で、**2027/1/10 に申請できる状態**にする。
このメモは申請画面（Partner Dashboard / Dev Dashboard の App Store listing・Protected customer data・Pricing）に入れる下書きと、残っていることをまとめたものです。
**申請の送信・Dashboard の操作・料金の決定は T さんが行います。** ここに書いた値は、コード（main 87c478b 時点）で確かめたものだけです。確かめられないことは「未確認」と書きます。

---

## 1. いまの状態（コードで確かめたこと）

| 項目 | 状態 | 根拠 |
|---|---|---|
| 公開用の設定ファイル | あり（`POS Receipt`, client_id 5c09…） | `shopify.app.public.toml` |
| スコープ | `read_orders, read_locations, read_gift_cards, read_products, write_draft_orders, write_orders` | 同上 |
| 必須の Webhook（GDPR） | 3 つとも受け口あり。`customers/data_request` は記録を集計してログ、`customers/redact` は宛名・メモを消す、`shop/redact` は店のデータを消す | `app/routes/webhooks.compliance.tsx` |
| アンインストール | セッションを消す | `app/routes/webhooks.app.uninstalled.tsx` |
| 料金（Billing API） | Lite $100/月・Pro $200/月（30 日ごと・USD）。無料期間なし | `app/utils/planFeatures.server.ts`, `app/routes/app.plan.tsx` |
| 追加ロケーションの従量（$20） | **未実装**（`EXTRA_LOCATION_USAGE_BILLING_ENABLED = false`）。掲載文・料金表に書かない | 同上 |
| ロケーション数の上限 | 目安のみ（Lite 3・Pro 10）。アプリ側で止めていない | 同上 |
| 保護された顧客データが無い店 | 名前・メールを読まない版のクエリに切り替える | `app/services/orderDetail.server.ts`, `app/routes/api.orders.search.tsx` |
| プライバシーポリシー URL | 一般設定 `privacyPolicyUrl` または env `PRIVACY_POLICY_URL`。**公開用の値は未設定（未確認）** | `app/utils/appSettings.server.ts` |
| 公開用 Render `pos-receipt` | いまは止めてある（suspended）。出口は Render オレゴン | Render |
| IP 許可リスト（公開用） | まだポリシー無し。締め 2027/1/15 | 連絡帳 12/25 14:05 |

---

## 2. 掲載文の下書き

> 日本の店舗向けの言葉で書いています。英語版は 2.2。名前・言い回しは T さんの言葉のルール（ロケーション・キャンセル・釣銭 など）に合わせています。

### 2.1 日本語

- **アプリ名**: POS Receipt
- **ひとこと（タグライン）**: Shopify POS の精算・領収書・売上サマリーを、日本の店舗の運用どおりに。
- **紹介文**:
  Shopify POS で売った日の締めを、日本の店舗のやり方で行えるアプリです。POS のタイルから精算・点検レシートを出し、領収書の発行・再発行、返金方法変更や商品券釣銭登録の記録まで、レジの前で完結します。管理画面では、レシートのレイアウトをプレビューを見ながら直せます。Pro プランでは、ロケーションごと・期間ごとの売上サマリー、入店数、予算との比較も見られます。
- **主な機能**（箇条書き 3〜5 個）:
  1. 精算・点検レシート: 支払方法ごとの合計、返金、商品券、釣銭をロケーションごとに集計して印字
  2. 領収書: POS から宛名・但し書きを入れて発行。再発行には「再発行」の印
  3. 返金方法変更・商品券釣銭登録: POS の返金と違う方法で返したとき・商品券のお釣りを記録し、精算に反映
  4. レシートのレイアウト編集: 精算・点検・領収書・販売レシートを管理画面でプレビューしながら編集
  5. 売上サマリー（Pro）: 日別・期間別の売上、入店数、予算との比較をロケーションごとに表示

### 2.2 English（下書き。T さんの確認待ち）

- **App name**: POS Receipt
- **Tagline**: Daily settlement, receipts and sales summaries for Shopify POS stores in Japan.
- **Introduction**:
  POS Receipt brings Japanese in-store closing routines to Shopify POS. Print settlement and check reports from a POS tile, issue and reissue receipts with recipient and description, and record refund-method changes and gift-voucher change so they flow into the day's settlement. Edit every receipt layout in the admin with a live preview. On the Pro plan, see sales by location and period, footfall, and budget comparison.
- **Key features**:
  1. Settlement and check reports per location (payment methods, refunds, vouchers, cash change)
  2. Receipts issued from POS, with reissue marking
  3. Refund-method change and voucher-change records reflected in settlement
  4. Receipt layout editor with live preview
  5. Sales summary, footfall and budget comparison (Pro)

---

## 3. 料金プラン（申請画面の Pricing）

| プラン | 月額 | 入っている機能 | 目安 |
|---|---|---|---|
| Lite | $100 / 30 日 | 精算・点検レシート、返金方法変更・商品券釣銭登録、領収書発行・再発行、販売レシート印字、販売レシートのレイアウト編集 | 3 ロケーション |
| Pro | $200 / 30 日 | Lite のすべて + 売上サマリー（日次・期間）、入店数報告、予算管理・CSV 取り込み | 10 ロケーション |

- 追加ロケーション $20/月は**まだ請求していない**ので、掲載しない（実装したら足す）。
- 無料期間: いまは 0 日。付けるかは T さんの決定（下の 7 章）。
- 開発ストア・`CUSTOM_APP_STORE_IDS` の店は全機能を無料で使える。開発ストアは #185 のあと、プランを選べて必ずテスト課金（請求なし）になる（審査の店で課金の流れを見せるため）。
- 課金の承認から戻ったときに有効な契約を確かめてからプランを保存する（#185）。承認しなかったときはプランが変わらない。

---

## 4. 保護された顧客データ（Protected customer data）の答え

**Level 1（Order）**: 必要。精算・点検・売上サマリーは注文・取引・返金を数えるため。領収書は注文から作るため。

**Level 2（項目）**: コードで読んでいるのは次のとおり。どれも「その注文の画面・紙に出すため」だけに読み、アプリの DB に写して残すのは店員が入れた宛名だけ。

| 項目 | どこで読むか | 何に使うか | 残すか |
|---|---|---|---|
| 名前（`customer.displayName`） | POS の注文一覧・注文詳細 | 店員が注文を見分ける | 残さない |
| メール（`customer.email`） | POS の注文詳細 | 注文詳細の表示 | 残さない |
| 住所・電話（`shippingAddress`） | 販売レシートのレイアウト（配送のある注文だけ） | 配送先をレシートに印字 | 残さない（印字した紙面の控えに含まれることがある → 下） |

- 領収書の宛名・但し書きは店員が入力したもの。発行の控え（`ReceiptIssue`、紙面の HTML を含む）に残る。`customers/redact` で列と紙面の両方から消す。
- 特殊返金のメモは `customers/redact` で `[redacted]` にする。`shop/redact` で店のデータを消す。
- 許可が無い店では名前・メールを読まない版に切り替わり、配送先は読めなければ出さない（印字は止めない）。

**Data protection details に書くこと（下書き）**
- Purpose: Order data is used only to calculate daily settlement and sales summaries and to print receipts for the merchant's own stores.
- Retention: Receipt records (recipient name typed by staff) are kept while the app is installed; removed on `customers/redact` and `shop/redact`. Customer name/email/address are read at display time and not stored.
- Encryption: 未確認（Render Postgres の保存時暗号化・通信の TLS を T さんに確認してから書く）
- Staff access / incident response: 未確認（社内の決まりを T さんに確認）

---

## 5. 審査の動画の台本（3〜5 分・音声は英語、画面は日本語でよい）

1. インストール: 開発ストアで「インストール」→ 権限の画面 → アプリのホーム
2. 料金: 「プラン」→ Lite を選ぶ → Shopify の承認画面（テスト課金）→ 戻る
   - #185 が入れば、開発ストアでもプランのボタンが出て、テスト課金になる。**未確認**: 公開用サーバーで開発ストアの「選ぶ → 承認 → 戻る → 現在のプラン」を試すまで、この手順は未確認（承認の直後に契約が ACTIVE になっているか）。
3. 初期設定: 一般設定（プライバシーポリシー URL）、支払方法マスタ、ロケーションの設定
4. POS の準備: 販売チャネル → Point of Sale → アプリのタイルを追加
5. 売る: POS で現金とカードで 2 件売る → 1 件を返品
6. 返金方法変更: 返品をカード→現金に変えて登録 → 履歴に出る
7. 領収書: 注文を選んで宛名・但し書き → 発行 → 再発行で「再発行」の印
8. 精算: POS の精算タイル → 点検レシート → 精算 → 印字（プリンターが無ければプレビュー）
9. レイアウト: 管理画面のレシートのレイアウト → 1 項目変える → プレビューが変わる
10. Pro: プランを Pro に → 売上サマリー（日別・期間）
11. アンインストール（任意）

---

## 6. スクリーンショット（1600×900、3〜6 枚）

1. POS のタイル一覧（精算・領収書・返金方法変更）
2. 精算レシート（印字プレビュー）
3. 領収書の発行画面（POS）
4. レシートのレイアウト編集（管理画面・プレビュー付き）
5. 売上サマリー（管理画面）
6. 返金方法変更・商品券釣銭登録の履歴

- 撮るのは開発ストアで。お客さまの名前・メールが写らないように、テスト用の名前にする。

---

## 7. T さんに決めてもらうこと

- 掲載の言語（日本語だけか、英語も出すか）と、英語版の言い回し
- 無料期間（0 日のままか、例: 14 日）
- プライバシーポリシー URL・サポート用のメール・会社名の表記
- アプリのアイコン（1200×1200）
- 公開用 Render を動かす時期（審査の前に起こす必要がある）
  - Network policies は、POS Receipt - Ciara と同じ Render オレゴン 74.220.48.0/24・74.220.56.0/24 で足りる見込み。Render の外へ出る IP は「同じ地域のすべてのサービスで共有」（[Render: Outbound IP addresses](https://render.com/docs/outbound-ip-addresses)）で、公開用 `pos-receipt` と `pos-receipt-ciara` は同じワークスペース・同じオレゴン。Ciara はこの 2 つで 12/25 14:05 から 403 0 件。
  - 念のため、起こす前に Render の `pos-receipt` → Connect → Outbound の表示が同じ 2 つかを見る（Render の読み取りでは取れない）
- 4 章の「未確認」（暗号化・社内のアクセスの決まり）

## 8. 残っている作業（コード側・待たずに進められるもの）

- 公開用の動作確認（開発ストアで Lite / Pro の出し分け、課金の戻り）
- スクリーンショット用の開発ストアのデータの用意
- 追加ロケーション従量（$20）は申請に入れない。入れるなら別 PR（HIGH RISK: billing）
