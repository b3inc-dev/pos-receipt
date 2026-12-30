# BUSINESS_RULES — 現行業務ルール（コード確認済み）

本ファイルは **現行コードで確認できる仕様のみ** を記載します。要件書の希望仕様や古い調査メモと食い違う場合は、ここに書いたコード挙動を優先し、差分は `DECISIONS.md` に記録します。

根拠の中心: `app/services/settlementEngine.server.ts`, `refundAggregation.server.ts`, `settlementOrderGas.server.ts`, `api.settlements.create.tsx`, `api.orders.search.tsx`, `planFeatures.server.ts`。

---

## 1. 注文の取得範囲（精算・売上サマリー）

### 1.1 精算・売上サマリー（店舗日次の正）

精算プレビュー（売上サマリーも `buildSettlementPreview` を再利用）:

1. `location_id:{数値}` + ショップ TZ の当日 UTC 範囲で次を **union（注文 id 重複排除）**
   - `created_at` かつ `-status:cancelled` かつ `tag_not:settlement`
   - `updated_at` かつ `-status:cancelled` かつ `tag_not:settlement`
   - `updated_at` かつ `status:cancelled` かつ `tag_not:settlement`
2. **`source_name:pos` は付けない**（D1: GAS 同型。注文検索とは意図的に異なる）
3. **retailLocation による二次フィルタはメイン集計では行わない**
4. 結果が空のとき `processed_at` 当日のフォールバッククエリあり
5. タグに `settlement`（大小無視）がある注文は集計から除外

**境界の要約**: 精算の一次フィルタは **Shopify の `location_id` + 日付**。POS 端末ソースや retailLocation での再絞り込みはしない。返金の店舗帰属は別途 §5（解決 GID と精算ロケの数値 ID 照合）。

### 1.2 注文検索（領収書・特殊返金のピッカー）

- `locationId` 指定時は `location_id` **かつ** `source_name:pos`
- 返却前に retailLocation がそのロケーションのものに絞り込み

### 1.3 販売チャネル集計（`salesChannelEngine`）

- POS 系 `source_name` を除外して非 POS を扱う

---

## 2. orders（件数）と items（点数）

| 指標 | 意味（精算ヘッダ） |
|------|-------------------|
| `orderCount` | 当日の実効売上（現金キャップ後）−（計上対象の当日返金）が **> 0** の注文の件数（`saleOrderSet.size`） |
| `itemCount` | 実効売上 > 0 の注文の lineItems 数量合計 − 計上対象返金の `refundLineItems.quantity` |
| `refundCount`（ヘッダ） | 計上対象の返金活動があった **注文数**（`refundOrderSet.size`）。Refund オブジェクト数ではない |

支払方法セクション側の `refundCount` は **REFUND トランザクション件数**（`refundTx`）であり、ヘッダの注文数とは定義が異なる。

---

## 3. 決済方法別集計

1. 当日対象 TX: `tx.createdAt` が当日、または当日 refund オブジェクトにリンクする REFUND
2. `SALE` / `CAPTURE` → sale、`REFUND` → refund（計上ロケーション一致時のみ）
3. 集計バケットキーは「精算の数え方」の「支払方法の分け方」で決める。初めの値は `gasNormalizeGatewayLabel` で日本語ラベル化（現金・クレジット・QR・交通系 IC・商品券系・PayPal・それ以外）。「支払方法マスタで分ける」店は、当たったマスタの表示名がキー（当たらない取引は `gasNormalizeGatewayLabel`。`docs/SETTLEMENT_CALC_SETTINGS.md`）
4. 表示ラベルは `resolvePaymentSectionLabel`（`paymentMethodMatch.server.ts`）で `PaymentMethodMaster` を参照。raw / formatted / displayLabel のいずれかに一致すれば `displayLabel` に差し替え（英数字キーに限らない）
5. 現金は **cash cap**: `effectiveCashSale = min(生現金, max(0, 注文合計 − 非現金))`。現金の行は、決まった分け方では「現金」、マスタで分ける店では種類が現金のマスタの行
6. REFUND TX が無く refund オブジェクト金額のみある場合 → バケット `"未分類"` に加算

カスタム決済: マスタ未一致時は `formattedGateway` または raw gateway、それも無ければ未分類ラベル。初めの値（決まった分け方）では集計キー自体のハードコード日本語は残る（表示のみマスタ単一化）。「支払方法マスタで分ける」を選んだ店は、集計キーも表示もマスタの表示名に一本化される。

---

## 4. 割引・VIP

- 行の `discountAllocations` を走査
- 次の割当 → `vipPointsUsed`（精算の「ポイント利用額」）。見分け方は `app/utils/pointRedemptionRules.ts`、設定は「ポイント/会員施策設定」の「精算のポイント利用額に数える割引」（`loyalty_settings` の `pointRedemption*`）
  - `DiscountCodeApplication` で、コードが設定の頭のどれかで始まる（大文字化比較）。初めの値は `VIP-`（旧 VIP）と `SP-POINT-`（Shop Point のオンラインの顧客専用コード）
  - `DiscountCodeApplication` で、Shop Point の旧形式（`SP` ＋ 16 桁の 16 進）。初めの値は数える（設定で切れる）
  - コードの無い `ManualDiscountApplication` / `ScriptDiscountApplication` で、名前が設定の名前のどれかと一致（前後の空白を除き、半角英字の大小は区別しない）。初めの値は `Shop Point`（POS のカートの割引）。自動割引は同じ名前でも数えない
  - 保存していない店・保存値が壊れている店は初めの値で数える。「ポイント利用額を有効にする」「抽出元」の設定や前からの欄 `loyaltyUsageDiscountCodePrefixes` は精算では使わない
