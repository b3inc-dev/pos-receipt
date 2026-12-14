-- 打ち直しの日付: 同じ注文・同じ「取引があった日」の有効な登録は 1 つだけ（取り消した行はいくつあってもよい）。
-- Prisma のスキーマでは部分インデックスを書けないので、ここだけで作る（schema.prisma にコメントあり）。
-- もし同じ注文・同じ日の有効な行がすでに 2 つ以上あると作れないので、そのときは作らずに知らせるだけにして、
-- 登録の Serializable の確かめに任せる（デプロイを止めない）。
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "SettlementDateShift"
    WHERE "status" = 'active'
    GROUP BY "shopId", "orderId", "fromDate"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE NOTICE 'SettlementDateShift: duplicate active rows exist; partial unique index not created';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "SettlementDateShift_active_order_fromDate_key"
      ON "SettlementDateShift" ("shopId", "orderId", "fromDate")
      WHERE "status" = 'active';
  END IF;
END $$;
