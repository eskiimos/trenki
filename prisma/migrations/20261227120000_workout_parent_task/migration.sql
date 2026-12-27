ALTER TABLE "workout_sessions" ADD COLUMN "parentTaskId" TEXT;
CREATE INDEX "workout_sessions_parentTaskId_status_idx" ON "workout_sessions"("parentTaskId", "status");
ALTER TABLE "workout_sessions" ADD CONSTRAINT "workout_sessions_parentTaskId_fkey"
  FOREIGN KEY ("parentTaskId") REFERENCES "parent_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