- それ以外の割当 → `discounts`
- いずれも `keepRatioToday = max(0, 実効売上 − 当日返金) / 実効売上` で按分し `Math.round`
- GraphQL で取る `totalDiscountsSet` は、この VIP/割引合計には **未使用**（取得していても集計式は allocations 経路）

ポイント系特殊返金の `originalPaymentMethod === "points"` 等の VIP 合成はコメント上「後続フェーズ」とあり、現行 `vipPointsUsed` は上記割引コード按分が正。

---

## 5. 返金の計上ロケーション

設定キー（精算設定）:

- `refundAggregationLocationMode`: `order_transaction`（既定）\| `refund_transaction_pos_location`
- `nonPosRefundFallbackMode`: `order_retail_location`（既定）\| `exclude`
- Location フラグ `nonPosRefundAttributionEnabled`（ショップ内最大 1 件想定）

解決順（`resolveRefundAggregationLocationGid`）:

1. モードが refund TX POS ロケーション優先かつ POS ロケーション取得可 → その GID
2. 返金 TX に POS ロケーションあり → retailLocation 優先、なければ返金 TX ロケーション
3. POS ロケーションなし（管理画面返金等）→ `nonPosRefundAttributionEnabled` 先があればそこ
4. なければ fallback: exclude なら null（精算に載せない）／さもなくば retailLocation

精算集計で使う計上先（`decideRefundAttributionForSettlement`）:

- 注文基準（`order_transaction`・既定）: 上の解決順の結果だけを使う。注文の metafield `pos.refund_aggregation_location_gid` は不一致のログ（`refundAttributionMismatchCount`）にだけ使う。別の店で登録した特殊返金が metafield を書き換えても、通常の返品の計上先は変わらない
- 返金基準（`refund_transaction_pos_location`）: 返金 1 件ずつに決める。店の付いた返金 TX はその TX の店。店の付かない返金（管理画面・外部・アプリの refundCreate）は metafield → 「POS 以外の返金の計上先」の店 →（「数えない」なら載せない）→ 販売店（`nonPosRefundCountLocationGid`）。同じ注文・同じ日に店の付いた返金があっても、店の付かない返金はこの順で数える（#119 見直し P2-B。前は店の付いた返金の店に引っぱられ、別の店のときはどの店にも載らなかった）。返金方法変更の `nativeRefundCountLocationGid`（D31）と同じ順
  - 別の店で売った注文の、この店での返金も拾う（`mergeCrossLocationRefundOrders`）。ただし **この店の注文取得（`location_id`）にすでに入っている注文は足さない**。足すと、売上を持った元の注文が返金だけの入力で上書きされ、その日の売上が消える（#11 の見直し P1-1。合成データで 9,000 円が −1,000 円）。元の注文は返金 TX ごとに店を見て数えるので、それで足りる

POS 端末で行ったのに店の付かない返金（POS の「注文のキャンセル」。返金 TX に `device` は付くが `location` が付かない）は、店の付いた POS の返金として扱い、元の決済（`parentTransaction`）の店 → 注文の販売店を入れてから数える（`fillPosDeviceRefundLocations`。精算・metafield の同期・返金方法変更の読み込みで同じ）。前は「POS 以外の返金」としてオンラインストア等で数え、販売店は売上だけ残った（2026-12-26 #303134446 岡崎店）。`device` も `location` も無い返金（管理画面・アプリの refundCreate）は上のとおり。精算の読み込み（`settlementOrders`）には `device` を足さず、POS の注文でロケーションの無い返金があるものだけ、1 注文ずつ別の問い合わせで `device` を読み足す（足すと 1 回の重さが上限 1000 を超えたため。2026-12-26 #187→#189 で戻した件）。読み足しに失敗した注文は前のとおり数える。

注文の metafield を書く処理（orders/updated の同期 `syncRefundAggregationMetafieldForOrder`）: 注文の一番新しい「店の付かない返金」が、このアプリの特殊返金で Shopify に作った返金（`SpecialRefundEvent.shopifyRefundId` が同じ・`shopifyRefundStatus=success`・純正の付け替えではない）なら、その特殊返金を登録した店を書く。それ以外は上の解決順（#119 見直し P2-A。前は特殊返金の登録で書いた店を、あとの orders/updated が販売店などで書き戻すおそれがあった）。

精算集計では、計上先が精算対象ロケーションと一致しない返金は **件数・金額とも加算しない**。  
照合は `locationGidMatches` で **数値ロケーション ID 同士**（GID / 数値 / 末尾パスの表記ゆれを吸収）。

---

## 6. キャンセル注文

- 当日 `updated_at` の **cancelled** 注文は union に含める
- キャンセル済みでは商品券ノート額面の観測（`observeVoucherFace`）を行わない
- POS キャンセルと Admin キャンセルの **起源区別ロジックは精算集計にない**（未確認／未実装）

---

## 7. 配送注文・送料

- 精算集計 GraphQL／合計に顧客注文の送料（`totalShippingSet` 等）を加算する処理は **ない**
- 精算用内部 line item は `requiresShipping: true`（履行して閉じる用途）。点検は `false`
- 配送注文を特別扱いする業務分岐は **コード上未確認（見当たらない）**

### 7.1 売上に含めない送料等の明細（`_lsi_fee`）

