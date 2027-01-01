# DECISIONS — 設計判断・負債・未確認

コードと現行 docs から読み取れる判断・負債・未確認の一覧です。新規の仕様推測は含めません。

## 1. 確定している設計判断（コード上の意図）

| ID | 判断 | 根拠 |
|----|------|------|
| D1 | 精算の日次注文取得は GAS 同型（`location_id` + created∪updated∪cancelled）。`source_name:pos` と retailLocation 二次フィルタは付けない。注文検索ピッカーとは境界が異なる（BUSINESS_RULES §1） | `settlementEngine` `buildSettlementPreviewImpl` |
| D2 | 売上サマリー日次の基礎数値は精算プレビューと同一関数で差分ゼロ化 | `salesSummaryEngine.computeAndCacheDailySummary` → `buildSettlementPreview` |
| D3 | 実行時 printMode は常に `shopify_printing`。DB の旧値は読み取りのみ | `printUnification.server.ts` |
| D4 | 精算・点検で Shopify 精算注文を作らない（監査用任意作成も採用しない） | `settlementSyncSettings` + create |
| D5 | 精算の冪等キーは `shopId:locationId:targetDate`。旧 printMode 付きキーも検索。点検は除外 | create ルート |
| D6 | 返金の店舗帰属は設定可能な metafield / Location フラグで制御。注文基準モードの精算は metafield を計上先に使わない（不一致ログのみ）。返金基準モードだけ当日返金 TX → metafield → resolve | `refundAggregation.server.ts` / `decideRefundAttributionForSettlement` |
| D7 | ポイント利用額は割引の形で見分ける。コードの頭（初めの値 `VIP-`・`SP-POINT-`）、Shop Point 旧形式（`SP`＋16 進）、POS の手動割引の名前（初めの値 `Shop Point`）。「ポイント/会員施策設定」で変えられ、コードに固定しない。ciara-system（PR #979）と同じ初めの値。旧形式は POS Receipt だけが数える | `pointRedemptionRules.ts` + `aggregateGasStyleForOrders` |
| D8 | 公開／自社は別 toml・別 Render・APP_MODE。起動時に APP_DISTRIBUTION typo と既知 Render ホスト取り違えを拒否。deploy 後に APP_MODE を verify | `DEPLOY_PUBLIC_AND_INHOUSE.md` + `scripts/lib/deployGuard.mjs` + `server.js` |
| D9 | アプリ課金プラン（Lite/Pro）でサマリー系を制限。精算・領収書・特殊返金は全プラン | `planFeatures.server.ts` |
| D10 | 特殊返金の正本は Gift Card ではなく `SpecialRefundEvent` | schema + API + GAS_vs_APP 記載 |
| D11 | 追加ロケーション $20 従量は未実装。Billing は Lite/Pro 定額のみ。UI で課金済み表示にしない（`EXTRA_LOCATION_USAGE_BILLING_ENABLED=false`） | `app.plan.tsx` + `planFeatures.server.ts` |
| D12 | プライバシーポリシー URL は AppSetting `privacyPolicyUrl` 優先、なければ env `PRIVACY_POLICY_URL`。ダミー固定 URL なし | `privacyPolicyUrl.ts` + 一般設定 / ホーム |
| D13 | `customers/data_request` は注文紐づけの ReceiptIssue / SpecialRefundEvent を列挙し PII 本文なしでログ。`customers/redact` は recipientName と SpecialRefundEvent.note を対称 redact。新規 PII 永続化なし。webhook は 200 | `webhooks.compliance.tsx` |
| D14 | LIFF 会員証は、LINE ユーザー ID の顧客メタフィールドを決めた順で読む。既定は `line_crm.line_user_id`（LINE CRM＝Shop CRM for LINE の項目。line-crm の D-APP-14）→ `socialplus.line`（SocialPlus と、LINE CRM の互換の書き込み）。環境変数 `MEMBER_CARD_LINE_ID_METAFIELDS`（`<namespace>.<key>` をカンマ区切り、多くて 4 つ）で並べ替えられる。顧客の LINE ユーザー ID は「並べた順で最初に値が入っている項目」の値（LINE CRM の項目に値があれば、古い項目の別の ID では見つけない）。タグ `line:<id>` のファストパスはそのまま（タグで見つかった人も同じ決まりで確かめる）。全件スキャンは項目ごとに `metafields.<namespace>.<key>:*` を並べた順に行う。`socialplus.line` 以外は、定義の `adminFilterable` が FILTERABLE のときだけ全件を見る（絞り込みが効かない項目で全顧客を見ない。定義が無い・オフの項目は飛ばす。先の項目を定義の読み込み・検索のエラーで見られなかったら、後の項目で探さず `API_ERROR`。Throttled は定義の読み込みも検索もやり直し、使い切ったら `THROTTLED`）。`socialplus.line` は前と同じ | `app/utils/memberCardLineFields.ts` + `app/lib/customer.server.ts` + `app/lib/memberCardFieldFilter.server.ts` |
| D15 | 精算・印字の税／純売上の正は設定税率％による税込逆算。`taxShopify`（注文税×keepRatio）は診断用 | `settlementTaxPure` + preview DTO |
| D16 | レガシー Gift Card API 集計の既定は OFF（検証時のみ ON）。T が OFF に決めた（2026-11-22 時点の連絡帳 #39）。既定の変更（ON→OFF）は #13 で入る。本番の店は #16 を出す前に設定画面でチェックを外して保存する | `DEFAULT_SETTLEMENT_SETTINGS` |
| D17 | 印字は `shopify.printing` に一本化（#22・#53。§5）。旧 order_based / cloudprnt は使わない。紙幅は中立 `paperWidthMm`（`cloudprntPaperWidth` と同期） | `printApi.js` + `printPaperWidth.ts` + `printUnification.server.ts` |
| D18 | 特殊返金の Shopify 返金が `pending`（成否不明）のあいだは精算を確定しない。二重計上も抜けも出さないため | `assertNoPendingSpecialRefunds`（`specialRefundOverlayPure.server.ts`） |
| D19 | ~~精算注文（SETTLEMENT）を作るかは印字設定「精算注文を作成」で決める~~ → #22（印字の一本化）で精算注文はいつも作らない（`settlementSyncSettings` は常に `createOrder: false`）。D21 の「order_based は精算注文も直す」も同じく無くなった | `settlementSyncSettings.server.ts` |
| D20 | 前からある pending の特殊返金（ID が `pos_sr_` で始まらない）は、Shopify を読み直して決めるだけで返金を実行しない | `specialRefundLegacyRecheck.server.ts` / `api.special-refunds.$id.recheck.tsx` |
| D21 | 確定値を守る（T の決定 2026-11-22・Issue #20）。確定済みの日は、もう一度「確定」を押しても DB の Settlement の値を返し、Shopify の精算注文は書き換えない。再集計は比べるために集計し、数が変わっていれば `changedSinceConfirm` を返す。**再確定**（create の `reconfirm: true`、T の決定 2026-11-23 4:20）は今の数で確定し直し、前の行は `status=superseded`・冪等キーなしで履歴に残す（migration なし）。order_based は精算注文も新しい値に直す。点検は毎回その時点の金額を保存し、返金処理中（pending）の特殊返金があっても警告つきで出す（T の決定 2026-11-23 4:25。pending の分は数に入れず、売上サマリーのキャッシュも書かない）。精算の確定・再確定・再集計は pending で止める（D18） | `api.settlements.create.tsx` / `api.settlements.recalculate.tsx` / `api.settlements.preview.tsx` / `settlementConfirmedPure.server.ts` |
| D22 | 売上に含めない送料等（明細の `_lsi_fee="1"` かつ `_lsi_fee_sales="0"`。Location Stock #76）は、支払方法別の金額に残したまま総売上・純売上・税・点数・割引から外し、`nonSalesFeeTotal` として分けて出す。領収書の金額は受け取った全額のまま（T 2026-11-23）。見分けは明細の属性だけ（名前は見ない）。店ごとの切り替えは Location Stock の管理画面の設定が明細に残す値で決まり、POS Receipt 側に設定は足さない。Settlement に列は足さず、保存済みの印字は「支払方法別の合計 − 総売上」で戻す（BUSINESS_RULES §7.1） | `nonSalesFeeLines.ts` + `aggregateGasStyleForOrders` + `buildSettlementPreviewImpl` |
| D23 | 返金処理中（`pending`）のまま最後に試してから 5 分（`SPECIAL_REFUND_AUTO_RESOLVE_AFTER_MINUTES`・2〜1440）たった特殊返金は、アプリが自動で Shopify の注文の返金を **読むだけ** で決める（T 2026-11-23 4:25）。`pos_sr_` の登録は返金ノートの印 `[POS_RECEIPT_EVENT:<ID>]` があれば `success`、無ければ `failed`（返金は作られていない）。前からの登録は印か「特殊返金」のノート・種別・金額が合う 1 件だけなら `success`、それ以外は店の人が選ぶまで `pending`。refundCreate は呼ばないので返金は 2 回にならない。DB は active・pending・`updatedAt` が読んだときと同じ行だけ書き換える（POS の送り直しと重ならない）。呼ぶのは精算の集計の最初（その日・その店）、POS の特殊返金の一覧（その注文）、pg-boss の 5 分ごとの見回り（`pos_sr_` だけ・全店）。自動の確定は既定でオフで、`SPECIAL_REFUND_AUTO_RESOLVE=1` のときだけ動く。自動で `failed` にした登録は POS の同じキーの送り直しで `pending` に戻し、同じ冪等キーで返金し直す（T 2026-11-23）。番号はほかの積み上げ PR（D20・D21）と重なったら付け直す | `specialRefundAutoResolvePure.server.ts` / `specialRefundAutoResolveCore.server.ts` / `specialRefundAutoResolve.server.ts` / `specialRefundAutoResolveQueue.server.ts` |
| D24 | 特殊返金の「支払方法の付け替え」（返金手段変更）は、設定「管理者の承認」（`requireApprovalForPaymentMethodOverride`、**初めはオフ**）がオンの店だけ、付け替え（返金手段変更・現金返金）を承認待ちで登録する（T の決定 2026-11-22 16:29 UTC・要件 §0.3.2）。承認待ち・却下は精算・点検・売上サマリーに数えない（どちらも `buildSettlementPreview` を通るので同じ）。承認・却下は管理画面の特殊返金履歴から、Shopify には何も書かない。承認の状態は `status`（active/voided）と別の列 `approvalStatus` に持ち、決めた日時 `approvalReviewedAt`・決めた人 `approvalDecidedBy`（Shopify のユーザー ID か名前。取れなければ空。DB だけ）も残す（migration あり）。Ciara は T の 11/22 の判断どおりオフのまま（承認なしで今までどおり精算に入る） | `app/utils/specialRefundApproval.ts` / `specialRefundApproval.server.ts` / `settlementEngine.server.ts` |
| D25 | 特殊返金・商品券調整の記録は、注文メタフィールド `pos.adjustments`（JSON・行を足すだけ・名前空間 `pos`）にも残し、ciara-system はその値を同じ決まりで数える（T の決定 2026-11-23。ギフトカードは使わない）。DB の `SpecialRefundEvent` は履歴と「日・店 → 注文」の目次（D10 の「正本は SpecialRefundEvent」はここで置き換え）。注文に書くかは店ごとの設定（特殊返金設定「注文への記録」、初めはオフ）。pos-receipt の精算はいつもアプリの記録（DB）で数え、注文の値が違う・無い・読めないときはその場で書き直す（書けなければ警告）（T の決定 2026-11-23）。直すのは「変更」（前の行を無効＋置き換えの行）。数える日は `countDate`（前からの行は登録した日）。商品券のお釣りは注文の日で数える（T の決定 2026-11-23）。登録した人・わけ・メモは注文に入れない | `docs/ORDER_ADJUSTMENTS_METAFIELD.md`・`orderAdjustmentsPure.server.ts`・`settlementEngine.server.ts` |
| D26 | 特殊返金の「Shopify で実返金」で、返金先の元の支払いが決済会社の支払い（Shopify Payments、または `manualPaymentGateway=false`。現金は除く）なのに、実際に返した手段（`actualRefundMethod`、現金返金の種別は `cash`）がそれと違うときは、Shopify では返金せず記録だけにする（`shopifyRefundStatus=skipped`＋理由）。Shopify Payments の返金は元の支払い方法にしか戻らないため、カードにも戻って現金も渡す二重払いを防ぐ（T 2026-11-23 カード）。カードをカードで返す・現金やカスタム決済の支払いは今までどおり。番号は #93 の流れの D23〜D25 と重ねない | `processorRefundMismatchReason`（`shopifyRefundExecute.server.ts`） |
| D27 | **POS 純正の返金の付け替え**（T の決定 2026-11-23）: 純正で返金した注文は、特殊返金の登録で純正の返金を 1 件・支払方法 1 つずつ選び、金額は返金額のまま「実際に返した手段」だけ選ぶ。「分割」で 金額＋手段 の行を何行でも足せ、最後の行は残額が自動（合計は返金の残りと同じ）。登録は `refundSource=native`・`shopifyRefundStatus=success`・`shopifyRefundId`＝その純正の返金（gid）・`countDate`＝返金した日にする。設定に関係なく Shopify では返金しない。精算・売上サマリー・`pos.adjustments`（形は変えない）・ciara-system は success の行として元の手段→実際の手段へ移すだけ（返金の合計は変えない）。サーバーは残り（有効で却下されていない付け替えの合計を引いた額）を超える登録を 409 で断り、数えるところから作るまでを Serializable のトランザクションにする。「変更」では金額と数える日は変えられない（手段・メモだけ）。純正で返金した注文では、POS は手で金額を入れる「返金の手段を変える」を出さない（「レシートの現金を直す」だけ）。アプリが実行した返金（ノートの印）は純正の返金に数えない。「返金のしかた」の初めの値は「記録だけ」（`refundProcessingMode` を保存していない店。T のカード 2026-11-23。保存した店はその値のまま）。番号は #105 の D26 と重ねない | `nativeRefundReassignPure.server.ts`・`nativeRefundReassign.server.ts`・`POST/GET /api/special-refunds`（`nativeRefundId`・`nativeRefunds`）・POS `NativeRefundReassignForm.jsx` |
| D28 | **会計の前に商品券の額面を入れる**（T の決定 2026-11-23、カード）: 「商品券釣銭登録」タイルでカートの見えない項目 `_pos_receipt_voucher_face` に額面を入れ、会計後の画面（`pos.purchase.post.block.render`）か `orders/updated` の知らせで、後から登録したのと同じ商品券調整を自動で 1 件作る（行 id `pos_vc_cart_<注文>`、手の登録が先にあれば作らない、商品券の支払いが無ければ作らない）。後からの登録も残す。ホームのタイルは「返金方法変更」（副題「登録・履歴」）と「商品券釣銭登録」（副題「入力・履歴」）に分ける（T の決定 2026-11-23、カード。名前は T 2026-11-24）。番号はほかの積み上げ PR と重なったら付け直す | `docs/VOUCHER_CART_ENTRY.md`・`voucherCartEntry.server.ts`・`api.voucher-adjustments.from-cart.tsx`・POS `VoucherCartScreen.jsx`・`VoucherPostPurchaseBlock.jsx` |
| D29 | **返金の予約**（T の決定 2026-11-23、カード）: まだ純正で返金していない注文で、返金の前に「実際に返す手段」を予約する（`RefundReservation`、分割可・最後の行は残り、注文 1 件に使う前の予約は 1 つ、予約した日が終わると期限切れ）。予約のあとにできた、まだ付け替えていない最初の純正の返金に、`orders/updated` の知らせ（その注文に予約があるときだけ）か、POS で予約を開いたときに、D27 の付け替えを自動で作る（行 id `pos_rr_<予約>_<行>`）。返金が複数の支払方法に分かれた・予約の額が返金額より大きい・付け替えが止まったときは作らずに要確認。新しい webhook は足さない。追加の決定（T 2026-11-23 15:40 UTC）: 特殊返金設定「返金の予約」で店ごとにオン（初めはオフ）。予約に返金する金額を必ず入れ、純正の返金額と同じときだけ自動、違えば要確認。予約した日のうちの返金だけに当てる。番号はほかの積み上げ PR（#107 の D28）と重なったら付け直す | `docs/REFUND_RESERVATION.md`・`refundReservationPure.ts`・`refundReservation.server.ts`・`api.refund-reservations*.tsx`・POS `RefundReservationForm.jsx` |
| D30 | 管理画面「商品券設定」を精算の「商品券釣有り差額」に配線する（それまでは保存されるだけで何にも効いていなかった）。同じ注文に自動判定と POS 商品券調整の両方があれば判定優先順位の方だけを数え、差額の二重計上を防ぐ（突き合わせは同じ日・同じ店の精算の中だけ）。「注文メモから額面を読む」の初めの値を true にする（配線前の動き＝GAS と同じ）。版の無い保存値（まだ新しい画面で保存していない店）は全部初めの値・今までの式（両方足す）のままにし、画面で保存した店から効かせる（main は Ciara と公開用に同時に出るため、Ciara で先に確かめられるように）。「レシート表示に反映」「表示ラベル」は画面から外し、印字は精算印字レイアウトの「商品券釣有り差額行を含める」に一本化（印字は #22/#69/#83 で作り直し中のため）。差額の保存先（アプリ DB）は変えない | `voucherChangePure.server.ts` + `aggregateGasStyleForOrders` + `buildSettlementPreviewImpl` + `api.voucher-adjustments` |
| D31 | **返金方法変更を、純正の返金を数える店に付ける**（T 2026-11-24）: 純正の返金の返金方法変更は、POS から来た店（注文の販売店）ではなく、その返金を精算で数える店に付ける。精算の「返金の計上ロケーション」が「返品があった店で集計」（`refund_transaction_pos_location`）なら返金の取引の店（店が付かない返金は注文のメタフィールド `pos.refund_aggregation_location_gid` → 店舗設定の店 → 販売店）、「注文の店で集計」（初めの値）なら今までどおり販売店。返金の予約から作る分も同じ。POS の返金の一覧は、ほかの店舗で売ってこの店舗でその日に返品した注文も出す（バッジ「他店舗で販売」）。一覧の上に店舗名と「変更」を置き、ほかの店舗の一覧に切り替えられる（初めはログインしている店舗。POS Stock の「出庫元」と同じ形） | `nativeRefundReassignPure.server.ts`（`nativeRefundCountLocationGid`）・`nativeRefundReassign.server.ts`・`utils/ordersRefundedAtLocation.ts`・`api.orders.search.tsx`・POS `OrderDayListScreen.jsx`（`storeSwitch`） |
| D32 | **返金基準の店の付かない返金を、返金 1 件ずつ数える店に載せる**（#119 見直し P2-A・P2-B、「Shopify で返金する」をオンにする前の直し）: (A) orders/updated の metafield 同期は、注文の一番新しい店の付かない返金がこのアプリの特殊返金で作った返金なら、特殊返金を登録した店を書く（販売店などで書き戻さない）。(B) 返金基準の精算は、店の付かない返金を metafield → 計上先の店 → 販売店で 1 件ずつ決める（同じ日に別の店の店付きの返金があっても落とさない）。注文基準の数字・過去の日の数字は変わらない。返金基準で metafield が無い注文の店の付かない返金は、計上先の店があればその店に載る（前はどの店にも載らなかった）。返金基準・「数えない」・metafield 無しの注文で、同じ日に販売店で店付きの返金があったときの店の付かない返金は載らなくなる（前は販売店に一緒に載っていた。設定どおり） | `refundAggregationPure.server.ts`（`specialRefundLocationForLatestNonPosRefund`・`resolveNonPosRefundFallbackGid`）・`refundAggregation.server.ts`・`settlementAggregatePure.server.ts`（`nonPosRefundCountLocationGid`・`buildCrossLocationRefundOnlyOrder`） |
| D33 | **打ち直しを元の日に数える**（T の決定 2026-12-13、カード「管理画面で訂正を登録する」）: 確定した精算は集計し直さない（D21）ままにし、管理画面で「注文・取引があった日・数える日」を登録すると、精算の集計がその注文のその日の決済・返金を数える日に移す（取引があった日からは外し、数える日には販売ロケーションの精算にだけ足す）。確定済みの日は POS の「更新」→「今の数で再確定する」で確定し直す。「精算の数え方」の「売上を数える日」（店全体・この先ずっと）を変えずに 1 件ずつ直すため。POS からの登録は作らない（T の選択） | `settlementDateShiftPure.server.ts`・`settlementDateShift.server.ts`・`settlementEngine.server.ts`（`loadSettlementDateShiftPlan`）・`app.settlement-date-shifts.tsx`・migration `20261213030000_settlement_date_shift` |

