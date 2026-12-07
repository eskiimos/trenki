ALTER TABLE "users" ADD COLUMN "adminPermissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "payments" ADD COLUMN "receiptEmail" TEXT;
ALTER TABLE "workout_session_videos" ADD COLUMN "positionSavedAt" TIMESTAMP(3);
