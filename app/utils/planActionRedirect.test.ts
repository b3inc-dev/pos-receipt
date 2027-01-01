/**
 * 料金プランの action: Shopify の課金承認ページへは、管理画面の枠の外（target: "_top"）で移る
 *（App Store 申請の確認表。POS Stock は枠の中で開いて「接続を拒否」になり 1.2.2 で差し戻された）。
 */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

const redirects: Array<{ url: string; init: unknown }> = [];
const CONFIRM = "https://admin.shopify.com/store/dev/charges/123/confirm_recurring_application_charge?signature=x";

mock.module("../shopify.server", {
  namedExports: {
    authenticate: {
      admin: async () => ({
        session: { shop: "dev.myshopify.com" },
        admin: {
          graphql: async (query: string) => ({
            json: async () =>
              query.includes("appSubscriptionCreate")
                ? { data: { appSubscriptionCreate: { userErrors: [], confirmationUrl: CONFIRM } } }
                : { data: { currentAppInstallation: { allSubscriptions: { nodes: [] } } } },
          }),
        },
        redirect: (url: string, init: unknown) => {
          redirects.push({ url, init });
          return new Response(null, { status: 302, headers: { Location: url } });
        },
      }),
    },
  },
});
mock.module("./shopResolver.server", { namedExports: { resolveShop: async () => ({ id: "s1" }) } });
mock.module("./devStore.server", { namedExports: { isDevelopmentStore: async () => false } });
mock.module("./appSettings.server", {
  namedExports: { getAppSetting: async () => null, GENERAL_SETTINGS_KEY: "general" },
});
process.env.SHOPIFY_APP_URL = "https://app.example.test";
delete process.env.APP_DISTRIBUTION;

const { action } = await import("../routes/app.plan");

describe("料金プランの承認ページへ移る", () => {
  it("プランを選ぶと、管理画面の枠の外（_top）で承認ページを開く", async () => {
    const body = new FormData();
    body.set("plan", "pro");
    const res = (await action({
      request: new Request("https://app.example.test/app/plan", { method: "POST", body }),
      params: {},
      context: {},
    } as never)) as Response | { ok: boolean; error?: string };
    assert.ok(res instanceof Response, `承認ページへ移る（${JSON.stringify(res)}）`);
    assert.deepEqual(redirects, [{ url: CONFIRM, init: { target: "_top" } }]);
  });
});
