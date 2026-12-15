import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hasDuplicatedQueryKeys,
  MEMBER_CARD_CLEAN_LOCATION,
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

test("開き直した印があれば、重なっていても開き直さない（くり返さない）", () => {
  const url = new URL(`${base}?mc_retry=1&code=a&code=b&shop=x.myshopify.com&signature=zz`);
  assert.equal(shouldRedirectToCleanMemberCard(url), false);
});

test("開き直す先は値を何も引き継がない決まった道で、印を付けている", () => {
  assert.equal(MEMBER_CARD_CLEAN_LOCATION, "/apps/member-card?mc_retry=1");
  assert.ok(!MEMBER_CARD_CLEAN_LOCATION.includes("code="));
  assert.ok(MEMBER_CARD_STRIP_KEYS.includes("mc_retry"));
  assert.ok(MEMBER_CARD_STRIP_KEYS.includes("code"));
  assert.ok(MEMBER_CARD_STRIP_KEYS.includes("state"));
});