## 2. 古い docs との差分（注意）

| ドキュメント | 記載 | 現行コード |
|--------------|------|------------|
| `LOCATION_AND_SOURCE_VERIFICATION.md` | 精算クエリに `source_name:pos`、retailLocation 二次フィルタ | 精算メインパスでは **どちらも無し**。注文検索には残存 |
| 同・売上サマリー節 | 独自 `shopifyQuery` + filter | 現状は `buildSettlementPreview` 再利用。旧 `fetchSummaryOrders` 等は削除済み |
| `GAS_vs_APP_IMPLEMENTATION_GAP.md` 一部「未対応」節 | タイムゾーンや特殊返金未反映など | 冒頭では対応済と更新済みだが、本文の「現在の実装」段落が古いまま残っている箇所あり。**挙動はコードを正** |
| `PROGRESS_SUMMARY.md` | 最終更新 2026-03-12 | その後の返金帰属・Shopify 返金実行等が追加されている |

## 3. 技術的負債・重複・混在

| 項目 | 内容 |
|------|------|
| 決済名称の二重系（軽減・選べる） | 初めの値の集計バケットキーは依然 `gasNormalizeGatewayLabel`（今の精算を変えないため）。表示は `resolvePaymentSectionLabel` で raw/formatted/displayLabel を単一マッチ（日本語キー含む）。「精算の数え方」の「支払方法マスタで分ける」を選んだ店は、集計キーをマスタの表示名にする（`paymentKeyMasterPure.server.ts`）。決まった分け方では `paidy` が「id」を含んで電子マネーになるなど、文字の含み方での誤った分け方が残る |
| ロケーション ID 正規化の重複（軽減） | 同じ関数の写し 6 か所を `app/utils/locationGid.ts` にまとめた（`refundAggregationPure` は再公開）。各ルート・集計の `replace("gid://shopify/Location/", "")` などのその場の書き方はまだ残る（触る PR が多いので、そのファイルを直すときに寄せる） |
| 返金オーバーレイ死コード | `getRefundOverlayForDay` / `computeRefundsOnlyForDay` は定義・export されるが、プレビュー本体からの適用は無く、他ファイルからの import も見当たらない |
| 表示と集計の混在（軽減） | payment section の `gateway` は集計キーのまま。`label` はマスタ解決。マスタ未登録の日本語キーはキー＝表示のまま |
| 精算設定ラベル未使用 | UI で項目名を変えられても `buildSettlementReceiptText` は固定文言 |
| 点検 UI と実装 | 精算・点検とも Shopify 注文を作らない |
| customAttributes | 取得するが UI 非表示 |
| レガシー Gift Card | 既定 OFF（T が 2026-11-22 までに OFF に決定）。ON 時のみ API 加算。取得失敗時は精算を確定しない（以前は握りつぶして 0 円のまま続行していた） |
| 用紙幅キー | 中立 `paperWidthMm` を追加済み。レガシー `cloudprntPaperWidth` は同期エイリアスとして残置（フルリネームは未実施） |
| API バージョン（解消） | Admin SDK と Webhook TOML は `2026-04` にそろえ、テストで見張る。POS extension `2026-07` は別系列（docs/SHOPIFY.md §2） |
| Fulfillment / Draft complete | V2→旧 API、paymentPending→単純 complete のフォールバック（互換のための分岐） |