Location Stock の POS Lite 配送では、送料が注文の配送料でなく **商品の 1 行（カスタム売上）** で入る（b3inc-dev/location-stock-indicator#76）。明細の属性で見分ける（`app/services/nonSalesFeeLines.ts`）。名前（「送料」）では見分けない。

| 明細の属性 | 扱い |
|---|---|
| `_lsi_fee="1"` かつ `_lsi_fee_sales="0"` | **売上に含めない**（下の表） |
| `_lsi_fee="1"` かつ `_lsi_fee_sales` が `"0"` 以外・無し | 今までどおり普通の明細として数える |
| `_lsi_fee` が無い | 普通の明細 |

売上に含めない明細の扱い:

- **支払方法別の金額（paymentSections）はそのまま**（お客さまから受け取ったお金。現金の納金額と合わせるため）
- **総売上 `total` = 支払方法別の合計 − `nonSalesFeeTotal`**。純売上・消費税（`total` から逆算）も同じく外れる。売上サマリーの `actual` は精算の `netSales` なので同じく外れる（D2）
- `nonSalesFeeTotal` = 当日売った送料の行の金額（割引後。税抜価格の店は税込に直す。分けて払った注文は当日の支払の割合で按分）− 計上対象の当日返金に入った送料の行（`refundLineItems.subtotalSet`）。あとの日に送料だけ返金するとその日はマイナス（売上を減らさない）
- 点数 `itemCount` に数えない（返金の点数も引かない）。送料の行に配られた割引は「割引」「ポイント利用額」に数えない。`taxShopify` から送料の行の税を引く
- 精算画面（POS）・精算レシートの印字に「売上に含めない送料等」を出す（0 なら出さない）。保存済みの精算は DB に列が無いので、印字のとき「支払方法別の合計 − 総売上」で戻す（総売上 0 の日は 0）
- 領収書（プレビュー・発行）の金額は **受け取った全額のまま**（注文の合計。送料の行も含む。T 2026-11-23）
- 値は会計のときの設定（Location Stock 側）。あとから設定を変えても前の注文は変わらない
- 販売チャネル別集計（`salesChannelEngine`、POS 以外）・order_based の精算注文メタフィールドには未対応（POS Lite の配送は POS 注文なので精算側で外れる）

---

## 8. スタッフ名

- 注文詳細 API は lineItems の `staffMember` を読まない（`read_users` が要り、無い店では注文の取得ごと 500 になるため。`read_users` は足さない）。`staffMemberName` は今は空で返し、POS 詳細 UI の「販売: …」は出ない
- 帰属スタッフはアプリの記録（orders/create・orders/updated の `attributed_staffs`）から入れる形を #84 で別に進めている
- 精算集計・精算レシート文言・領収書金額計算には **未使用**
- 領収書の発行者（T さん決定・2026-11-23 4:20）: 「領収書を発行した人 1 人」で、販売担当（帰属スタッフ）とは別。POS `receiptApi.js` が `currentSession.staffMemberId`（ピン留め中のスタッフ。無ければ `userId`）を `staffMemberId` として送り、サーバーが数字だけにそろえて `ReceiptIssue.createdByStaffId` に保存する。名前は管理画面「スタッフ名」の登録（AppSetting `staff_display_names_v1`）があれば発行時に `createdBy` に残す。POS からの自由入力の名前は受けない。`staffMember` は `read_users` が要るので読まない
- 管理画面「領収書発行履歴」の「発行者」列は いまの登録名 → 発行時の名前 → `スタッフ ID n` → `—`（`app/utils/receiptIssuer.ts`）。印字に出すかは #69 のレイアウト編集で扱う

---

## 9. line item attributes / properties

- `customAttributes` は注文詳細で取得・シリアライズされる
- `OrderDetailSummary` は表示しない
- 精算集計は quantity と discountAllocations を使用。customAttributes は売上に含めない送料等の見分け（§7.1）だけに使う

---

## 10. 特殊返金の精算反映

記録の置き場所（D25）: 特殊返金・商品券調整は、店の設定（特殊返金設定「注文への記録」、初めはオフ）がオンなら注文メタフィールド `pos.adjustments` にも残す（`docs/ORDER_ADJUSTMENTS_METAFIELD.md`）。精算はいつもアプリの記録でその日・その店の有効な行を数え、注文の値が違えば書き直す。数える日は行の `countDate`（店のタイムゾーン）で、前からの行（`countDate` なし）は登録した日。商品券のお釣りは注文の日。直すときは「変更」（前の行を無効にして置き換えの行を足す。Shopify の返金はしない）。

`SpecialRefundEvent`（当日・同一ロケーション・status=active）を設定フラグに従い反映:

| eventType | 反映内容（概略） |
|-----------|------------------|
| `cash_refund` | 返金額を支払セクション／refundTotal 等へ（設定 `reflectCashRefundToSettlement`） |
| `receipt_cash_adjustment` | 記録だけ（Shopify では返金しない。T 決定 2026-11-23）。`undo`＝返金を取り消して売上に戻す（返金の合計と支払方法の行の返金から引く）、`extra`＝現金を売上に足す |
| `payment_method_override` | 実際の返金手段側へ寄せる（設定依存） |
| `voucher_change_adjustment` | `voucherChangeAmount` に加算（設定依存） |

反映後に税・net の再計算ロジックあり（エンジン後半）。

