import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { billingTestCharge, confirmedPlanFromSubscriptions, planPageMode } from "./planChoice";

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
  it("本番以外はテスト（今までどおり）", () => {
    assert.equal(billingTestCharge({ devStore: false, nodeEnv: "development" }), true);
  });
});

describe("confirmedPlanFromSubscriptions", () => {
  const names = { lite: "Liteプラン", pro: "Proプラン" };
  it("有効な契約の名前が合えば、そのプラン", () => {
    assert.equal(confirmedPlanFromSubscriptions("pro", [{ name: "Proプラン", status: "ACTIVE" }], names), "pro");
    assert.equal(confirmedPlanFromSubscriptions("standard", [{ name: "Liteプラン", status: "ACTIVE" }], names), "lite");
  });
  it("承認しなかった（契約が無い）ときは変えない", () => {
    assert.equal(confirmedPlanFromSubscriptions("pro", [], names), null);
  });
  it("URL を直に開いて別のプランを書いても変えない", () => {
    assert.equal(confirmedPlanFromSubscriptions("pro", [{ name: "Liteプラン", status: "ACTIVE" }], names), null);
  });
  it("ACTIVE でない契約では変えない", () => {
    assert.equal(confirmedPlanFromSubscriptions("pro", [{ name: "Proプラン", status: "PENDING" }], names), null);
  });
  it("知らない plan は変えない", () => {
    assert.equal(confirmedPlanFromSubscriptions("unlimited", [{ name: "Proプラン", status: "ACTIVE" }], names), null);
  });
});