## 4. 安全性（金額・返金・件数）

| リスク | 現行の扱い |
|--------|------------|
| created∪updated の二重計上 | 注文 id で union |
| オーバーレイと本集計の二重 | オーバーレイ未適用のため現状は二重にならない（死コード） |
| Gift Card と注文の二重 | POS union に含まれる orderId はレガシー加算スキップ |
| 精算の再実行 | 冪等キーで Settlement 行の重複作成を防止。Shopify 精算注文は更新しない |
| 点検の再実行 | 何回でも発行してよい（T 決定 2026-11-22）。発行ごとに記録し、その時点の金額を残す。点検の行は精算の確定・月別一覧の精算済み・照合 CSV に数えない |
| 返金ロケーション不一致 | その精算から除外 → **他店計上漏れ／過少**のリスク（設定依存） |
| GraphQL エラー | リトライ／スロットルあり。同期失敗時 create は 500。キャッシュ失敗は精算成功を落とさない箇所あり |
| 過去データ | 履歴は Settlement スナップショット。再計算 API はプレビュー中心 |
| 領収書 | idempotencyKey。発行者は発行した人（POS のピン留め中スタッフ）の ID を createdByStaffId に保存 |

## 5. Printing API 一本化

- 精算・点検・領収書・販売レシートのアプリ独自印字は `shopify.printing` のみ
- 旧経路切替・CloudPRNT 残置・監査注文任意は採用しない（PR #1 初期方針を上書き）
- 精算・点検の再印刷は発行時の店舗表示名・帳票版を `paymentSectionsJson` envelope に保存する。用紙幅は機器都合でスナップショットに含めない
- 詳細: `docs/SETTLEMENT_PRINT_UNIFICATION.md` / `docs/PRINT_DEVICE_COMPAT.md`

