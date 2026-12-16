import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hasDuplicatedQueryKeys,
  memberCardCleanLocation,
  MEMBER_CARD_STRIP_KEYS,
  shouldRedirectToCleanMemberCard,
} from "./memberCardProxyRetry";

const base = "https://app.example.test/apps/member-card";

test("LINE の値が 2 組重なった URL は、きれいな URL に開き直させる", () => {
  const url = new URL(`${base}?code=a&state=s1&liffClientId=1&code=b&state=s2&liffClientId=1&shop=x.myshopify.com&signature=zz`);
  assert.equal(hasDuplicatedQueryKeys(url.searchParams), true);
  assert.equal(shouldRedirectToCleanMemberCard(url), true);
});

test("重なりのない URL は開き直さない（ほかの理由の 400 はそのまま 400）", () => {
  const url = new URL(`${base}?code=a&state=s1&shop=x.myshopify.com&signature=zz`);
  assert.equal(shouldRedirectToCleanMemberCard(url), false);
});

const NOW = Date.UTC(2026, 11, 15, 3, 0, 0);
const sec = (ms: number) => Math.floor(ms / 1000);

test("5 分以内に開き直した印があれば、重なっていても開き直さない（くり返さない）", () => {
  const url = new URL(`${base}?mc_retry=${sec(NOW - 60_000)}&code=a&code=b&shop=x.myshopify.com&signature=zz`);
  assert.equal(shouldRedirectToCleanMemberCard(url, NOW), false);
});

test("古い印（5 分より前）・数字でない印・先の時刻の印は無視して、もう一度だけ開き直す", () => {
  for (const mark of [String(sec(NOW - 301_000)), "1", "abc", String(sec(NOW + 60_000))]) {
    const url = new URL(`${base}?mc_retry=${mark}&code=a&code=b&shop=x.myshopify.com&signature=zz`);
    assert.equal(shouldRedirectToCleanMemberCard(url, NOW), true, mark);
  }
});

test("開き直す先は値を何も引き継がない決まった道で、今の時刻の印を付けている", () => {
  const loc = memberCardCleanLocation(NOW);
  assert.equal(loc, `/apps/member-card?mc_retry=${sec(NOW)}`);
  assert.ok(!loc.includes("code="));
  assert.ok(MEMBER_CARD_STRIP_KEYS.includes("mc_retry"));
  assert.ok(MEMBER_CARD_STRIP_KEYS.includes("code"));
  assert.ok(MEMBER_CARD_STRIP_KEYS.includes("state"));
});
