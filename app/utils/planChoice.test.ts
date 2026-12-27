import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { billingTestCharge, confirmedPlanFromSubscriptions, planFromActiveSubscriptions, planPageMode, planCodeAfterSubscriptionUpdate, readActiveSubscriptions, remainingTrialDays } from "./planChoice";

describe("planPageMode", () => {
  it("自社用はプランを選べない", () => {
    assert.deepEqual(planPageMode({ inhouse: true, fullAccess: true, devStore: true }), {
      canChoosePlan: false, freeFullAccess: true, devStore: false,
    });
  });
  it("開発ストアは全機能無料のまま、プランを選べる", () => {
    assert.deepEqual(planPageMode({ inhouse: false, fullAccess: true, devStore: true }), {
      canChoosePlan: true, freeFullAccess: true, devStore: true,
    });
  });
  it("CUSTOM_APP_STORE_IDS の店は全機能無料、プランは選べない", () => {
    assert.deepEqual(planPageMode({ inhouse: false, fullAccess: true, devStore: false }), {
      canChoosePlan: false, freeFullAccess: true, devStore: false,
    });
  });
  it("ふつうの店はプランを選べる", () => {
    assert.deepEqual(planPageMode({ inhouse: false, fullAccess: false, devStore: false }), {
      canChoosePlan: true, freeFullAccess: false, devStore: false,
    });
  });
});

describe("billingTestCharge", () => {
  it("開発ストアは本番でもテスト課金", () => {
    assert.equal(billingTestCharge({ devStore: true, nodeEnv: "production" }), true);
  });
  it("ふつうの店は本番で本当の課金（今までどおり）", () => {
    assert.equal(billingTestCharge({ devStore: false, nodeEnv: "production" }), false);
  });
  it("development / test はテスト", () => {
    assert.equal(billingTestCharge({ devStore: false, nodeEnv: "development" }), true);
    assert.equal(billingTestCharge({ devStore: false, nodeEnv: "test" }), true);
  });
  it("NODE_ENV が無いときは本番（server.js と同じ）", () => {
    assert.equal(billingTestCharge({ devStore: false, nodeEnv: undefined }), false);
    assert.equal(billingTestCharge({ devStore: false, nodeEnv: "" }), false);
  });
});

describe("confirmedPlanFromSubscriptions", () => {
  const names = { lite: "Liteプラン", pro: "Proプラン" };
  const real = { devStore: false };
  it("テスト課金の契約は開発ストアでだけ認める", () => {
    const testPro = [{ name: "Proプラン", status: "ACTIVE", test: true }];
    assert.equal(confirmedPlanFromSubscriptions("pro", testPro, names, { devStore: true }), "pro");
    assert.equal(confirmedPlanFromSubscriptions("pro", testPro, names, real), null);
  });
  it("有効な契約の名前が合えば、そのプラン", () => {
    assert.equal(confirmedPlanFromSubscriptions("pro", [{ name: "Proプラン", status: "ACTIVE", test: false }], names, real), "pro");
    assert.equal(confirmedPlanFromSubscriptions("standard", [{ name: "Liteプラン", status: "ACTIVE", test: false }], names, real), "lite");
  });
  it("承認しなかった（契約が無い）ときは変えない", () => {
    assert.equal(confirmedPlanFromSubscriptions("pro", [], names, real), null);
  });
  it("URL を直に開いて別のプランを書いても変えない", () => {
    assert.equal(confirmedPlanFromSubscriptions("pro", [{ name: "Liteプラン", status: "ACTIVE", test: false }], names, real), null);
  });
  it("ACTIVE でない契約では変えない", () => {
    assert.equal(confirmedPlanFromSubscriptions("pro", [{ name: "Proプラン", status: "PENDING", test: false }], names, real), null);
  });
  it("知らない plan は変えない", () => {
    assert.equal(confirmedPlanFromSubscriptions("unlimited", [{ name: "Proプラン", status: "ACTIVE", test: false }], names, real), null);
  });
});

describe("planFromActiveSubscriptions", () => {
  const names = { lite: "Liteプラン", pro: "Proプラン" };
  it("解約して有効な契約が無ければ null", () => {
    assert.equal(planFromActiveSubscriptions([], names, { devStore: false }), null);
    assert.equal(
      planFromActiveSubscriptions([{ name: "Proプラン", status: "CANCELLED", test: false }], names, { devStore: false }),
      null
    );
  });
  it("Pro と Lite の両方があれば Pro", () => {
    const subs = [
      { name: "Liteプラン", status: "ACTIVE", test: false },
      { name: "Proプラン", status: "ACTIVE", test: false },
    ];
    assert.equal(planFromActiveSubscriptions(subs, names, { devStore: false }), "pro");
  });
  it("Pro を解約して Lite だけ残れば Lite", () => {
    assert.equal(
      planFromActiveSubscriptions([{ name: "Liteプラン", status: "ACTIVE", test: false }], names, { devStore: false }),
      "lite"
    );
  });
  it("テスト課金はふつうの店では数えない", () => {
    assert.equal(
      planFromActiveSubscriptions([{ name: "Proプラン", status: "ACTIVE", test: true }], names, { devStore: false }),
      null
    );
    assert.equal(
      planFromActiveSubscriptions([{ name: "Proプラン", status: "ACTIVE", test: true }], names, { devStore: true }),
      "pro"
    );
  });
});