## 6. 未確認事項リスト（横断）

1. mPOP / mC-Print3 の紙面確認（この環境では未実施。mPOP はユーザー報告）
2. CloudPRNT 実機経路は廃止（410）。紙幅設定キーのみ互換読み取り
3. Shopify POS Pro / Lite プラン差分はコードで未検出（アプリ Lite/Pro とは別）
4. 配送注文・送料を精算に含める／除外する業務ルールの正式決定（コード上は送料非集計）
5. POS キャンセルと Admin キャンセルを件数上どう区別すべきか（コード上区別なし）
6. ~~`ReceiptIssue.createdBy` を運用で埋めるか~~ → 決定（2026-11-23 4:20）: 領収書を発行した人 1 人を記録（販売担当とは別）
7. line item properties を精算／領収書に出す要件の有無
8. ギフトレシート（Shopify Gift Receipt）要件の有無（現行未実装）
9. ~~Admin API October25 と webhook 2026-04 の併用方針~~ → Admin も 2026-04 にそろえた。残る未確認: POS 内から直接呼ぶ Admin GraphQL が答える版
10. 死コード（refund overlay）削除の是非
11. ~~点検 DoneView 文言と order_based 同期のどちらを仕様とするか~~ → 点検・精算とも Shopify 注文を作らない（確定・#22）
12. 精算設定の表示項目名を印字テキストへ反映する要件の有無
13. `cloudprntPaperWidth` キー名の完全廃止タイミング（現状は `paperWidthMm` 同期）