「POS 登録時に Shopify で実返金」の店でも、元の支払いが決済会社の支払い（Shopify Payments など）で、実際に返した手段が違う（例: カード払いを現金で返した）ときは Shopify では返金せず記録だけにする（`skipped`。D26）。Shopify Payments の返金は元のカードにしか戻らず、現金も渡すと二重に返すため。

Shopify 返金の状態（`shopifyRefundStatus`）による扱い:

| 状態 | 精算での扱い |
|------|--------------|
| `success` | Shopify の REFUND TX が正本。金額は足さず、元の手段から実際の手段へ振り替えるだけ |
| `pending` | Shopify 返金を実行したが成否が分からない（タイムアウト等で再試行待ち）。**上乗せも振替もせず、精算・点検・売上サマリーの日次を確定しない**（`SpecialRefundPendingError`、API は 409）。店の人は Shopify 管理画面で返金の有無を確かめてから、POS の特殊返金の登録の「Shopify 返金を確かめる」を押す（同じ冪等キーで API を呼び直す。サーバーは返金ノートの印を探し、無ければ同じキーの `refundCreate` を呼ぶので 2 回にならない）。POS の日別一覧には「返金未確認」のバッジが出る。**前からある登録（ID が `pos_sr_` で始まらない）** も同じボタンが出るが、こちらは `POST /api/special-refunds/:id/recheck` で Shopify の注文の返金を読み直すだけで、**返金は実行しない**（main のときの返金には冪等キーも印も無く、もう一度実行すると 2 回返金になりうるため）。印・「特殊返金」のノート・種別・金額が合う返金が 1 件だけなら `success`、無いか迷うときは店の人が候補から選ぶか「Shopify に返金はありません」（`failed`。この登録らしい返金があるときは受けない）を選ぶ。どちらも決める直前に Shopify を読み直す。無効化や登録し直しは、二重返金・二重計上になりうるので案内しない。反映の設定がオフの種別は止めない |
| `failed` / `skipped` / `none` | Shopify 返金は無い前提で、上の表どおりアプリの金額を足す |

**POS 純正の返金の付け替え（D27）**: 純正で返金した注文では、純正の返金を選んで金額はそのまま手段だけ付け替える（分割は何行でも・最後の行は残額）。登録は `refundSource=native`・`shopifyRefundStatus=success`・`shopifyRefundId`＝純正の返金なので、上の表の `success` のとおり元の手段から実際の手段へ移すだけ。数える日は純正で返金した日。Shopify では返金しない。返金の残りを超える登録は断る。登録の店は、その純正の返金を精算で数える店（「返品があった店で集計」の店では返品した店、「注文の店で集計」の店では販売店。D31）。

実際の返金手段（`cash_refund`・`payment_method_override`）は **支払方法マスタ（有効・「特殊返金で選べる」）からだけ選べる**（T 決定 2026-11-22）。POS の選択肢はマスタだけ（注文の決済手段や既定の候補は足さない）で、マスタが空・読めないときは登録できない。`POST /api/special-refunds` も新しい登録ではマスタの値（`rawGatewayPattern`、大文字小文字・空白の違いは同じ）以外を 400（`REFUND_METHOD_NOT_IN_MASTER`）で断る。同じ冪等キーの呼び直し（「Shopify 返金を確かめる」）は、あとでマスタを変えても止めない。元の支払手段は注文の決済手段のままでよい。

前からある登録で返金方法がマスタに無いとき（マスタから消した、上の決まりより前の登録）の精算の受け皿:

| 場面 | 精算での扱い |
|------|--------------|
| `cash_refund`・`payment_method_override` の返金方法がその日の支払方法の行に無く、マスタ（`enabled`）にも既定の名前（`cash` など）にも無い | 「未分類」の行に載せる（その日に Shopify の未分類の行があれば同じ行）。**合計・返金合計は変わらず、精算は確定できる**。POS の精算画面に警告、精算履歴に「未分類あり」のバッジを出す |
| 返金方法がマスタにあり、その日の行が無い | マスタの表示名で行を作る（前は手段のコードがそのまま行名になっていた） |
| `success` で元の支払方法の行がその日に無い | 二重に引かないよう付け替えはしない（前と同じ）。警告だけ出す |
| `receipt_cash_adjustment` の支払方法の行がその日に無い | 金額の扱いは前と同じ。警告だけ出す |

マスタに登録して「更新」すれば、次の集計から正しい行に入る。確定済みの精算の行は変わらない。

「マスタで分かる」の決め方は、登録と精算で違う（わざと）:

- 登録（POS・`POST /api/special-refunds`）: 有効で「特殊返金で選べる」のマスタだけ（値 `rawGatewayPattern` の一致）
- 精算の受け皿（`isKnownRefundMethod`）: 有効なマスタ全部（`rawGatewayPattern`・`formattedGatewayPattern`・表示名の一致、集計キーに寄せた名前でも）と既定の名前（`cash`・`shopify_payments`・`manual` など）。前の登録をなるべく正しい行に入れ、どこにも当たらないものだけを「未分類」にするため

精算履歴の「未分類あり」は、保存した `paymentSectionsJson` の「未分類」の行（金額が 0 でない）で出す。前の形（行の配列）と #22 の形（`{ format, snapshot, sections }`）のどちらも読む。

`pending` を止める理由: 数えると Shopify 側で返金ができていたとき二重（監査の合成データで 1,000 円が 2,000 円）、数えないとできていなかったとき抜ける。Shopify 側の返金ノートには `[POS_RECEIPT_EVENT:<イベントID>]` が入るが、精算の注文取得は返金ノートを読んでいないため、精算の中では成否を確かめていない。

