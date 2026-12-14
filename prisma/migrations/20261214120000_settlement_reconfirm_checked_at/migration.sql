-- 確定のあと「更新」・再確定で今の数と比べて、変わっていなかった時刻（打ち直しの日付の「再確定がまだ」を消すため）。列を足すだけ。
ALTER TABLE "Settlement" ADD COLUMN "reconfirmCheckedAt" TIMESTAMP(3);
