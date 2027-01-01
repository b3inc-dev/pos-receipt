/**
 * 手動検証専用（#199 の P1）: 開発ストアで、会員証の表づくりの問い合わせの重さと、全件を読むのにかかる時間を測る。
 * 読むだけ。書き込みはしない。手元の DB（127.0.0.1 / localhost）以外では起動しない。
 *
 * 使い方（T さんの Mac・検証用アプリを開発ストアで一度開いたあと）:
 *   npx tsx scripts/verification/member-card-index-cost.ts bbbincbbb.myshopify.com          … 各項目の 1 ページ目だけ
 *   npx tsx scripts/verification/member-card-index-cost.ts bbbincbbb.myshopify.com --all    … 全ページを読んで時間も測る
 */
import assert from "node:assert/strict";
import { customersQuery } from "../../app/lib/customer.server";
import { fieldLabel, fullScanQuery, lineFieldSelections, readLineIdFields } from "../../app/utils/memberCardLineFields";

const shop = process.argv[2] ?? "";
const all = process.argv.includes("--all");
assert.match(shop, /^[a-z0-9-]+\.myshopify\.com$/, "店のドメイン（例: bbbincbbb.myshopify.com）を 1 つ目に書いてください");
const url = new URL(process.env.DATABASE_URL ?? "invalid:");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "手元の DB（127.0.0.1 / localhost）だけで動かします");

const { default: db } = await import("../../app/db.server");
const session = await db.session.findFirst({ where: { shop, isOnline: false } });
assert.ok(session, "この店のオフラインの鍵がありません。検証用アプリを開発ストアで一度開いてください");
if (session.expires && session.expires.getTime() < Date.now()) {
  throw new Error("鍵の期限が切れています。検証用アプリを開発ストアでもう一度開いてから、やり直してください");
}

const fields = readLineIdFields();
const query = customersQuery(fields);
const variables = lineFieldSelections(fields).variables;
type Json = {
  data?: { customers?: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
  errors?: unknown;
  extensions?: { cost?: { requestedQueryCost?: number; actualQueryCost?: number; throttleStatus?: { currentlyAvailable: number; maximumAvailable: number } } };
};
const run = async (search: string, after: string | null): Promise<Json> => {
  const res = await fetch(`https://${shop}/admin/api/2026-04/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": session.accessToken },
    body: JSON.stringify({ query, variables: { query: search, first: 250, after, ...variables } }),
  });
  return (await res.json()) as Json;
};

try {
  for (const field of fields) {
    const search = fullScanQuery(field);
    const started = Date.now();
    let after: string | null = null;
    let pages = 0;
    let customers = 0;
    let maxRequested = 0;
    do {
      const json = await run(search, after);
      if (json.errors) {
        console.log(`${fieldLabel(field)}: エラー`, JSON.stringify(json.errors).slice(0, 300));
        break;
      }
      const c = json.extensions?.cost;
      maxRequested = Math.max(maxRequested, c?.requestedQueryCost ?? 0);
      if (pages === 0) {
        console.log(
          `${fieldLabel(field)} 1 ページ目: requestedQueryCost=${c?.requestedQueryCost} actualQueryCost=${c?.actualQueryCost}`,
          `残り枠=${c?.throttleStatus?.currentlyAvailable}/${c?.throttleStatus?.maximumAvailable}`
        );
      }
      pages += 1;
      customers += json.data?.customers?.nodes.length ?? 0;
      after = json.data?.customers?.pageInfo.hasNextPage ? json.data.customers.pageInfo.endCursor : null;
    } while (all && after);
    if (all) {
      console.log(`${fieldLabel(field)} 全件: ${customers} 人・${pages} ページ・${Math.round((Date.now() - started) / 1000)} 秒・最大 requestedQueryCost=${maxRequested}`);
    }
  }
} finally {
  await db.$disconnect();
}
