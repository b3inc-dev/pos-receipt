-- 領収書をどこで発行したか（pos / customer_account）。今までの行は pos のまま。列を足すだけで、今の列は変えない
ALTER TABLE "ReceiptIssue" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'pos';
