# ARCHITECTURE — 構成とデータフロー

コードで確認した現行アーキテクチャです。推測は「未確認」とします。

## 1. ランタイム構成

| 層 | 技術 | 備考 |
|----|------|------|
| Backend | Node 20+, Express (`server.js`) + React Router 7 | `npm run start` |
| Admin UI | Polaris + embedded app (`app/routes/app.*`) | |
| API | `app/routes/api.*` | POS はセッショントークン認証（`posAuth.server`） |
| DB | PostgreSQL + Prisma | `prisma/schema.prisma` |
| POS Extension | UI Extension `api_version = "2026-07"`（Printing API） | `extensions/pos-smart-grid` |
| Shopify Admin API | `ApiVersion.April26`（`app/shopify.server.ts`。ロックの `@shopify/shopify-api` 12.3.0 に `April26 = '2026-04'` があることを確かめた） | Webhook TOML も `2026-04` |
| ジョブ | pg-boss | `orders/updated` 経由の売上サマリー更新キュー |

## 2. コンポーネント境界

### 2.1 Backend（Render）

- 精算プレビュー／作成、領収書、特殊返金、売上サマリー、設定 CRUD
- Shopify Admin GraphQL（注文検索、下書き完了、メタフィールド、履行）
- Prisma への永続化

### 2.2 POS Extension

- ホームタイル: 精算、領収書、特殊返金、商品券、売上サマリー
- 取引詳細メニュー: 領収書発行、特殊返金、商品券
- Backend URL はビルド時 `extensions/common/appUrl.js` の `APP_MODE`（public / inhouse）

### 2.3 Admin 埋め込み

- ロケーション／支払方法／精算・印字・領収書テンプレ／特殊返金／売上サマリー／プラン等の設定画面

### 2.4 GAS

- リポジトリ内に実行コードなし。ロジック移植の参照元（コメント・docs）

## 3. エンドツーエンドデータフロー（注文 → 精算レシート）

```
A. 店舗で販売／返金（Shopify POS または Admin）
      │  元データ: Shopify Order / Transaction / Refund
      │  保存先: Shopify
      ▼
B. （任意）orders/updated Webhook
      │  加工: 売上サマリー日次キャッシュ更新キュー
      │       + 返金計上ロケーション metafield 同期（pos.refund_aggregation_location_gid）
      │  保存先: SalesSummaryCache* / Order metafield
      ▼
C. POS「精算」→ GET/POST preview（buildSettlementPreview）
      │  取得: location_id × 当日 created∪updated∪cancelled（tag_not:settlement）
      │  加工: トランザクション日次集計・現金キャップ・VIP/割引按分・特殊返金反映
      │  保存: なし（プレビュー）。必要に応じ日次キャッシュ upsert
      │  表示: SettlementModal プレビュー
      ▼
D. POST /api/settlements/create
      │  実行時 printMode = shopify_printing（保存済み Location.printMode は無視）
      │  冪等: shopId:locationId:targetDate（旧 printMode 付きキーも検索。点検除く）
      │  ロック: SettlementOperationLock
      │  Shopify SETTLEMENT / INSPECTION 注文は作らない
      ▼
E. 印字
      └─ shopify.printing → GET /api/print/settlement/:id（保存済み表示内容・帳票版。用紙幅は機器）
      ▼
F. POST /api/settlements/print → status=printed（API 受付の記録。紙面完了ではない）
```

### 各段階の整理

| 段階 | 元データ | 加工 | 保存先 | 表示／出力先 |
|------|----------|------|--------|--------------|
| 販売注文 | POS/Admin 操作 | Shopify 標準 | Shopify Order | POS / Admin |
| 返金計上先 | Order + refund TX location + 設定 | `resolveRefundAggregationLocationGid` | `pos.refund_aggregation_location_gid` | 精算集計時に参照 |
| 精算プレビュー | Orders + SpecialRefundEvent +（任意）Gift Cards API | `aggregateGasStyleForOrders` 等 | なし／サマリーキャッシュ | POS 精算 UI |
| 精算確定 | プレビュー DTO | 永続化のみ（Shopify 精算注文なし） | `Settlement` | Done 画面 |
| 精算印字 | 保存済み Settlement（発行時の店名・金額・帳票版） | HTML + shopify.printing | `printedAt`（送信受付） | ペアリング済みプリンタ（用紙幅は機器設定） |
| 領収書 | Order totalPriceSet | テンプレ合成 + Printing API | `ReceiptIssue` | POS 完了画面 |

## 4. 領収書フロー（ギフトレシートではない）

```
注文選択（検索 or 取引詳細）
  → preview（テンプレ + 宛名/但し書き + 金額）
  → issue（ReceiptIssue + idempotencyKey）
  →（設定 ON 時）HTML `/api/print/receipt/:id` → shopify.printing
  → 履歴表示
```

