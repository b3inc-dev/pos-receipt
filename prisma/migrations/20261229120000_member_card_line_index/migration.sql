-- 会員証の LINE ID → 顧客の表を DB に残す（T さんの決定 2026-12-29・案 B）。表を足すだけ。LINE ID はハッシュで残す
-- CreateTable
CREATE TABLE "MemberCardLineIndex" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "fieldKey" TEXT NOT NULL,
    "builtAt" TIMESTAMP(3) NOT NULL,
    "refreshedAt" TIMESTAMP(3) NOT NULL,
    "entriesJson" TEXT NOT NULL,
    "entryCount" INTEGER NOT NULL,
    "redactedJson" TEXT NOT NULL DEFAULT '{}',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MemberCardLineIndex_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MemberCardLineIndex_shopId_fieldKey_key" ON "MemberCardLineIndex"("shopId", "fieldKey");

-- AddForeignKey
ALTER TABLE "MemberCardLineIndex" ADD CONSTRAINT "MemberCardLineIndex_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