## 7. 変更時の推奨確認観点（ドキュメント作業以外）

金額・件数に触れる実装変更時は少なくとも次を確認する:

- `aggregateGasStyleForOrders` の orderCount / itemCount / refundCount 定義
- 返金帰属ゲートとの整合
- 特殊返金イベント反映フラグ
- 売上サマリーが同一プレビューを読むこと
- 冪等キーとロック
- order_based / cloudprnt_direct の分岐

## 8. 開発ストアだけに出すもの（2026-11-22）

- **一般設定のデバッグ・診断の欄とシステム診断は開発ストアだけ**（T さんの決定 2026-11-22）: 一般設定の「デバッグモード」「診断パネルを有効にする」「詳細計算ログ」「プラン（表示用）」「有効機能 JSON（表示用）」、店舗設定とホームの「システム診断」の枠、高度な設定の「システム診断」ボタン、`/app/diagnostics` の画面は、Shopify の `shop.plan.partnerDevelopment` が true の店だけに出す。店の名前はコードに書かない。読めない・失敗したときは出さない（`/app/diagnostics` は 404。店と DB を読む前に止める）。開発ストアでない店から保存が来ても、一般設定のこの 5 つは保存済みの値のまま（`app/utils/devStore.server.ts`）。自社用（inhouse）や `CUSTOM_APP_STORE_IDS` は本番の Ciara も入るので、この判定には使わない。

