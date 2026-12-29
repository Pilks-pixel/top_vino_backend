ALTER TABLE "Deck" ADD COLUMN "archivedAt" TIMESTAMP(3);
ALTER TABLE "Card" ADD COLUMN "archivedAt" TIMESTAMP(3);

CREATE INDEX "UserCardReview_userId_reviewedAt_idx" ON "UserCardReview"("userId", "reviewedAt");
