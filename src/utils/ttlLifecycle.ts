import prisma from '../config/db';
import fs from 'fs';
import path from 'path';

/**
 * Calculates expiry Date from duration string.
 * Supports: '1h', '6h', '12h', '24h', '7d', '14d', '30d', '90d', or an ISO date string.
 */
export function calculateTtlExpiry(duration: string): Date | null {
  if (!duration) return null;
  const now = new Date();
  
  // Try ISO date
  if (duration.includes('-') || duration.includes('T')) {
    const d = new Date(duration);
    if (!isNaN(d.getTime())) return d;
  }

  const match = duration.toLowerCase().trim().match(/^(\d+)\s*(h|d|m|w)$/);
  if (!match) return null;

  const count = parseInt(match[1], 10);
  const unit = match[2];

  const expiry = new Date(now.getTime());
  if (unit === 'm') {
    expiry.setMinutes(expiry.getMinutes() + count);
  } else if (unit === 'h') {
    expiry.setHours(expiry.getHours() + count);
  } else if (unit === 'd') {
    expiry.setDate(expiry.getDate() + count);
  } else if (unit === 'w') {
    expiry.setDate(expiry.getDate() + count * 7);
  }

  return expiry;
}

/**
 * Runs the automated background lifecycle cleaner for expired temporary/stale files and folders.
 */
export async function runTtlCleanupJob(): Promise<{
  trashedFiles: number;
  purgedFiles: number;
  trashedFolders: number;
  purgedFolders: number;
}> {
  const now = new Date();
  let trashedFiles = 0;
  let purgedFiles = 0;
  let trashedFolders = 0;
  let purgedFolders = 0;

  try {
    // 1. Process Expired Files
    const expiredFiles = await prisma.file.findMany({
      where: {
        isTemporary: true,
        ttlExpiresAt: { lte: now },
        isTrashed: false,
      },
      select: {
        id: true,
        name: true,
        size: true,
        path: true,
        userId: true,
        folderId: true,
        ttlAction: true,
      },
    });

    for (const file of expiredFiles) {
      if (file.ttlAction === 'purge') {
        // Permanently delete file from disk & DB
        if (file.path && fs.existsSync(file.path)) {
          try {
            fs.unlinkSync(file.path);
          } catch (e) {
            console.error(`Failed to delete file from disk: ${file.path}`, e);
          }
        }

        await prisma.file.delete({ where: { id: file.id } });

        // Update folder storage if applicable
        if (file.folderId) {
          try {
            await prisma.folder.update({
              where: { id: file.folderId },
              data: { size: { decrement: file.size } },
            });
          } catch (_) {}
        }
        purgedFiles++;
      } else {
        // Move to trash (default)
        await prisma.file.update({
          where: { id: file.id },
          data: { isTrashed: true },
        });
        trashedFiles++;
      }
    }

    // 2. Process Expired Folders
    const expiredFolders = await prisma.folder.findMany({
      where: {
        isTemporary: true,
        ttlExpiresAt: { lte: now },
        isTrashed: false,
      },
      select: {
        id: true,
        name: true,
        userId: true,
        ttlAction: true,
      },
    });

    for (const folder of expiredFolders) {
      if (folder.ttlAction === 'purge') {
        // Cascade delete folder and its contents
        await prisma.folder.delete({ where: { id: folder.id } });
        purgedFolders++;
      } else {
        await prisma.folder.update({
          where: { id: folder.id },
          data: { isTrashed: true },
        });
        trashedFolders++;
      }
    }

    if (trashedFiles > 0 || purgedFiles > 0 || trashedFolders > 0 || purgedFolders > 0) {
      console.log(`[TTL Lifecycle] Cleaned up: ${trashedFiles} trashed, ${purgedFiles} purged files; ${trashedFolders} trashed, ${purgedFolders} purged folders.`);
    }
  } catch (error) {
    console.error('[TTL Lifecycle] Error running cleanup job:', error);
  }

  return { trashedFiles, purgedFiles, trashedFolders, purgedFolders };
}
