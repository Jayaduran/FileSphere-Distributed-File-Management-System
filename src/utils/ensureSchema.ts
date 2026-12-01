import prisma from '../config/db';

/**
 * Ensures PostgreSQL tables, columns, and indexes added to prisma/schema.prisma
 * exist on startup even if `prisma db push` was not run in the deploy pipeline.
 */
export async function ensureSchemaSynced(): Promise<void> {
  try {
    const statements: string[] = [
      // Folder columns
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "publicPermission" TEXT NOT NULL DEFAULT 'VIEW'`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "allowDownload" BOOLEAN NOT NULL DEFAULT true`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "burnAfterRead" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "maxDownloads" INTEGER`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "downloadCount" INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "linkExpiresAt" TIMESTAMP(3)`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "burnFileOnExpiry" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "isBurned" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "burnedAt" TIMESTAMP(3)`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "burnedReason" TEXT`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "stripExifOnShare" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "isTemporary" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "ttlExpiresAt" TIMESTAMP(3)`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "ttlAction" TEXT DEFAULT 'trash'`,
      `ALTER TABLE "Folder" ADD COLUMN IF NOT EXISTS "ttlDuration" TEXT`,

      // File columns
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "publicPermission" TEXT NOT NULL DEFAULT 'VIEW'`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "allowDownload" BOOLEAN NOT NULL DEFAULT true`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "contentHash" TEXT`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "burnAfterRead" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "maxDownloads" INTEGER`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "downloadCount" INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "linkExpiresAt" TIMESTAMP(3)`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "burnFileOnExpiry" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "isBurned" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "burnedAt" TIMESTAMP(3)`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "burnedReason" TEXT`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "stripExifOnShare" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "isExifStripped" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "hasLocationData" BOOLEAN`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "isTemporary" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "ttlExpiresAt" TIMESTAMP(3)`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "ttlAction" TEXT DEFAULT 'trash'`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "ttlDuration" TEXT`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "isDropBoxUpload" BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "uploaderName" TEXT`,
      `ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "uploaderNote" TEXT`,

      // File index for duplicate lookup
      `CREATE INDEX IF NOT EXISTS "File_userId_contentHash_idx" ON "File"("userId", "contentHash")`,

      // DropBox table
      `CREATE TABLE IF NOT EXISTS "DropBox" (
        "id" TEXT NOT NULL,
        "token" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "description" TEXT,
        "folderId" TEXT NOT NULL,
        "userId" TEXT NOT NULL,
        "isActive" BOOLEAN NOT NULL DEFAULT true,
        "maxFileSizeMb" INTEGER DEFAULT 2048,
        "maxUploads" INTEGER,
        "uploadCount" INTEGER NOT NULL DEFAULT 0,
        "expiresAt" TIMESTAMP(3),
        "passwordHash" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "DropBox_pkey" PRIMARY KEY ("id")
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "DropBox_token_key" ON "DropBox"("token")`,
      `DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DropBox_folderId_fkey') THEN
          ALTER TABLE "DropBox" ADD CONSTRAINT "DropBox_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "Folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DropBox_userId_fkey') THEN
          ALTER TABLE "DropBox" ADD CONSTRAINT "DropBox_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$`,
    ];

    for (const sql of statements) {
      await prisma.$executeRawUnsafe(sql);
    }
    console.log('[Schema] Database schema verified/synced.');
  } catch (err) {
    console.error('[Schema] Startup schema sync warning:', err);
  }
}
