# マイページの領収書（お客様が自分で発行する）

T さんの依頼（2026-12-06）: 会員がマイページの購入履歴から、自分の注文の領収書を発行できるようにする。
Ciara は従来のお客様アカウントで入れ、販売用アプリでは従来・新しいお客様アカウントの両方に対応する。

## 決まり（T さん 2026-12-06 0:34・連絡帳 #39）

| 項目 | 決まり |
|------|--------|
| 発行済み | 店（POS）で出した分とマイページで出した分は同じ記録（`ReceiptIssue`）。どちらかで 1 回でも出していれば、次からは「再発行」 |
| 再発行の印 | マイページの領収書（A4）の左上に「再発行」（文言は領収書の設定の `reissueLabel`） |
| 金額 | 返金後の金額 = 注文の合計（`totalPriceSet`）− 返金の合計（`totalRefundedSet`）。0 円なら出さない |
| 宛名・但し書き | お客様が入れてよい。販売用では管理画面で店ごとに止められる |
| 未入金 | 支払いが済んでいない注文（`PENDING`・`AUTHORIZED`・`VOIDED`・`EXPIRED`）は出さない（コードで決めた。T さん未確認） |

POS（店）の領収書の金額は今までどおり注文の合計のまま（BUSINESS_RULES 12 章）。POS の紙の領収書に「再発行」を印字するかは、この PR では変えていない。

## しくみ

```
従来のマイページ:  テーマの注文ページのリンク ─┐
新しいマイページ:  注文ページのブロック（拡張）─┴→ ストアの /apps/<サブパス>/receipt?order=<注文の番号>
                                                    → Shopify が署名して App Proxy でアプリへ
                                                    → GET: 入力の画面 / POST: 発行して A4 の領収書
```

- アプリ側の道: 自社用 `/apps/member-card/receipt`（`app/routes/apps.member-card_.receipt.tsx`。会員証と同じ App Proxy。App Proxy はアプリに 1 つだけ）、販売用 `/apps/pos-receipt/receipt`（`apps.pos-receipt.receipt.tsx`）。中身は `app/services/customerReceiptProxy.server.ts`。
- お客様の確かめ: Shopify が App Proxy の URL に付けて署名する `logged_in_customer_id`。注文の `customer.id` と同じときだけ出す。違えば 403。URL を書き換えると署名が合わず 400。
- よそのページからの送信の防止: 入力の画面に、店・お客様・注文・時刻から作った合言葉（`SHOPIFY_API_SECRET` の HMAC、2 時間）を入れ、送信で確かめる。
- 二重の送信: 入力の画面ごとの `idempotencyKey`（今の列）で、送り直しても 2 枚目を作らない。
- 回数の上限: 同じ注文でマイページから 24 時間に 10 回まで。
- 記録: `ReceiptIssue` に `source = customer_account`（新しい列。今までの行は `pos`）。発行者は空で、管理画面と POS の履歴では「マイページ（お客様）」。POS で刷り直せるよう、58/80mm の紙面も今までと同じ形で残す。
- A4 の領収書: `app/utils/customerReceipt.ts` の `renderA4ReceiptPage`。ブラウザの印刷で印刷・PDF 保存。発行者（会社名・郵便番号・住所・電話・登録番号）は「レシートのデザイン」の領収書の「発行者」ブロック（印字に使っていなくても読む）、無ければ領収書の設定。税率ごとの対価と税額を出す。返金があった注文の税額は、返金後の金額の割合で小さくした目安で、「※ 返品・返金後の金額に合わせた税額です。」と入れる。

## 店の設定（管理画面「レシート → マイページの領収書」）

1. 「マイページで発行できるようにする」を入れて保存する（初めはオフ）。
2. 宛名・但し書きをお客様が入れられるかを決める（初めはどちらも入れられる）。
3. マイページに入口を置く:
   - **従来のお客様アカウント**: テーマの `customers/order`（注文の詳細）に次を置く。サブパスは自社用 `member-card`、販売用 `pos-receipt`。

     ```liquid
     <a href="/apps/member-card/receipt?order={{ order.id }}" class="button">領収書を発行</a>
     ```

     購入履歴の一覧（`customers/account`）の各注文に置くときも同じ形（`order.id`）。
   - **新しいお客様アカウント**: 「設定 → お客様アカウント → カスタマイズ」で注文ページに「領収書の発行」ブロックを置く。ブロックはストアの App Proxy の画面を開くだけ（外への通信はしない）。Shopify でアプリの入口（サブパス）を変えた店は、ブロックの設定「アプリの入口」にその名前を入れる。

## 本番に入れる前に要ること（HIGH RISK）

- 販売用アプリ（`shopify.app.public.toml`）に `read_customers` と App Proxy（`pos-receipt`）を足した。入れている店は権限の承認がやり直しになり、Shopify の保護された顧客データの申請も見直しになる。
- 自社用（Ciara）は権限・App Proxy とも今のまま（すでに `read_customers` と `member-card` の App Proxy がある）。
- DB の列を 1 つ足す（`ReceiptIssue.source`、既定 `pos`）。Render の predeploy で入る。
- 拡張 `customer-account-receipt` が増える。Ciara（従来のお客様アカウント）では出ない。

## 開発ストアで確かめること（未確認）

- 新しいお客様アカウントでログインしたまま App Proxy の画面を開いたとき、`logged_in_customer_id` が付くか（付かなければ「ログインしてください」になる）。
- ログインの画面から戻る先（`/account/login?return_url=`）が新しいお客様アカウントでも効くか。
- POS で買った注文が新しいお客様アカウントの購入履歴に出るか。
- 従来のテーマで、`customers/order` に置いたリンクから発行・再発行・返金後の金額・0 円の注文・ほかの人の注文（403）。
- A4 の印刷（iPhone・PC）と PDF 保存。
