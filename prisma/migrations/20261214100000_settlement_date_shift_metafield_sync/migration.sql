-- 打ち直しの日付を注文メタフィールドに書けたか（あとから書く・書き直すため）。列を足すだけ
ALTER TABLE "SettlementDateShift" ADD COLUMN "metafieldSyncedAt" TIMESTAMP(3);
ALTER TABLE "SettlementDateShift" ADD COLUMN "metafieldSyncError" TEXT;