**自動の確定（D23・T 2026-11-23 4:25）**: 最後に返金を試してから 5 分たっても `pending` の登録は、アプリが自動で Shopify の注文の返金を読み直して決める。**読むだけで、返金は作らない**。

| 登録 | Shopify に印 `[POS_RECEIPT_EVENT:<ID>]` の返金がある | 無い |
|------|------|------|
| `pos_sr_`（冪等キーあり） | `success`（その返金に紐づける） | `failed`（「自動確認: … Shopify にこの登録の返金はありません」） |
| 前から（`pos_sr_` 以外） | `success` | 「特殊返金」のノート・種別・金額が合う返金がちょうど 1 件なら `success`。それ以外は `pending` のまま（店の人が「Shopify 返金を確かめる」で選ぶ） |

- いつ: 精算プレビュー・点検・確定の集計の最初（その日・その店の登録）、POS の特殊返金の一覧を開いたとき（その注文の登録）、5 分ごとの見回り（`pos_sr_` の登録・全店。pg-boss。売上サマリーのキューが無効のときは動かない）。
- Shopify の注文を読めなかったときは `pending` のまま（次に回す）。
- 決めたあとは、POS で決めたときと同じく返金の計上ロケーションのメタフィールドを書き、売上サマリーの日次を作り直す（精算の集計の中から決めたときは、その集計の結果を使うので作り直さない）。
- 自動で `failed` にした登録（エラーが「自動確認:」で始まる）は、POS の「もう一度実行」で同じキー・同じ内容が送られたら `pending` に戻し、同じ冪等キーで Shopify の返金をやり直す（返金は 1 回だけ）。無効化済みの登録や、ほかの理由の `failed` はやり直さない。
- 環境変数: 自動の確定は**既定でオフ**。`SPECIAL_REFUND_AUTO_RESOLVE=1`（true / on）のときだけ動く（開発ストアで確かめてから T さんがオンにする）。`SPECIAL_REFUND_AUTO_RESOLVE_AFTER_MINUTES` で何分後に決めるかを変える（既定 5、2〜1440）。

### 付け替えの管理者の承認（設定でオンのときだけ）

特殊返金設定「管理者の承認」（`requireApprovalForPaymentMethodOverride`）は**初めはオフ**で、オフの店は今までどおり登録した時点で精算に入る。オンの店では、付け替え＝返金手段変更（`payment_method_override`）と現金返金（`cash_refund`）を承認待ち（`approvalStatus=pending`）で登録する。純正の返金の付け替え（#106）・返金の予約（#108）は、返した手段が現金だと現金返金になるので両方を対象にした（T の決定 2026-11-23 16:02）。レシート現金調整・商品券調整は対象外（`none`）。対象の金額・手段で絞る設定、承認できる人を絞る設定は無い（管理画面を開ける人ならだれでも承認できる）。

| 承認の状態 | 精算・点検・売上サマリー |
|------------|--------------------------|
| `none`（対象外・前からの登録）・`approved`（承認済み） | 上の表どおりに数える |
| `pending`（承認待ち） | 数えない。精算画面（POS）と点検に「承認待ちが N 件」の警告を出す。精算は確定できる |
| `rejected`（却下） | 数えない。警告も出さない |

- 承認・却下は管理画面「特殊返金・商品券調整 履歴」の行のボタンから（確認の窓のあと）。承認待ちのときだけ書き換える（二人が同時に押すと後の人は断る）。却下から承認には戻せない。決めたら登録日の売上サマリーのキャッシュを計算し直す。登録日の精算がもう確定していれば、確定した金額は変わらないので POS の精算で再確定する（D21）。
- Shopify には書かない。「POS 登録時に Shopify で実返金」の店は、登録した時点で今までどおり Shopify の返金を実行する。承認待ち・却下のあいだは、その返金は Shopify の返金の行（元の支払方法）に数えられたままで、付け替え（元の手段から実際の手段へ）だけをしない。記録のみの店は、承認待ち・却下のあいだその返金の金額は精算に入らない。
- 承認待ちでも Shopify 返金の成否が分からない（`shopifyRefundStatus=pending`）ものは、上の `pending` の決まりどおり精算の確定を止める（Shopify 側に返金がありうるため）。
- 決めた人は DB（`approvalDecidedBy`）にだけ残し、履歴の画面に決めた日時と一緒に出す（T の決定 2026-11-23 16:20）。このアプリは管理画面をオフラインのセッションで動かすので、ふつうは App Bridge のセッショントークンの `sub`（Shopify のユーザー ID）を `shopify_user:<ID>` で残し、画面には「ユーザー ID <ID>」と出す（名前を読むには `read_users` が要るので読まない）。オンラインのセッションなら名前（無ければメール）。どちらも取れないとき（埋め込みでない開き方など）は空のまま。注文に書く値（`pos.adjustments`）には入れない。
- 無効化（POS）は承認の状態に関係なくできる。

### 返金の予約（設定でオンのときだけ）

特殊返金設定「返金の予約」（`refundReservationEnabled`）は**初めはオフ**。オンの店では、POS 純正で返金する前に、返金する金額と実際に返す手段（分割可）を注文に予約できる。予約した日のうちにできた純正の返金で、返金額が予約の金額と同じときだけ、純正の返金の付け替え（金額固定・Shopify では返金しない）を自動で作る。違うとき・返金が複数の支払方法に分かれたときは作らずに「要確認」にし、返金タイルの一覧から付け替える。詳しくは `docs/REFUND_RESERVATION.md`（D29）。

