-- 打ち直しを元の日に数える登録。新しい表だけで、今の表は変えない
CREATE TABLE "SettlementDateShift" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderName" TEXT,
    "locationId" TEXT NOT NULL,
    "fromDate" TEXT NOT NULL,
    "toDate" TEXT NOT NULL,
    "note" TEXT,
    "createdBy" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "voidedAt" TIMESTAMP(3),
    "voidedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SettlementDateShift_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SettlementDateShift_shopId_fromDate_idx" ON "SettlementDateShift"("shopId", "fromDate");
CREATE INDEX "SettlementDateShift_shopId_toDate_idx" ON "SettlementDateShift"("shopId", "toDate");

ALTER TABLE "SettlementDateShift" ADD CONSTRAINT "SettlementDateShift_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;