## 9. 店ごとの運用は設定にする（2026-11-22）

- **Ciara の精算の数え方はコードに書かず、管理画面で選ぶ**（T さんの決定 2026-11-22）: ciara-system の精算と違う所のうち、Ciara の運用に合わせた動き（注文の日で売上を数える、ノベルティを点数から外す、特定の店で wespo の返金を現金に変更する、ギフトカードで払い出した返金を引く、取引件数から返金件数を引く、マイナスの合計を出す）は「精算の数え方」の設定にした。初めの値は今の動きなので、保存しない店は変わらない（[SETTLEMENT_CALC_SETTINGS.md](SETTLEMENT_CALC_SETTINGS.md)）。

## 10. POS 拡張で使える部品（2026-11-23）

- **POS の UI 拡張では `@shopify/ui-extensions` の point-of-sale にある部品だけを使う**。`s-select`・`s-option`・`s-checkbox` は POS に無く、エラーも出さずに何も描かれない。2843ee7（2026-03-10）から特殊返金の「返金種別」「元の支払手段」「実際の返金手段」「調整種別」が `s-select` で、選ぶ欄が出ないまま初めの値（現金返金・現金）で登録されていた。精算のロケーション選択（`s-select`）と領収書の「再発行として記録する」（`s-checkbox`）も同じく出ていなかった。
- 1 つを選ぶ欄は `extensions/pos-smart-grid/src/PosChoiceField.jsx` の `PosChoiceField`（`s-choice-list`）、オン・オフは `PosToggleField` を使う。精算のロケーションは年・月と同じくボタンで開く一覧にした。
- `scripts/lib/posExtensionComponents.test.mjs` が POS の拡張（target がすべて `pos.` の拡張と `extensions/common`）のソースを見て、POS に無い部品があると落ちる。部品の一覧は `@shopify/ui-extensions` 2025.10.x のもの。版を上げたら一覧を見直す（版が変わると試験が落ちて知らせる）。
- POS の実機ではまだ見ていない（選ぶ欄の見た目・押したときの動きは実機で確かめる）。