### 10.1 会計やり直し（キャンセル・返金済み注文）

特殊返金設定の `enableOrderRedoDraft`（会計やり直しを使う）と `orderRedoMethod` で、POS の注文の詳細に出すボタンが決まる。対象はキャンセル・返金済みの注文だけ（`isOrderEligibleForRedoDraft`）。

| `orderRedoMethod` | POS に出るボタン |
|---|---|
| `both`（既定。値が無い昔の保存値もこれ） | 「カートに入れる」と「下書き注文を作成」 |
| `cart` | 「カートに入れる」だけ |
| `draft` | 「下書き注文を作成」だけ（昔の動き） |

- 下書き: `POST /api/orders/:id/redo-draft` が `draftOrderCreate`（決済はしない）。
- カートに入れる: `GET /api/orders/:id/redo-cart`（読み取りのみ）が中身を組み立て（`orderRedoCartPlan.ts`）、POS 拡張が Cart API（`shopify.cart`、`extensions/common/redoToCart.js`）で入れる。
  - 商品は今のバリアントで入れる。単価は書き換えられないので、元の割引と「今の値段 − 元の単価」の差を 1 個あたりの定額割引で入れ、割り切れない端数はカート全体の定額割引（「元の注文の割引（端数）」）にする。合計は元の注文の割引後の額に合う。
  - 今の値段のほうが安い商品は今の値段で入れて知らせる（値段を上げる手段が無い）。
  - 削除された商品は同じ名前・元の単価のカスタム商品（在庫は動かない）。
  - 同じバリアントの行は 1 行にまとめる（POS が同じ商品をまとめるため）。
  - カートに商品があるときは止める（`clearCart` は元に戻せないので使わない）。お客様を設定し、カート属性 `_pos_receipt_redo_from` に元の注文番号を付ける。
  - 拡張の `api_version` を 2026-10 以上に上げるときは、Cart API の書き込みが「POS が確認できないと reject」に変わるため、reject の扱いを見直す。

---

## 11. 商品券・レガシー Gift Card

- 会計の前に商品券の額面を入れる（D28・`docs/VOUCHER_CART_ENTRY.md`）: 商品券設定「会計の前に額面を入れる」（初めはオフ）の店だけ。注文の日のうち・その日の精算が確定する前に、後から登録したのと同じ商品券釣銭登録を 1 件作る（その注文に商品券調整が一度でもあれば作らない、額面が商品券で払った額より小さければ作らない）。手の登録も、同じ注文に有効な商品券調整があれば 2 つ目を断る（409）。

- ゲートウェイ正規化で商品券／釣有り／釣無しを分類
- 注文ノートの「商品券 N円」から額面観測（キャンセル除外）
- 精算の「商品券釣有り差額」＝自動判定（現金の預かり超過・注文メモの額面の大きい方、注文ごと）＋ POS「商品券調整」の手入力。管理画面「商品券設定」（`voucher_settings`）が効く（`voucherChangePure.server.ts`、DECISIONS D30）:
  - 商品券機能オフ・「精算に商品券おつりを反映する」オフ → 0
  - 自動判定オフ → 自動の分を数えない（現金は会計に必要な分だけに抑えるのはそのまま）
  - 手動調整オフ → 手入力を数えず、POS からの登録も 403（`VOUCHER_ADJUSTMENT_DISABLED`）。特殊返金設定「商品券調整を精算に反映」オフでも手入力を数えない
  - 「注文メモから額面を読み取る」・読取用正規表現（1 番目のかっこが金額。空なら `<言葉>\s*([0-9]+)\s*(?:円|えん)?`）・商品券とみなす言葉（初め「商品券」）
  - 判定優先順位: 同じ注文（同じ日・同じ店の精算の中）に自動と手入力の両方があれば片方だけ。手動優先（初め）は手入力の額、自動優先は自動の額
  - 版の無い設定（新しい画面でまだ保存していない店）は全部初めの値として読み、今までの式（自動＋手入力を両方足す・POS の登録は止めない）のまま。画面で一度保存すると `settingsVersion: 2` が付いて上の決まりが効く。main に入れた時点ではどの店の数も変わらず、店ごと（Ciara から）に切り替える
  - 判定優先順位で外した額は精算プレビューの `voucherChangeBreakdown` に出し、POS の精算画面にも行として出す
  - 読取用正規表現は 100 文字まで
  - 納金金額（現金）: 「納金金額から商品券の釣銭を引く」（初めオン・版のある設定だけ）なら、数えた釣銭のうち現金の上限でまだ引いていない分（注文ごとに 釣銭 − 現金の預かり超過）を `voucherChangeBreakdown.cashDepositDeduction` として出し、POS の納金金額から引く。支払方法別の現金・総売上は変えない
- `legacyGiftCardAggregationEnabled` が **true のときのみ** Gift Cards API 発行分を加算（**既定 OFF**。POS union に含まれる order は二重加算回避）。取得が途中で失敗したとき（GraphQL errors・ページ情報の欠け・例外）は途中までの額で続けず `UpstreamAggregationError` で止め、精算・売上サマリーを確定しない（注文の取得と同じ考え方）。主クエリが errors のときだけ、新しい順の全件走査で最初から数え直す

---

## 11.1 税・純売上（正と診断）

