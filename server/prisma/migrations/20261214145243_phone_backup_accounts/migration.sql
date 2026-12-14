-- AlterTable
ALTER TABLE "PhoneAssignmentDetail" ADD COLUMN     "wa1BackupAccountId" UUID,
ADD COLUMN     "wa2BackupAccountId" UUID;

-- CreateIndex
CREATE INDEX "PhoneAssignmentDetail_wa1BackupAccountId_idx" ON "PhoneAssignmentDetail"("wa1BackupAccountId");

-- CreateIndex
CREATE INDEX "PhoneAssignmentDetail_wa2BackupAccountId_idx" ON "PhoneAssignmentDetail"("wa2BackupAccountId");

-- AddForeignKey
ALTER TABLE "PhoneAssignmentDetail" ADD CONSTRAINT "PhoneAssignmentDetail_wa1BackupAccountId_fkey" FOREIGN KEY ("wa1BackupAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneAssignmentDetail" ADD CONSTRAINT "PhoneAssignmentDetail_wa2BackupAccountId_fkey" FOREIGN KEY ("wa2BackupAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;