## 11. POS の読み込み中の表示（2026-11-24）

T さんの決定（決定カード「青い帯ひとつに揃える」と追加の指示）:

- 画面の読み込み中は、青い帯「読み込み中です。少しお待ちください。」だけを、見出しのすぐ下（上の固定の帯の直下）に出す。店の確認・一覧・中身など段階がいくつあっても見た目は 1 つで、途中で別の表示に切り替えない。
- 見出し・日付・下のボタンなどの枠は先に出し、押せないボタンは薄くする。ボタンの文字を「読込中..」「更新中..」に変えない。
- 「再読み込み」は読み込み中には出さない。失敗したとき、または 10 秒ほど待たされたときだけ帯の下に出す。
- 欄の中など一部だけの読み込みの文字は「読み込み中…」だけ（「精算の数を」「月一覧を」などの前置きを付けない）。
- 共通部品: `extensions/pos-smart-grid/src/LoadingNotice.jsx`（`LoadingNotice` / `LoadingPage`）、決まりは `extensions/common/loadingNotice.js`。見張り: `scripts/lib/loadingNotice.test.mjs`。
- 「印刷中…」「発行中…」など、押したボタンの処理中の表示はこの決まりの外（UI_RULES の「押してから終わるまで」）。

## 12. 予算と入店数を ciara-system と見せ合う（2026-11-24。Ciara のカスタムアプリだけ）

T さんの決定（予算は 11/23、入店数は 11/24 のカード）:

- **どちらも相手を読みにいくだけで、相手には書かない。** 公開アプリ（`APP_DISTRIBUTION=inhouse` でない）では、画面・定期の読み込み・読む口のどれも動かない。管理画面のスイッチは既定オフ。
- **読む先はサーバーの環境変数で決める。** `CIARA_SYSTEM_ORIGIN`（https だけ。管理画面からは変えられない。転送先へは行かない）。合言葉は `CIARA_BUDGET_SYNC_SECRET`（ciara-system の `POS_RECEIPT_BUDGET_SECRET` と同じ値）。ヘッダー `X-Cron-Secret` で送り、時間一定で比べる。`CIARA_SYSTEM_ORIGIN` が無いと、予算の取り込みも「サーバーの準備がまだです」で止まる（予算の数は消えない）。
- **予算**: 1 時間ごとに ciara-system の `/api/external/pos-receipt/budgets` を読み、今月と来月の日別予算を合わせる（`app/services/ciaraBudgetSync.server.ts`）。
- **入店数**（`app/services/ciaraVisitSync.server.ts`・`app/services/footfallWrite.server.ts`）:
  - 5 分ごとと、POS で売上サマリーを開いたとき（1 分に 1 回まで・待たせない）に、ciara-system の `/api/external/pos-receipt/visits` から今日を含めた前の 35 日を読む。
  - 読んだ数は別の表 `CiaraFootfallDaily` に写すだけ。**POS で入れた入店数（`FootfallReport`）は書き変えない。**
  - 売上サマリー（買上率も）に出す数は、店 × 日ごとに人があとから入れたほう。POS は `FootfallReport.enteredAt`、ciara-system は人が入れた時刻 `reportedAt`（CSV の取込などで入った数は時刻が空で、POS の数より古いとみなす）。同じ時刻なら ciara-system の数（ciara-system 側と同じ決まり）。
  - スイッチをオフにすると写しは使わず、POS で入れた数だけに戻る（日次の控えもその場で直す）。写しの表が変わった日は、前の数 → 新しい数を前回の結果とログに残す。
  - ciara-system は `/api/external/ciara/footfall` を読みにくる。渡すのは POS で入れた数（`FootfallReport`）だけで、写しは渡さない（行ったり来たりしない）。