- **正（印字・精算プレビューの `tax` / `netSales`）**: 支払ネット合計を精算設定の `taxRatePercent`（既定 10）で税込逆算（`splitTaxInclusiveToNetAndTax`）
- **診断（`taxShopify`）**: 注文税 × keepRatio。印字・精算の主値には使わない
- 税・決済ラベルの全面再設計は別 workstream（本節は現行の正を固定するのみ）

---

## 12. 領収書表示ルール

- 金額: 注文 `totalPriceSet`
- 宛名・但し書き（既定「お買上品代として」）・再発行フラグ
- 再発行フラグの初めの値（T 2026-11-24）: POS で注文を選んだとき、同じショップにその注文の `ReceiptIssue` が 1 件でもあればオン（理由の 1 文を表示）、無ければオフ。店の人は手で外せる。外して発行したものは列を足さず「前に同じ注文の発行があるのに `isReissue=false`」として管理画面の発行履歴に「再発行を外して発行」と出す（発行者・発行日時は既存の列）。POS で前の発行を確かめられなかった（通信の失敗・10 秒で打ち切り）まま発行した分も同じ印になり、手で外したのか確かめられなかったのかは区別しない。お金の数字には関わらない
- ロケーション: 注文の `retailLocation`
- テンプレ: 有効な `ReceiptTemplate`
- 発行は DB 記録が主。プリンタ送信なし

---

## 13. 精算レシート表示

`buildSettlementReceiptText` は日本語固定ラベルで total / net / tax / 割引 / 返金 / 件数 / 点数 / 支払別を出力。精算設定の項目名カスタムは **このテキストビルダでは未使用**。

Shopify 精算注文ノート／metafields は印字経路では新規作成しない（`settlementOrderGas` は未使用）。

---

## 14. プラン依存（アプリ課金）

`planFeatures.server.ts`:

| 機能 | Lite | Pro+ |
|------|------|------|
| 精算・特殊返金・領収書 | 可 | 可 |
| 売上サマリー・入店数・予算 | 不可 | 可 |

無制限: `APP_DISTRIBUTION=inhouse` / `CUSTOM_APP_STORE_IDS` / 開発ストア / planCode `unlimited`。

**Shopify POS Pro / Light** プランを参照する分岐はコードに **見当たらない**（未確認＝依存なしと断定せず、検出なしと記載）。

---

## 15. 冪等・再実行

| 操作 | ルール |
|------|--------|
| 精算 create | `idempotencyKey = shopId:locationId:targetDate`（旧 printMode 付きキーも検索）。既存なら新規 Settlement を作らず、**集計し直さずに DB の確定値を返す**（応答 `confirmed: true`）。売上サマリーのキャッシュは書き換えない。Shopify 精算注文は作らない（D21・#22） |
| 精算 再確定 | create に `reconfirm: true`。集計し直し、数が同じなら何も変えない（`reconfirmed: false`）。変わっていれば新しい行を確定値にし、前の行は `superseded`（履歴に「再確定前」）。POS は「更新」で数が変わったと分かった日に「今の数で再確定する」を出す（D21） |
| 点検 | 冪等キー対象外。1 日に何回でも発行でき、発行ごとに Settlement を 1 行作り、その時点の金額・件数・支払方法別内訳を残す（T 決定 2026-11-22）。返金処理中の特殊返金があっても警告つきで出す（D21）。点検の行はその日の精算（確定）として扱わない（POS の月別一覧は点検の回数だけ出す。照合 CSV は除外） |
| 同時実行 | `SettlementOperationLock` |
| 領収書 | クライアント UUID `idempotencyKey` |
| 特殊返金 | POS が `idempotencyKey` を送る → 登録の ID は `pos_sr_<キー>`、Shopify の `refundCreate @idempotent` にも同じ ID。**移行期間はキー無しも受ける**（古い POS の拡張。`console.warn` を残し、main と同じく登録ごとに新しい ID を作り、その ID を Shopify の冪等キーに使う）。不正な形のキーは 400。出す順番は `DEPLOY_PUBLIC_AND_INHOUSE.md` §4.1 |
| 精算 recalculate | 確定前の日: プレビュー再計算＋任意の Shopify 同期（従来どおり）。**確定済みの日**（点検以外の Settlement が `completed` / `printed`）: `preview` は DB の確定値（`confirmed: true`）。比べるために 1 回集計し、違えば `changedSinceConfirm: true`・`changedFields`・`livePreview` を返す。Shopify の精算注文と Settlement 行は書き換えない（D21） |

---

## 16. タイムゾーン

日次境界は Shopify `shop.ianaTimezone`（フォールバック: 一般設定 defaultTimezone）で UTC 範囲に変換（`shopTimezone.server`）。

## 17. 精算の数え方（店ごとの設定）

売上を数える日・点数に数えない商品・返金の支払方法の変更・ギフトカードの返金・支払方法ごとの取引件数・マイナスの日の合計は、管理画面「精算の数え方」で店ごとに選ぶ。初めの値は上の 1〜16 の動きのまま。詳しくは [SETTLEMENT_CALC_SETTINGS.md](SETTLEMENT_CALC_SETTINGS.md)。

## 18. 売上サマリーに出す店と、数え終わっていない日（2026-11-24）