- Shopify Gift Receipt 連携は未実装。領収書 HTML は `shopify.printing`。
- 旧 `receiptPrintMode` は出力に使わない。

## 5. 特殊返金フロー（要約）

```
注文検索（location 指定時は source_name:pos + retailLocation フィルタ）
  → イベント種選択 → SpecialRefundEvent 保存
  →（種別に応じ）Shopify 返金実行 shopifyRefundExecute
  → 精算プレビュー時に paymentSections / totals へ反映（設定フラグ依存）
```

## 6. モジュール配置

```
app/services/settlementEngine.server.ts     … 集計の中核（I/O）
app/services/settlementAggregatePure.server.ts … 集計純関数
app/services/settlementTaxPure.server.ts    … 税込逆算（印字・精算の主値）
app/services/settlementOrderGas.server.ts   … 印字経路からは未使用（既存注文は削除しない）
app/services/printUnification.server.ts     … 実行時 printMode 正規化・冪等キー
app/services/settlementSyncSettings.server.ts … 常に createOrder: false
app/services/settlementLock.server.ts       … 同時作成ロック
app/services/refundAggregation.server.ts   … 返金ロケーション解決
app/services/salesSummaryEngine.server.ts  … buildSettlementPreview 再利用
app/services/salesChannelEngine.server.ts  … 非 POS チャネル集計
app/services/printReceiptHtml.ts           … Printing 用 HTML
extensions/common/printApi.js              … shopify.printing ラッパ
app/routes/api.settlements.*               … 精算 API
app/routes/api.print.*                     … Printing HTML
app/routes/api.receipts.*                  … 領収書 API
app/routes/api.special-refunds.*           … 特殊返金 API
app/routes/webhooks.orders.updated.tsx     … キャッシュ・metafield
```

### 6.1 言葉の切り替え（日本語・英語）

T さんの決定（2026-12-27 8:12）: ボタンは作らず、管理画面はスタッフの言語（埋め込みの `locale`）、お客様に見える物はお店／お客様の言語で自動。

- 管理画面: 辞書 `app/i18n/ja.json`・`en.json`、関数 `app/utils/i18n.ts`（`createTranslator`・`resolveLocale`）、画面では `useI18n()`（`app/components/I18nProvider.tsx`）。新しいライブラリは使わない。
- 言語の決め方（全アプリ共通・とりまとめ 12/27）: ① 無い・空・読めない → ja ② ja・en 以外 → en ③ 辞書に無いキー → 日本語 ④ 差し込みは `{{name}}` ⑤ 一度分かった言語は画面を移っても保つ。管理画面では、埋め込みの URL の `locale` だけで決め、URL に無い画面の移動では前の画面の言語のまま（ブラウザの中だけで保つ）。App Bridge の `shopify.config.locale` では変えず、cookie にも書かない・読まない（App Bridge が既定の `en-US` を返すと日本語のスタッフが英語になるため。#193 見直し）。
- 日本語の表示は 1 文字も変えない。`app/utils/i18n.test.ts` で ja.json の中身を固定し、ja と en のキーがそろっていることを確かめる。
- 進め方: ① 仕組み（この節）→ ② 画面ごとに文を辞書に移す → ③ 英訳（Claude が訳し、とりまとめ側の Claude が見直す）。POS（POS UI extension の i18n）とテーマ（locales）は別の PR。

## 7. デプロイ

| 経路 | 内容 |
|------|------|
| Shopify 拡張・アプリ設定 | `npm run deploy:public` / `deploy:inhouse`（APP_MODE 切替 + `shopify app deploy`） |
| Backend | Render Build: `npm install && prisma generate && npm run build` / Pre-Deploy: migrate / Start: `npm run start` |
| DB | Prisma migrate（`scripts/render-migrate.mjs` 等） |
| GitHub → Render | docs 上は Auto-Deploy 言及あり。CI: `.github/workflows/ci.yml`（test/build + toml↔APP_MODE 対応） |

詳細: `docs/DEPLOY_PUBLIC_AND_INHOUSE.md`, `docs/RENDER_SETUP.md`

## 8. 認証

| クライアント | 方式 |
|--------------|------|
| Admin `/app/*` | Shopify embedded session |
| POS `/api/*` | POS session token → `authenticatePosRequestOrCorsError` |
| 公開売上サマリー | トークン URL + 任意パスワード（Shop カラム） |

## 9. 未確認

- CloudPRNT 実機が payload URL をどう認証するか（アプリ側のプリンタ認証実装は見当たらない）
- Render 以外の本番ホストの有無
- POS 内から直接呼ぶ Admin GraphQL（`shopify:admin/api/graphql.json`）が答える Admin API の版（Admin SDK と Webhook は 2026-04 にそろえた）