## 13. 会員証の表を DB に残す（2026-12-29・T さんの決定・案 B）

- 会員証で LINE ユーザー ID から顧客を探す表は、前はサーバーのメモリだけにあり、出し直すと消えた。翌朝タグの無い人が来ると全件を読み直し（12/27 は 28 分・358 ページ）、売上サマリーの読み込みとぶつかった（`settlementOrders Throttled`）。
- 表を `MemberCardLineIndex` に残す。LINE ユーザー ID はそのまま残さず SHA-256 のハッシュにする。残るのは「ハッシュ → 顧客 GID」だけ。
- 出し直したあとは DB の表を読み、作ってから 24 時間以内なら変わった人だけ読み足す（表を DB に残さない呼び出しは今までどおり 6 時間）。毎日 4:00（日本時間）に、会員証を使っている店（自社用で LINE とのつなぎ込みが済んだ店と、表を残している店）の全件を見て作り直す。サーバーが動き出したら、DB に表が無い店はすぐ作り始める（1/1 は出し直し後の最初の全件読みが朝 9:09〜11:15 にかかり、その間 503 が 7 件。#199 見直し P2②）。DB に書くのは全件の表は毎回、読み足しは 30 分に 1 回まで。
- redact した顧客はサーバーのメモリと DB の行（redactedJson・30 日で捨てる）に覚えておき、redact の前に始まった表づくりが終わっても表に戻さない。DB に残すときは行に鍵をかけ（SELECT … FOR UPDATE）、読む・比べる・書くを 1 回の操作にする。エラー無しで 0 件の全件の表は、メモリの前の表も置きかえず、DB にも残さない。DB の行のほうが新しければ上書きしない。DB の読み込みに失敗したら次の問い合わせでもう一度読む。DB の行がまだ無い店の redact は、同じサーバーのメモリの記録だけで外す（今は 1 台なので足りる）。`customers/redact` では注文の宛名などを先に消し、会員証の表の消しに失敗したら 500 で送り直してもらう。
- 判断材料（未決定）: キーを店ごとの秘密つき HMAC にすると、DB だけが漏れたときの LINE ID との突き合わせを防げる。秘密の管理（環境変数）が要るので T さんの判断待ち。
- 後ろに項目がある項目（既定の `line_crm.line_user_id`）の表を初めて作るときは 3 秒だけ待ち、まだなら後の項目（`socialplus.line`）の表で答える。後の項目で見つからなければ「見つからない」とは言わず `THROTTLED`。先の項目の全件読みが失敗したときは今までどおり後の項目で探さない（1/7 の LINE CRM の切り替え。#199 見直し P2①）。そのため、同じ LINE ID が line_crm の A さんと socialplus.line だけの B さんにあると、line_crm の表ができるまでの間は B さんを返しうる。
- 夜中の作り直し・起動したときの作り始めがうまくいかなければ、記録に `[ALERT]` を付け、会員証の管理画面（今の状態）に「要確認」と日時を出す（AppSetting `member_card_index_rebuild_run`。#199 見直し P2③）。
- 環境変数 `MEMBER_CARD_INDEX_PERSIST=off` で、DB に残す・夜中の作り直し・起動したときの作り始めを止める（メモリの表だけの前の動きに戻る。既定は動かす。#199 見直し P3②）。
- `customers/redact` でその顧客を外し、アンインストールで店の分を消す（shop/redact は Shop の削除で一緒に消える）。
- 夜中の作り直し・起動したときの作り始めは、DB に残せたかまで待つ。残せなければ（時間切れ・P2002 など）、また前の表が無いのに全件が 0 件なら、失敗として数えて知らせる（#199 見直し P2）。作りかけが全件の表づくりなら、作り直しはそれに相乗りする。公開用では 4:00 の仕組みを立てない。
- 残した課題（#199 見直しの P3・あとで）: キーを塩なしの SHA-256 から、サーバーだけの鍵の HMAC にする／customers/redact の鍵待ち（最大 10 秒）が Shopify の待ち（5 秒）を越えうる（越えたら送り直しで消える）／サーバーが 2 台以上になると、ほかの台はメモリの古い表のまま（読み足しで追いつく）／Postgres での FOR UPDATE・マイグレーションの試験が無い（試験は偽の入れ物）。起動したときの確認は店ごとで、項目ごとではない（line_crm だけ無いときは 3 秒待ちで socialplus.line に逃げる）。
- 未確認: 開発ストアでの問い合わせのコスト（全件の問い合わせは今までと同じ形）、4:00 の作り直しにかかる時間。