- **出す店は店舗設定だけで決める**（店ごとの「売上サマリーで集計する」＝ `Location.salesSummaryEnabled`）。売上サマリー設定の「出す店」（`visibleLocationIds`）はなくした（T さんのカード 2026-11-24）。前に保存した値は DB に残すが、POS の日次・期間・月の日別のどれも読まない。管理画面の売上サマリー（レポート）は前から絞らない。店舗の一覧に「売上サマリー: 出す／出さない」を出す。
- 店舗設定で売上サマリーをオンにした店は、当月 1 日〜昨日の保存の無い日を裏のキュー（pg-boss `pos-receipt-sales-summary-fill`）で数え始める。
- POS の期間（当月）は、保存の無い「店×日」をリクエストの中で数えるのを **決まった時間まで**（`SALES_SUMMARY_POS_PERIOD_TIME_BUDGET_MS`、初めは 20 秒）にし、残りは裏のキューに積んで、保存済みの分だけで先に返す。今日の分を先に数え、そのあと古い日から。POS は「まだ数え終わっていない日があります（店名 あと◯日分）」と出す（数えるのに失敗した日があるときは「数えられなかった日があります…消えないときは管理者に」）。「数え終わっていない」に数えるのは保存がまったく無い分だけで、保存がある今日の分は保存の数字で出して裏で数え直す（そのときは「今日の分は HH:MM 時点の数字の店があります」）。保存の無い分（店→チャネル）を先に、保存がある今日の分をあとに数える。裏のキューでは今日の分を先に数える。時間切れでも、ほかの読み込みが数えている途中の分は待って使う。キューが使えない（止めている・起きない・送るときに失敗した。同じ「店×日」がもう待っているだけなら使えるまま）ときは、今まで通り古い日から 1 回 48 個まで数え、時間で区切らない。数え方（精算プレビュー）は変えない。管理画面・公開リンクは今まで通り（時間の決まりなし）。
- 読み込みが違っても、数えている途中の同じ「店×日」には相乗りする（開き直しで同じ分を重ねて数えない）。画面が閉じられたリクエストは新しく数え始めない。
- 数えるのに失敗した「店×日」はログに出し（店の番号・日・理由）、10 分（`SALES_SUMMARY_COMPUTE_FAILURE_TTL_SECONDS`）は開くたびに数え直さない（裏で数え直す）。
- POS の日別は、日の数字が返ったら先に出し、当月の列はあとから埋める。
- キューを止めるときは `SALES_SUMMARY_FILL_QUEUE=0`（そのときは時間を超えた分は次に開いたときに数える）。

## 19. 打ち直しを元の日に数える（2026-12-13）

次の日に分割払いなどの支払方法を打ち直した（元の注文を返金して新しい注文で打ち直した）とき、管理画面「精算 → 打ち直しの日付」で、元の注文と新しい注文を「取引があった日 → 数える日」で登録する（`SettlementDateShift`。T さんのカード 2026-12-13「管理画面で訂正を登録する」）。

- 取引があった日の精算・売上サマリーからは、その注文のその日の決済・返金を外す（どのロケーションでも）。
- 数える日の精算・売上サマリーには、注文を売ったロケーション（`retailLocation`）にだけ、その注文の取引があった日の決済・返金を足す。数え方（支払方法の分け方・現金の上限・商品券の釣銭・点数・割引・税・売上を数える日）は今の集計がそのまま行う（`aggregateGasStyleForOrders` の注文ごとの日の判定だけを差し替える）。2 日の合計は変わらない。
- 登録の確かめ: 注文が見つかる・POS の注文（ロケーションがある）・取引があった日に成功した決済か返金がある・その日の決済と返金がすべて売ったロケーションのもの・アプリの調整（返金方法変更・商品券釣銭登録など）の有効な登録がない・同じ注文と同じ取引があった日の有効な登録がない・2 つの日は別の日で 31 日以内・どちらの日も店の今日まで（先の日は不可。2026-12-14）・1 回 10 件まで。1 件でもだめなら何も登録しない。重なりの確かめと登録は 1 つの取引（Serializable）で行い、DB でも同じ注文・同じ取引があった日の有効な行は 1 つだけ（部分一意インデックス、migration 20261214090000）。
- 登録・取り消しのあと、2 つの日の売上サマリーの日次を数え直す。精算を確定済みの日は数が変わらないので、POS の精算画面でその日を開き「更新」→「今の数で再確定する」で確定し直す（15 章）。画面にその日を出す。売上サマリーの数え直しに失敗した日も画面に出す（売上サマリーで再読み込みすれば直る）。一覧には、確定済みの精算がいちばん新しくても登録・取り消しより前の日を「再確定がまだ」として出す（両方の日）。再確定で数が変わらなかったときは精算の行が新しくならないので、POS の「更新」または再確定で数が同じと確かめた時刻（`Settlement.reconfirmCheckedAt`、migration 20261214120000）でも印を消す。
- 数えないもの: 旧ギフトカードの発行（精算設定「旧ギフトカード集計」）と「精算の数え方」のギフトカードの返金は、注文ではなくその日の取得で数えるので日は移らない。精算レシートの最初と最後の取引の時刻は、その日の取引のうち日を移さないものだけで出す（移した取引の時刻は入れない）。
- 注文への記録: 「打ち直しの日付」の画面の専用のスイッチ「注文への記録」（初めはオフ・自社用のアプリだけ）がオンの店では、登録・取り消しのたびに注文メタフィールド `pos.settlement_date_shifts` にその注文の登録を書く（ciara-system などが同じ日に数えるため。[SETTLEMENT_DATE_SHIFT_METAFIELD.md](SETTLEMENT_DATE_SHIFT_METAFIELD.md)）。書けなくても登録は取り消さない。オフの間の登録や書けなかった登録は、画面の「まだ書いていない注文を書く」で書く。
