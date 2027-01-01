/**
 * 会員証のページ: 期限切れの ID トークンを持ったまま開いたとき、1 回だけログインし直す
 *（2026-12-29 夜、同じ人から ID_TOKEN_EXPIRED が 10 回くり返した）。
 * loader が返すページの中のスクリプトを、LIFF などを差し替えて動かす。
 */
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

mock.module("../shopify.server", {
  namedExports: { authenticate: { public: { appProxy: async () => ({ session: undefined }) } } },
});
mock.module("./planFeatures.server", { namedExports: { isInhouseMode: () => true } });
process.env.LIFF_ID = "1234567890-abcdefgh";
process.env.SHOPIFY_APP_URL = "https://app.example.test";

const { loader } = await import("../routes/apps.member-card");

async function pageScript(): Promise<string> {
  const res = (await loader({
    request: new Request("https://app.example.test/apps/member-card?shop=x.myshopify.com&signature=zz"),
    params: {},
    context: {},
  } as never)) as Response;
  const html = await res.text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const main = scripts.find((s) => s.includes("liff.init"));
  assert.ok(main, "ページのスクリプト");
  return main;
}

type Run = {
  logouts: number;
  logins: number;
  replaced: string[];
  posts: number;
  errors: string[];
  members: number;
  storage: Map<string, string>;
};

async function runPage(opts: {
  tokenExp: number; // 秒
  inClient?: boolean;
  apiMessage?: string; // 無ければ ok
  storage?: Map<string, string>;
}): Promise<Run> {
  const r: Run = { logouts: 0, logins: 0, replaced: [], posts: 0, errors: [], members: 0, storage: opts.storage ?? new Map() };
  const el = () => ({ innerHTML: "", textContent: "", style: {}, appendChild() {}, setAttribute() {}, classList: { add() {}, remove() {} } });
  const liff = {
    init: async () => {},
    isLoggedIn: () => true,
    isInClient: () => opts.inClient ?? true,
    login: () => { r.logins += 1; },
    logout: () => { r.logouts += 1; },
    getDecodedIDToken: () => ({ exp: opts.tokenExp }),
    getIDToken: () => "id-token",
  };
  const ctx: Record<string, unknown> = {
    liff,
    JsBarcode: () => {},
    console,
    URLSearchParams,
    Date,
    Number,
    String,
    JSON,
    Promise,
    setTimeout,
    location: {
      search: "?shop=x.myshopify.com",
      pathname: "/apps/member-card",
      href: "https://shop.example.test/apps/member-card?shop=x.myshopify.com",
      replace: (u: string) => { r.replaced.push(u); },
    },
    document: { getElementById: () => el(), createElement: () => el(), querySelector: () => el() },
    fetch: async () => {
      r.posts += 1;
      const body = opts.apiMessage
        ? { ok: false, message: opts.apiMessage }
        : { ok: true, memberId: "M1", rankName: "一般", pointsApproved: 0 };
      return { json: async () => body };
    },
  };
  ctx.window = {
    history: { state: null, replaceState() {} },
    sessionStorage: {
      getItem: (k: string) => r.storage.get(k) ?? null,
      setItem: (k: string, v: string) => { r.storage.set(k, v); },
      removeItem: (k: string) => { r.storage.delete(k); },
    },
  };
  const src = await pageScript();
  // 画面に出す関数は差し替えて数える
  const patched = src
    .replace(/function showError\(msg, detail\) \{/, "function showError(msg, detail) { __r.errors.push(msg); return;")
    .replace(/function showMember\(data\) \{/, "function showMember(data) { __r.members += 1; return;");
  ctx.__r = r;
  vm.runInNewContext(patched, ctx);
  for (let i = 0; i < 10; i += 1) await new Promise((res) => setImmediate(res));
  return r;
}

const now = () => Math.floor(Date.now() / 1000);

describe("期限切れの ID トークンで 1 回だけログインし直す", () => {
  it("トークンが新しければ、そのまま会員証を出す（ログインし直さない）", async () => {
    const r = await runPage({ tokenExp: now() + 3600 });
    assert.equal(r.members, 1);
    assert.equal(r.logouts, 0);
    assert.equal(r.replaced.length, 0);
  });

  it("LINE の中で期限切れなら、ログアウトして同じページを開き直す（送らない）", async () => {
    const r = await runPage({ tokenExp: now() - 60, inClient: true });
    assert.equal(r.logouts, 1);
    assert.deepEqual(r.replaced, ["/apps/member-card?shop=x.myshopify.com"]);
    assert.equal(r.posts, 0);
  });

  it("外のブラウザで期限切れなら、ログアウトしてログインし直す", async () => {
    const r = await runPage({ tokenExp: now() - 60, inClient: false });
    assert.equal(r.logouts, 1);
    assert.equal(r.logins, 1);
  });

  it("5 分以内に 1 回やっていれば、もうやらずに今までどおり送る（くり返さない）", async () => {
    const storage = new Map([["mc_relogin_at", String(Date.now() - 60 * 1000)]]);
    const r = await runPage({ tokenExp: now() - 60, apiMessage: "ID_TOKEN_EXPIRED", storage });
    assert.equal(r.logouts, 0);
    assert.equal(r.posts, 1);
    assert.equal(r.errors.length, 1, "期限切れの知らせを出す");
  });

  it("サーバーが期限切れと返したときも 1 回だけやり直す", async () => {
    const r = await runPage({ tokenExp: now() + 3600, apiMessage: "ID_TOKEN_EXPIRED" });
    assert.equal(r.posts, 1);
    assert.equal(r.logouts, 1);
    assert.equal(r.replaced.length, 1);
    assert.equal(r.errors.length, 0);
  });

  it("会員証が出たら印を消す", async () => {
    const storage = new Map([["mc_relogin_at", String(Date.now() - 60 * 1000)]]);
    const r = await runPage({ tokenExp: now() + 3600, storage });
    assert.equal(r.members, 1);
    assert.equal(storage.has("mc_relogin_at"), false);
  });
});