describe("readActiveSubscriptions（#186 見直し P2）", () => {
  it("errors があり data が null なら null（契約なしにしない）", () => {
    assert.equal(readActiveSubscriptions({ errors: [{ message: "Throttled" }], data: null }), null);
  });
  it("errors があれば data があっても null", () => {
    assert.equal(
      readActiveSubscriptions({ errors: [{ message: "x" }], data: { currentAppInstallation: { activeSubscriptions: [] } } }),
      null
    );
  });
  it("currentAppInstallation が無ければ null", () => {
    assert.equal(readActiveSubscriptions({ data: { currentAppInstallation: null } }), null);
    assert.equal(readActiveSubscriptions({ data: {} }), null);
    assert.equal(readActiveSubscriptions(null), null);
  });
  it("一覧が空なら []（本当に契約なし）", () => {
    assert.deepEqual(readActiveSubscriptions({ data: { currentAppInstallation: { activeSubscriptions: [] } } }), []);
  });
  it("一覧があればそのまま返す", () => {
    const subs = [{ name: "Pro", status: "ACTIVE", test: false }];
    assert.deepEqual(readActiveSubscriptions({ data: { currentAppInstallation: { activeSubscriptions: subs } } }), subs);
  });
});

describe("remainingTrialDays（T さんの決定 12/26 18:13）", () => {
  const now = new Date("2027-01-20T00:00:00Z");
  it("承認された契約がまだ無ければ 14 日", () => {
    assert.equal(remainingTrialDays([], now, 14), 14);
    assert.equal(remainingTrialDays([{ status: "DECLINED", createdAt: "2027-01-01T00:00:00Z" }], now, 14), 14);
    assert.equal(remainingTrialDays([{ status: "PENDING", createdAt: "2027-01-19T00:00:00Z" }], now, 14), 14);
  });
  it("最初の契約から 5 日たっていれば残り 9 日（プランを変えても付き直らない）", () => {
    assert.equal(
      remainingTrialDays(
        [
          { status: "CANCELLED", createdAt: "2027-01-15T00:00:00Z" },
          { status: "ACTIVE", createdAt: "2027-01-18T00:00:00Z" },
        ],
        now,
        14
      ),
      9
    );
  });
  it("14 日以上たっていれば 0（付けない）", () => {
    assert.equal(remainingTrialDays([{ status: "EXPIRED", createdAt: "2026-12-01T00:00:00Z" }], now, 14), 0);
  });
  it("同じ日の契約は 14 日のまま", () => {
    assert.equal(remainingTrialDays([{ status: "ACTIVE", createdAt: "2027-01-19T12:00:00Z" }], now, 14), 14);
  });
});

describe("remainingTrialDays とテスト課金（#185 見直し P3）", () => {
  const now = new Date("2027-01-20T00:00:00Z");
  const old = [{ status: "CANCELLED", createdAt: "2026-12-01T00:00:00Z", test: true }];
  it("本当の店ではテスト課金の契約を数えない", () => {
    assert.equal(remainingTrialDays(old, now, 14), 14);
  });
  it("開発ストアではテスト課金の契約も数える", () => {
    assert.equal(remainingTrialDays(old, now, 14, { devStore: true }), 0);
  });
});

describe("planCodeAfterSubscriptionUpdate（契約が変わった通知）", () => {
  const planNames = { lite: "Lite", pro: "Pro" };
  const pro = { name: "Pro", status: "ACTIVE", test: false };
  it("手で unlimited にした店は触らない", () => {
    assert.equal(planCodeAfterSubscriptionUpdate({ current: "unlimited", subs: [], devStore: "no", planNames }).change, false);
  });
  it("契約の一覧を読めないときは変えない", () => {
    assert.equal(planCodeAfterSubscriptionUpdate({ current: "pro", subs: null, devStore: "no", planNames }).change, false);
  });
  it("テスト課金の契約があるのに開発ストアか分からないときは変えない", () => {
    const subs = [{ name: "Pro", status: "ACTIVE", test: true }];
    assert.equal(planCodeAfterSubscriptionUpdate({ current: "pro", subs, devStore: "unknown", planNames }).change, false);
  });
  it("開発ストアでない店のテスト課金は数えない（null に）。開発ストアなら数える", () => {
    const subs = [{ name: "Pro", status: "ACTIVE", test: true }];
    assert.deepEqual(planCodeAfterSubscriptionUpdate({ current: "pro", subs, devStore: "no", planNames }), { change: true, plan: null });
    assert.equal(planCodeAfterSubscriptionUpdate({ current: "pro", subs, devStore: "yes", planNames }).change, false);
  });
  it("解約して契約が無くなれば null", () => {
    assert.deepEqual(planCodeAfterSubscriptionUpdate({ current: "pro", subs: [], devStore: "no", planNames }), { change: true, plan: null });
  });
  it("Lite から Pro に変われば pro、同じなら変えない（standard は lite と同じ）", () => {
    assert.deepEqual(planCodeAfterSubscriptionUpdate({ current: "lite", subs: [pro], devStore: "no", planNames }), { change: true, plan: "pro" });
    assert.equal(planCodeAfterSubscriptionUpdate({ current: "pro", subs: [pro], devStore: "no", planNames }).change, false);
    const lite = [{ name: "Lite", status: "ACTIVE", test: false }];
    assert.equal(planCodeAfterSubscriptionUpdate({ current: "standard", subs: lite, devStore: "no", planNames }).change, false);
  });
});
