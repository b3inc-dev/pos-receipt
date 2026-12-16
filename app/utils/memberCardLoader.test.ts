/**
 * 会員証のページ（App Proxy の loader）の通し試験（#179 見直し P2-2）。
 * 署名の確かめ（authenticate.public.appProxy）を差し替えて、400 のときだけ開き直すかを見る。
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

let proxyResult: "ok" | "bad" = "ok";
mock.module("../shopify.server", {
  namedExports: {
    authenticate: {
      public: {
        appProxy: async () => {
          if (proxyResult === "bad") throw new Response(undefined, { status: 400, statusText: "Bad Request" });
          return { session: undefined };
        },
      },
    },
  },
});
mock.module("./planFeatures.server", { namedExports: { isInhouseMode: () => true } });

process.env.LIFF_ID = "1234567890-abcdefgh";
process.env.SHOPIFY_APP_URL = "https://app.example.test";

const { loader } = await import("../routes/apps.member-card");
const base = "https://app.example.test/apps/member-card";
const call = (url: string) => loader({ request: new Request(url), params: {}, context: {} } as never) as Promise<Response>;

function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const info = console.info;
  console.info = () => {};
  return fn().finally(() => {
    console.info = info;
  });
}

test("署名が合わない 400 で、値が 2 組重なっていれば、きれいな URL に 302", async () => {
  proxyResult = "bad";
  const res = await quiet(() => call(`${base}?code=a&state=s1&code=b&state=s2&shop=x.myshopify.com&signature=zz`));
  assert.equal(res.status, 302);
  const loc = res.headers.get("Location") ?? "";
  assert.match(loc, /^\/apps\/member-card\?mc_retry=\d+$/);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("重なりのない 400 は、そのまま 400（開き直さない）", async () => {
  proxyResult = "bad";
  await assert.rejects(call(`${base}?code=a&state=s1&shop=x.myshopify.com&signature=zz`), (e: unknown) => e instanceof Response && e.status === 400);
});

test("開き直したばかりの印があれば、重なっていても 400 のまま（くり返さない）", async () => {
  proxyResult = "bad";
  const mark = Math.floor(Date.now() / 1000);
  await assert.rejects(
    call(`${base}?mc_retry=${mark}&code=a&code=b&shop=x.myshopify.com&signature=zz`),
    (e: unknown) => e instanceof Response && e.status === 400,
  );
});

test("署名が正しければ、値が重なっていても今までどおり会員証のページを返す", async () => {
  proxyResult = "ok";
  const res = await call(`${base}?code=a&code=b&shop=x.myshopify.com&signature=ok`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<title>会員証<\/title>/);
  assert.match(html, /var STRIP_KEYS = \[/);
  // 初期化の失敗のときも掃除する・ログインの前にも掃除し、戻り先は書かない
  assert.match(html, /\.catch\(function\(err\) \{\n    \/\/[^\n]*\n    stripLineParams\(\);/);
  assert.match(html, /stripLineParams\(\);\n      liff\.login\(\);/);
  assert.doesNotMatch(html, /redirectUri:/);
  // ページの中のスクリプトが文法として正しい（動かさずに読むだけ）
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new Function(scripts[0]));
});
