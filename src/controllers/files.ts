import { Request, Response } from 'express';
import prisma from '../config/db';
import path from 'path';
import fs from 'fs';
import { updateFolderSize } from '../utils/folderSize';
import { fileMetadataSelect } from '../utils/fileSelect';
import { ZipArchive } from 'archiver';
import {
  setPublicLinkOptions,
  getPublicLinkOptions,
  deletePublicLinkOptions,
  createSignedShareToken,
  verifyShareToken
} from '../utils/publicLinkStore';
import { sanitizeFileName, checkRateLimit } from '../utils/security';
import { recordAccess, getAccessHistoryForFile } from '../utils/accessHistoryStore';
import jwt from 'jsonwebtoken';
import transporter from '../config/mail';
import { inspectFileSignature, computeBufferHash } from '../utils/fileSignature';
import { inspectImagePrivacy, stripImageMetadata } from '../utils/exifStripper';
import { calculateTtlExpiry, runTtlCleanupJob } from '../utils/ttlLifecycle';

export function getOptionalAuthUser(req: Request): { id: string; email?: string; name?: string } | null {
  const secret = process.env.JWT_SECRET || 'fallback_secret';
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);
      const decoded = jwt.verify(token, secret) as any;
      if (decoded && decoded.id) {
        return decoded;
      }
    }
    const queryToken = (req.query.token as string) || (req.query.auth_token as string);
    if (queryToken && queryToken.length > 30) {
      const decoded = jwt.verify(queryToken, secret) as any;
      if (decoded && decoded.id) {
        return decoded;
      }
    }
  } catch (e) {
    // Ignore invalid or expired token
  }
  return null;
}

// Helper to resolve duplicate file name in 0ms without looping queries
export const resolveUniqueFileName = async (
  originalName: string,
  folderId: string | null,
  userId: string
): Promise<string> => {
  const safeName = sanitizeFileName(originalName);
  const ext = path.extname(safeName);
  const baseName = path.basename(safeName, ext);

  // Single fast check for exact match
  const existing = await prisma.file.findFirst({
    where: { name: safeName, folderId, userId },
    select: { id: true },
  });

  if (!existing) {
    return safeName;
  }

  // If collision, query all matching prefixes in one single DB roundtrip
  const matches = await prisma.file.findMany({
    where: {
      userId,
      folderId,
      name: { startsWith: baseName },
    },
    select: { name: true },
  });

  const existingNames = new Set(matches.map((m) => m.name));
  let counter = 1;
  let candidate = `${baseName} (${counter})${ext}`;
  while (existingNames.has(candidate)) {
    counter++;
    candidate = `${baseName} (${counter})${ext}`;
  }

  return candidate;
};

export const uploadFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const file = req.file;
    const { folderId } = req.body;
    const userId = (req as any).user.id;

    if (!file) {
      res.status(400).json({ message: 'No file uploaded' });
      return;
    }

    const parsedFolderId = folderId && folderId !== 'root' ? folderId : null;

    // Overlap DB duplicate-name check with synchronous CPU signature/hash inspection
    const namePromise = resolveUniqueFileName(file.originalname, parsedFolderId, userId);

    const signature = inspectFileSignature(file.buffer, file.mimetype, file.originalname);
    const verifiedMime = signature.isVerified ? signature.detectedMime : file.mimetype;

    const sanitizeRequested = req.body.sanitize === 'true' || req.query.sanitize === '1' || req.body.stripExif === 'true';
    let fileBuffer = file.buffer;
    let fileSize = file.size;
    let isExifStripped = false;
    let hasLocationData = false;

    if (verifiedMime.startsWith('image/') || sanitizeRequested) {
      const privacyReport = inspectImagePrivacy(fileBuffer, verifiedMime);
      hasLocationData = privacyReport.hasGps;

      if (sanitizeRequested && privacyReport.isSupportedFormat) {
        const stripped = stripImageMetadata(fileBuffer, verifiedMime);
        if (stripped.wasModified) {
          fileBuffer = stripped.cleanBuffer;
          fileSize = fileBuffer.length;
          isExifStripped = true;
          hasLocationData = false;
        }
      }
    }

    const contentHash = computeBufferHash(fileBuffer);
    const finalName = await namePromise;

    const isTemporary = req.body.isTemporary === 'true' || req.body.isTemporary === true;
    const ttlDuration = req.body.ttlDuration || null;
    const ttlAction = req.body.ttlAction || 'trash';
    let ttlExpiresAt: Date | null = null;
    if (isTemporary) {
      if (req.body.ttlExpiresAt) {
        ttlExpiresAt = new Date(req.body.ttlExpiresAt);
      } else if (ttlDuration) {
        ttlExpiresAt = calculateTtlExpiry(ttlDuration);
      }
    }

    const dbFile = await prisma.file.create({
      data: {
        name: finalName,
        originalName: finalName,
        mimeType: verifiedMime,
        size: fileSize,
        data: fileBuffer,
        contentHash,
        folderId: parsedFolderId,
        userId,
        isExifStripped,
        hasLocationData,
        isTemporary,
        ttlDuration: isTemporary ? ttlDuration : null,
        ttlAction: isTemporary ? ttlAction : 'trash',
        ttlExpiresAt,
      },
      select: fileMetadataSelect,
    });

    // Run folder size update in background so HTTP response is instant (< 50ms)
    if (parsedFolderId) {
      updateFolderSize(parsedFolderId, fileSize).catch((err) => {
        console.error('Background folder size update error:', err);
      });
    }

    res.status(201).json(dbFile);
  } catch (error) {
    console.error('uploadFile error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const downloadFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        isPublic: true,
        isTrashed: true,
        originalName: true,
        name: true,
        mimeType: true,
        size: true,
        data: true,
      },
    });

    if (!file) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    if (file.userId !== userId && !file.isPublic) {
      const share = await prisma.fileShare.findUnique({
        where: { fileId_userId: { fileId: id, userId } },
      });
      if (!share) {
        res.status(404).json({ message: 'File not found or access denied' });
        return;
      }
    }

    if (file.isTrashed) {
      res.status(400).json({ message: 'File is in trash' });
      return;
    }

    if (!file.data) {
      res.status(404).json({ message: 'File data not found in database' });
      return;
    }

    // Background update last accessed without blocking
    prisma.file.update({
      where: { id },
      data: { lastAccessed: new Date() },
      select: { id: true },
    }).catch(console.error);

    const isInline = req.query.view === '1' || req.query.inline === 'true';

    recordAccess({
      fileId: id,
      action: isInline ? 'VIEW' : 'DOWNLOAD',
      actor: (req as any).user?.name || (req as any).user?.email || 'User',
      actorEmail: (req as any).user?.email,
      isOwner: file.userId === userId,
      ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      userAgent: (req.headers['user-agent'] as string) || '',
    });
    const disposition = isInline ? 'inline' : 'attachment';

    res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(file.originalName || file.name)}"`);
    res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', file.size || file.data.length);
    res.send(file.data);
  } catch (error) {
    console.error('downloadFile error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const deleteFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, size: true, folderId: true },
    });

    if (!file || file.userId !== userId) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    // Soft delete
    await prisma.file.update({
      where: { id },
      data: { isTrashed: true },
      select: { id: true },
    });

    if (file.folderId) {
      updateFolderSize(file.folderId, -file.size).catch(console.error);
    }

    res.json({ message: 'File moved to trash' });
  } catch (error) {
    console.error('deleteFile error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const deleteFilePermanently = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true },
    });

    if (!file || file.userId !== userId) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    await prisma.file.delete({
      where: { id },
      select: { id: true },
    });

    res.json({ message: 'File deleted permanently' });
  } catch (error) {
    console.error('deleteFilePermanently error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const restoreFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, size: true, folderId: true },
    });

    if (!file || file.userId !== userId) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    await prisma.file.update({
      where: { id },
      data: { isTrashed: false },
      select: { id: true },
    });

    if (file.folderId) {
      updateFolderSize(file.folderId, file.size).catch(console.error);
    }

    res.json({ message: 'File restored' });
  } catch (error) {
    console.error('restoreFile error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const toggleStarFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, isStarred: true },
    });

    if (!file || file.userId !== userId) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    const updated = await prisma.file.update({
      where: { id },
      data: { isStarred: !file.isStarred },
      select: fileMetadataSelect,
    });

    res.json(updated);
  } catch (error) {
    console.error('toggleStarFile error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const toggleShareFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, isPublic: true, publicLinkToken: true },
    });

    if (!file || file.userId !== userId) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    const nextPublic = !file.isPublic;
    // Auto-generate token if made public so a link always exists immediately
    const token = nextPublic && !file.publicLinkToken
      ? Math.random().toString(36).substring(2, 10) + Math.random().toString(36).substring(2, 10)
      : file.publicLinkToken;

    const updated = await prisma.file.update({
      where: { id },
      data: { isPublic: nextPublic, publicLinkToken: token },
      select: fileMetadataSelect,
    });

    res.json(updated);
  } catch (error) {
    console.error('toggleShareFile error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const publicDownload = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;

    const file = await prisma.file.findUnique({
      where: { id },
      select: {
        id: true,
        isPublic: true,
        isTrashed: true,
        originalName: true,
        name: true,
        mimeType: true,
        size: true,
        data: true,
        burnAfterRead: true,
        maxDownloads: true,
        downloadCount: true,
        linkExpiresAt: true,
        burnFileOnExpiry: true,
        isBurned: true,
        burnedAt: true,
        burnedReason: true,
        stripExifOnShare: true,
      },
    });

    if (!file || !file.isPublic || file.isTrashed) {
      res.status(404).json({ message: 'File not found or not public' });
      return;
    }

    // Check burn status and expiration
    const isExpired = file.linkExpiresAt ? new Date(file.linkExpiresAt).getTime() <= Date.now() : false;
    if (file.isBurned || isExpired) {
      if (!file.isBurned && isExpired) {
        await prisma.file.update({
          where: { id: file.id },
          data: {
            isBurned: true,
            burnedAt: new Date(),
            burnedReason: 'EXPIRED',
            publicLinkToken: null,
            isPublic: false,
            ...(file.burnFileOnExpiry ? { isTrashed: true } : {}),
          },
        }).catch(console.error);
      }
      res.status(410).json({
        burned: true,
        message: 'This link has burned (self-destructed) and is no longer accessible.',
        burnedReason: file.burnedReason || (isExpired ? 'EXPIRED' : 'BURNED'),
        burnedAt: file.burnedAt || new Date(),
      });
      return;
    }

    if (!file.data) {
      res.status(404).json({ message: 'File data not found in database' });
      return;
    }

    const isInline = req.query.view === '1' || req.query.inline === 'true';

    // If it's a direct download (not inline preview) and file is burnAfterRead:
    if (!isInline && file.burnAfterRead) {
      const maxDl = file.maxDownloads || 1;
      const updateResult = await prisma.file.updateMany({
        where: {
          id: file.id,
          isBurned: false,
          downloadCount: { lt: maxDl },
        },
        data: {
          downloadCount: { increment: 1 },
        },
      });

      if (updateResult.count === 0) {
        res.status(410).json({
          burned: true,
          message: 'Download quota reached! This single-use link has self-destructed.',
          burnedReason: 'MAX_DOWNLOADS_REACHED',
        });
        return;
      }

      const refreshed = await prisma.file.findUnique({
        where: { id: file.id },
        select: { downloadCount: true, burnFileOnExpiry: true },
      });

      if (refreshed && refreshed.downloadCount >= maxDl) {
        await prisma.file.update({
          where: { id: file.id },
          data: {
            isBurned: true,
            burnedAt: new Date(),
            burnedReason: 'MAX_DOWNLOADS_REACHED',
            publicLinkToken: null,
            isPublic: false,
            ...(refreshed.burnFileOnExpiry ? { isTrashed: true } : {}),
          },
        }).catch(console.error);
      }
    }

    prisma.file.update({
      where: { id },
      data: { lastAccessed: new Date() },
      select: { id: true },
    }).catch(console.error);

    const disposition = isInline ? 'inline' : 'attachment';

    let sendBuffer = file.data;
    const shouldStrip = Boolean(file.stripExifOnShare || req.query.sanitize === '1' || req.query.stripExif === '1');
    if (shouldStrip && file.mimeType?.startsWith('image/')) {
      sendBuffer = stripImageMetadata(file.data, file.mimeType).cleanBuffer;
    }

    res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(file.originalName || file.name)}"`);
    res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', sendBuffer.length);
    res.send(sendBuffer);
  } catch (error) {
    console.error('publicDownload error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Ultra-fast link generation in < 5ms (only selects metadata, no Buffer conversion)
export const generatePublicLink = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, publicLinkToken: true, isPublic: true },
    });

    if (!file || file.userId !== userId) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    const {
      allowDownload,
      permission,
      burnAfterRead,
      maxDownloads,
      linkExpiresAt,
      burnFileOnExpiry,
      stripExifOnShare,
      regenerate,
    } = req.body || {};

    // Preserve existing publicLinkToken when updating settings on an already-public link unless regenerate=true
    const shouldKeepToken = Boolean(file.isPublic && file.publicLinkToken && !regenerate);
    const oldToken = file.publicLinkToken;
    if (!shouldKeepToken && oldToken) {
      deletePublicLinkOptions(oldToken);
    }
    const token = shouldKeepToken
      ? oldToken!
      : Math.random().toString(36).substring(2, 10) + Math.random().toString(36).substring(2, 10);

    const expiresDate = linkExpiresAt ? new Date(linkExpiresAt) : null;
    const maxDl = maxDownloads !== undefined && maxDownloads !== null && maxDownloads !== '' ? Number(maxDownloads) : null;
    const perm: 'VIEW' | 'EDIT' = permission === 'EDIT' ? 'EDIT' : 'VIEW';
    const allowDl = allowDownload !== false;

    const updated = await prisma.file.update({
      where: { id },
      data: {
        publicLinkToken: token,
        isPublic: true,
        publicPermission: perm,
        allowDownload: allowDl,
        burnAfterRead: Boolean(burnAfterRead),
        maxDownloads: maxDl,
        downloadCount: 0,
        linkExpiresAt: expiresDate,
        burnFileOnExpiry: Boolean(burnFileOnExpiry),
        isBurned: false,
        burnedAt: null,
        burnedReason: null,
        stripExifOnShare: Boolean(stripExifOnShare),
      },
      select: fileMetadataSelect,
    });

    const opts = {
      allowDownload: allowDl,
      permission: perm,
      burnAfterRead: Boolean(burnAfterRead),
      maxDownloads: maxDl,
      downloadCount: 0,
      linkExpiresAt: expiresDate ? expiresDate.toISOString() : null,
      burnFileOnExpiry: Boolean(burnFileOnExpiry),
      isBurned: false,
      burnedAt: null,
      burnedReason: null,
      stripExifOnShare: Boolean(stripExifOnShare),
    };
    setPublicLinkOptions(token, opts);
    setPublicLinkOptions(id, opts);

    const viewToken = createSignedShareToken(token, 'VIEW');
    const editToken = createSignedShareToken(token, 'EDIT');
    const signedToken = perm === 'EDIT' ? editToken : viewToken;

    res.json({
      ...updated,
      allowDownload,
      permission: perm,
      publicLinkToken: token,
      signedToken,
      viewToken,
      editToken,
      burnAfterRead: Boolean(burnAfterRead),
      maxDownloads: maxDl,
      remainingDownloads: maxDl,
      linkExpiresAt: expiresDate,
      burnFileOnExpiry: Boolean(burnFileOnExpiry),
      stripExifOnShare: Boolean(stripExifOnShare),
    });
  } catch (error) {
    console.error('generatePublicLink error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const revokePublicLink = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, publicLinkToken: true },
    });

    if (!file || file.userId !== userId) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    if (file.publicLinkToken) {
      deletePublicLinkOptions(file.publicLinkToken);
    }
    deletePublicLinkOptions(id);

    const updated = await prisma.file.update({
      where: { id },
      data: { publicLinkToken: null, isPublic: false },
      select: fileMetadataSelect,
    });

    res.json(updated);
  } catch (error) {
    console.error('revokePublicLink error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Get public item info without streaming bytes (used by PublicSharePage for instant preview)
export const getPublicItemInfo = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawToken = req.params.token as string;
    if (!rawToken) {
      res.status(400).json({ message: 'Token is required' });
      return;
    }

    let token = rawToken.trim();
    if (token.includes('/share/')) {
      token = token.split('/share/').pop()?.split('?')[0].split('/')[0] || token;
    } else if (token.includes('/link/')) {
      token = token.split('/link/').pop()?.split('?')[0].split('/')[0] || token;
    }
    token = token.replace(/\/+$/, '').trim();

    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'guest';
    if (!checkRateLimit(clientIp, 'public-info', 120)) {
      res.status(429).json({ message: 'Too many requests. Please slow down.' });
      return;
    }

    const verified = verifyShareToken(token);
    if (verified.isTampered) {
      res.status(403).json({
        message: 'Security Alert: Tampered or invalid share link. Unauthorized access attempt blocked.',
        tampered: true,
      });
      return;
    }

    const cleanToken = verified.cleanToken;
    const authUser = getOptionalAuthUser(req);
    const subfolderId = (req.query.subfolderId as string) || '';
    const tokenVariants = cleanToken === token ? [cleanToken] : [cleanToken, token];
    const tokenOrClauses = tokenVariants.flatMap((t) => [{ publicLinkToken: t }, { id: t }]);

    // 1. Ultra-fast parallel lookup for file or folder (skip unneeded joins for guests / subfolders)
    const [file, folder] = await Promise.all([
      prisma.file.findFirst({
        where: { OR: tokenOrClauses },
        select: {
          id: true,
          name: true,
          originalName: true,
          mimeType: true,
          size: true,
          folderId: true,
          isTrashed: true,
          isPublic: true,
          publicLinkToken: true,
          publicPermission: true,
          allowDownload: true,
          userId: true,
          createdAt: true,
          updatedAt: true,
          lastAccessed: true,
          burnAfterRead: true,
          maxDownloads: true,
          downloadCount: true,
          linkExpiresAt: true,
          burnFileOnExpiry: true,
          isBurned: true,
          burnedAt: true,
          burnedReason: true,
          stripExifOnShare: true,
          isExifStripped: true,
          hasLocationData: true,
          user: {
            select: { id: true, name: true, email: true },
          },
          ...(authUser
            ? {
                shares: {
                  where: { userId: authUser.id },
                  select: {
                    id: true,
                    userId: true,
                    permission: true,
                  },
                },
              }
            : {}),
        },
      }),
      prisma.folder.findFirst({
        where: { OR: tokenOrClauses },
        include: {
          user: { select: { name: true, email: true } },
          ...(!subfolderId
            ? {
                files: {
                  where: { isTrashed: false },
                  select: {
                    id: true,
                    name: true,
                    originalName: true,
                    mimeType: true,
                    size: true,
                    createdAt: true,
                  },
                },
                children: {
                  where: { isTrashed: false },
                  select: {
                    id: true,
                    name: true,
                    size: true,
                    createdAt: true,
                  },
                },
              }
            : {}),
        },
      }),
    ]);

    if (file) {
      if (file.isTrashed) {
        res.status(404).json({ message: 'File is no longer available (it was moved to trash)' });
        return;
      }

      // Check Burn-After-Read & Expiration
      const isExpired = file.linkExpiresAt ? new Date(file.linkExpiresAt).getTime() <= Date.now() : false;
      if (file.isBurned || isExpired) {
        if (!file.isBurned && isExpired) {
          await prisma.file.update({
            where: { id: file.id },
            data: {
              isBurned: true,
              burnedAt: new Date(),
              burnedReason: 'EXPIRED',
              publicLinkToken: null,
              isPublic: false,
              ...(file.burnFileOnExpiry ? { isTrashed: true } : {}),
            },
          }).catch(console.error);
        }
        res.status(410).json({
          burned: true,
          message: 'This link has burned (self-destructed) and is no longer accessible.',
          burnedReason: file.burnedReason || (isExpired ? 'EXPIRED' : 'BURNED'),
          burnedAt: file.burnedAt || new Date(),
        });
        return;
      }

      const isOwner = Boolean(authUser && authUser.id === file.userId);
      const shareRecord = authUser && Array.isArray((file as any).shares)
        ? (file as any).shares.find((s: any) => s.userId === authUser.id)
        : null;
      const isCollaborator = Boolean(shareRecord);
      const hasDirectEditAccess = isOwner || shareRecord?.permission === 'EDIT';

      // Enforce restricted access check
      if (!file.isPublic && !isOwner && !isCollaborator) {
        res.status(403).json({
          restricted: true,
          message: 'This file is restricted. Access is only allowed for invited collaborators.',
          name: file.originalName || file.name,
          owner: file.user?.name || 'File Owner',
        });
        return;
      }

      const storedOpts = getPublicLinkOptions(file.publicLinkToken || file.id);
      const effectiveConfigPermission: 'VIEW' | 'EDIT' =
        file.publicPermission === 'EDIT' || storedOpts.permission === 'EDIT' ? 'EDIT' : 'VIEW';
      let options = {
        ...storedOpts,
        permission: effectiveConfigPermission,
        allowDownload: file.allowDownload === false ? false : storedOpts.allowDownload,
      };
      if (options.allowDownload && file.folderId) {
        const parentFolder = await prisma.folder.findUnique({
          where: { id: file.folderId },
          select: { publicLinkToken: true, allowDownload: true },
        });
        if (parentFolder?.allowDownload === false) {
          options = { ...options, allowDownload: false };
        } else if (parentFolder?.publicLinkToken) {
          const parentOpts = getPublicLinkOptions(parentFolder.publicLinkToken);
          if (parentOpts.allowDownload === false) {
            options = { ...options, allowDownload: false };
          }
        }
      }

      // If owner has set this item to VIEW, edit link is inactive for guests (owners and editors can always edit!)
      if (!hasDirectEditAccess && verified.enforcedPermission === 'EDIT' && options.permission === 'VIEW') {
        res.status(403).json({
          message: 'This edit link is inactive. The owner has changed this share to view-only.',
          inactiveLink: true,
        });
        return;
      }

      // Check if accessing with an outdated / replaced token (allow normal ID links when item is public)
      if (
        file.publicLinkToken &&
        cleanToken !== file.publicLinkToken &&
        cleanToken !== file.id &&
        !isOwner &&
        !isCollaborator
      ) {
        res.status(403).json({
          message: 'This share link is inactive. The owner has generated a new link.',
          inactiveLink: true,
        });
        return;
      }

      let effectivePermission = 'VIEW';
      let effectiveAllowDownload = options.allowDownload !== false;

      // Direct edit access (owner or invited editor) always grants edit capabilities on the web view:
      if (hasDirectEditAccess) {
        effectivePermission = 'EDIT';
      } else if (verified.enforcedPermission === 'VIEW') {
        effectivePermission = 'VIEW'; // Tamper-proof view enforcement
      } else if (verified.enforcedPermission === 'EDIT') {
        effectivePermission = options.permission === 'EDIT' ? 'EDIT' : 'VIEW';
      } else {
        const requestedMode = ((req.query.mode as string) || (req.query.permission as string) || '').toLowerCase();
        if (requestedMode === 'view') {
          effectivePermission = 'VIEW';
        } else if (requestedMode === 'edit') {
          effectivePermission = options.permission === 'EDIT' ? 'EDIT' : 'VIEW';
        } else {
          effectivePermission = options.permission || 'VIEW';
        }
      }

      recordAccess({
        fileId: file.id,
        action: 'OPEN',
        actor: authUser?.name || authUser?.email || `Public Guest (${req.ip || 'web'})`,
        actorEmail: authUser?.email,
        isOwner,
        ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
        userAgent: (req.headers['user-agent'] as string) || '',
      });

      // Update lastAccessed in background
      prisma.file.update({
        where: { id: file.id },
        data: { lastAccessed: new Date() },
        select: { id: true },
      }).catch(console.error);

      res.json({
        type: 'file',
        item: {
          id: file.id,
          name: file.originalName || file.name,
          mimeType: file.mimeType,
          size: file.size,
          token: file.publicLinkToken || file.id,
          createdAt: file.createdAt,
          owner: file.user?.name || 'FileSphere User',
          downloadUrl: `/api/public/files/link/${file.publicLinkToken || file.id}`,
          previewUrl: `/api/public/files/link/${file.publicLinkToken || file.id}?view=1`,
          allowDownload: effectiveAllowDownload,
          permission: effectivePermission,
          canEdit: hasDirectEditAccess || effectivePermission === 'EDIT',
          isRestricted: !file.isPublic,
          isOwner,
          burnAfterRead: file.burnAfterRead,
          maxDownloads: file.maxDownloads,
          downloadCount: file.downloadCount,
          remainingDownloads: file.burnAfterRead && file.maxDownloads !== null ? Math.max(0, file.maxDownloads - file.downloadCount) : null,
          linkExpiresAt: file.linkExpiresAt,
          stripExifOnShare: file.stripExifOnShare,
          isExifStripped: file.isExifStripped,
          hasLocationData: file.hasLocationData,
        },
      });
      return;
    }

    if (folder) {
      if (folder.isTrashed) {
        res.status(404).json({ message: 'Folder is no longer available (it was moved to trash)' });
        return;
      }

      // Check Burn-After-Read & Expiration for Folder
      const isFolderExpired = folder.linkExpiresAt ? new Date(folder.linkExpiresAt).getTime() <= Date.now() : false;
      if (folder.isBurned || isFolderExpired) {
        if (!folder.isBurned && isFolderExpired) {
          await prisma.folder.update({
            where: { id: folder.id },
            data: {
              isBurned: true,
              burnedAt: new Date(),
              burnedReason: 'EXPIRED',
              publicLinkToken: null,
              isPublic: false,
              ...(folder.burnFileOnExpiry ? { isTrashed: true } : {}),
            },
          }).catch(console.error);
        }
        res.status(410).json({
          burned: true,
          message: 'This link has burned (self-destructed) and is no longer accessible.',
          burnedReason: folder.burnedReason || (isFolderExpired ? 'EXPIRED' : 'BURNED'),
          burnedAt: folder.burnedAt || new Date(),
        });
        return;
      }

      const isOwner = Boolean(authUser && authUser.id === folder.userId);

      // Enforce restricted access check
      if (!folder.isPublic && !isOwner) {
        res.status(403).json({
          restricted: true,
          message: 'This folder is restricted. Access is only allowed for invited collaborators.',
          name: folder.name,
          owner: folder.user?.name || 'Folder Owner',
        });
        return;
      }

      const storedFolderOpts = getPublicLinkOptions(folder.publicLinkToken || folder.id);
      const options = {
        ...storedFolderOpts,
        permission: (folder.publicPermission === 'EDIT' || storedFolderOpts.permission === 'EDIT' ? 'EDIT' : 'VIEW') as 'VIEW' | 'EDIT',
        allowDownload: folder.allowDownload === false ? false : storedFolderOpts.allowDownload,
      };
      // If owner has set this folder to VIEW, edit link is inactive for guests (owner can always edit!)
      if (!isOwner && verified.enforcedPermission === 'EDIT' && options.permission === 'VIEW') {
        res.status(403).json({
          message: 'This edit link is inactive. The owner has changed this share to view-only.',
          inactiveLink: true,
        });
        return;
      }

      // Check if accessing with an outdated / replaced token (allow normal ID links when folder is public)
      if (folder.publicLinkToken && cleanToken !== folder.publicLinkToken && cleanToken !== folder.id && !isOwner) {
        res.status(403).json({
          message: 'This share link is inactive. The owner has generated a new link.',
          inactiveLink: true,
        });
        return;
      }

      let effectivePermission = 'VIEW';
      if (isOwner) {
        effectivePermission = 'EDIT';
      } else if (verified.enforcedPermission === 'VIEW') {
        effectivePermission = 'VIEW'; // Tamper-proof view enforcement
      } else if (verified.enforcedPermission === 'EDIT') {
        effectivePermission = options.permission === 'EDIT' ? 'EDIT' : 'VIEW';
      } else {
        const requestedMode = ((req.query.mode as string) || (req.query.permission as string) || '').toLowerCase();
        if (requestedMode === 'view') {
          effectivePermission = 'VIEW';
        } else if (requestedMode === 'edit') {
          effectivePermission = options.permission === 'EDIT' ? 'EDIT' : 'VIEW';
        } else {
          effectivePermission = options.permission || 'VIEW';
        }
      }
      const effectiveAllowDownload = isOwner ? true : (options.allowDownload !== false);

      recordAccess({
        fileId: folder.id,
        action: 'OPEN',
        actor: authUser?.name || authUser?.email || `Public Guest (${req.ip || 'web'})`,
        actorEmail: authUser?.email,
        isOwner,
        ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
        userAgent: (req.headers['user-agent'] as string) || '',
      });

      // Support navigating into subfolders within this public folder
      let activeFolder: any = folder;
      if (subfolderId && subfolderId !== folder.id) {
        const sub = await prisma.folder.findFirst({
          where: { id: subfolderId, userId: folder.userId, isTrashed: false },
          include: {
            files: {
              where: { isTrashed: false },
              select: {
                id: true,
                name: true,
                originalName: true,
                mimeType: true,
                size: true,
                createdAt: true,
              },
            },
            children: {
              where: { isTrashed: false },
              select: {
                id: true,
                name: true,
                size: true,
                createdAt: true,
              },
            },
          },
        });
        if (sub) {
          activeFolder = sub as any;
        }
      }

      // Build breadcrumbs for folder hierarchy
      const breadcrumbs: { id: string; name: string }[] = [];
      let curr: any = activeFolder;
      const visitedIds = new Set<string>();
      while (curr && !visitedIds.has(curr.id)) {
        visitedIds.add(curr.id);
        breadcrumbs.unshift({ id: curr.id, name: curr.name });
        if (curr.id === folder.id) break;
        if (!curr.parentId) break;
        curr = await prisma.folder.findUnique({
          where: { id: curr.parentId },
          select: { id: true, name: true, parentId: true },
        });
      }

      res.json({
        type: 'folder',
        item: {
          id: activeFolder.id,
          rootId: folder.id,
          name: activeFolder.name,
          size: activeFolder.size,
          token: folder.publicLinkToken || folder.id,
          createdAt: activeFolder.createdAt,
          owner: folder.user?.name || 'FileSphere User',
          files: activeFolder.files,
          subfolders: activeFolder.children,
          breadcrumbs,
          downloadUrl: `/api/public/files/link/${folder.publicLinkToken || folder.id}`,
          allowDownload: effectiveAllowDownload,
          permission: effectivePermission,
          canEdit: isOwner || effectivePermission === 'EDIT',
          isRestricted: !folder.isPublic,
          isOwner,
          burnAfterRead: folder.burnAfterRead,
          maxDownloads: folder.maxDownloads,
          downloadCount: folder.downloadCount,
          remainingDownloads: folder.burnAfterRead && folder.maxDownloads !== null ? Math.max(0, folder.maxDownloads - folder.downloadCount) : null,
          linkExpiresAt: folder.linkExpiresAt,
          stripExifOnShare: folder.stripExifOnShare,
        },
      });
      return;
    }

    res.status(404).json({ message: 'File or folder not found or link is invalid' });
  } catch (error) {
    console.error('getPublicItemInfo error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const publicTokenDownload = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawToken = req.params.token as string;
    if (!rawToken) {
      res.status(400).json({ message: 'Token is required' });
      return;
    }

    let token = rawToken.trim();
    if (token.includes('/share/')) {
      token = token.split('/share/').pop()?.split('?')[0].split('/')[0] || token;
    } else if (token.includes('/link/')) {
      token = token.split('/link/').pop()?.split('?')[0].split('/')[0] || token;
    }
    const verified = verifyShareToken(token);
    if (verified.isTampered) {
      res.status(403).json({ message: 'Security Alert: Tampered share link. Download blocked.', tampered: true });
      return;
    }
    const cleanToken = verified.cleanToken;
    const authUser = getOptionalAuthUser(req);

    // Check file by token OR id
    const file = await prisma.file.findFirst({
      where: {
        OR: [
          { publicLinkToken: cleanToken },
          { id: cleanToken },
          { publicLinkToken: token },
          { id: token },
        ],
      },
      include: {
        shares: {
          select: { userId: true, permission: true }
        }
      }
    });

    if (file) {
      if (file.isTrashed) {
        res.status(404).json({ message: 'File not found or link is invalid' });
        return;
      }
      if (!file.data) {
        res.status(404).json({ message: 'File data not found in database' });
        return;
      }

      // Check Burn-After-Read & Expiry
      const isExpired = file.linkExpiresAt ? new Date(file.linkExpiresAt).getTime() <= Date.now() : false;
      if (file.isBurned || isExpired) {
        if (!file.isBurned && isExpired) {
          await prisma.file.update({
            where: { id: file.id },
            data: {
              isBurned: true,
              burnedAt: new Date(),
              burnedReason: 'EXPIRED',
              publicLinkToken: null,
              isPublic: false,
              ...(file.burnFileOnExpiry ? { isTrashed: true } : {}),
            },
          }).catch(console.error);
        }
        res.status(410).json({
          burned: true,
          message: 'This download link has burned (self-destructed) and is no longer accessible.',
          burnedReason: file.burnedReason || 'EXPIRED',
        });
        return;
      }

      const isOwner = Boolean(authUser && authUser.id === file.userId);
      const isCollaborator = Boolean(authUser && file.shares.some(s => s.userId === authUser.id));

      if (!file.isPublic && !isOwner && !isCollaborator) {
        res.status(403).json({ message: 'Access denied. This file is restricted to invited collaborators.', restricted: true });
        return;
      }

      if (
        file.publicLinkToken &&
        cleanToken !== file.publicLinkToken &&
        cleanToken !== file.id &&
        !isOwner &&
        !isCollaborator
      ) {
        res.status(403).json({ message: 'This download link is inactive. The owner has generated a new link.', inactiveLink: true });
        return;
      }

      const isInline = req.query.view === '1' || req.query.inline === 'true';
      const storedOpts = getPublicLinkOptions(file.publicLinkToken || file.id);
      let options = {
        ...storedOpts,
        allowDownload: file.allowDownload === false ? false : storedOpts.allowDownload,
      };

      if (options.allowDownload && file.folderId) {
        const parentFolder = await prisma.folder.findUnique({
          where: { id: file.folderId },
          select: { publicLinkToken: true, allowDownload: true },
        });
        if (parentFolder?.allowDownload === false) {
          options = { ...options, allowDownload: false };
        } else if (parentFolder?.publicLinkToken) {
          const parentOpts = getPublicLinkOptions(parentFolder.publicLinkToken);
          if (parentOpts.allowDownload === false) {
            options = { ...options, allowDownload: false };
          }
        }
      }

      if (!isInline && !isOwner && !isCollaborator && options.allowDownload === false) {
        res.status(403).json({ message: 'Direct downloads are disabled for this public link by the owner.' });
        return;
      }

      // If it's a download (not inline preview) and file is burnAfterRead:
      if (!isInline && file.burnAfterRead) {
        const maxDl = file.maxDownloads || 1;
        // Atomic race-condition safe update: only increment if downloadCount < maxDl
        const updateResult = await prisma.file.updateMany({
          where: {
            id: file.id,
            isBurned: false,
            downloadCount: { lt: maxDl },
          },
          data: {
            downloadCount: { increment: 1 },
          },
        });

        if (updateResult.count === 0) {
          res.status(410).json({
            burned: true,
            message: 'Download quota reached! This single-use link has self-destructed.',
            burnedReason: 'MAX_DOWNLOADS_REACHED',
          });
          return;
        }

        const refreshed = await prisma.file.findUnique({
          where: { id: file.id },
          select: { downloadCount: true, burnFileOnExpiry: true },
        });

        if (refreshed && refreshed.downloadCount >= maxDl) {
          await prisma.file.update({
            where: { id: file.id },
            data: {
              isBurned: true,
              burnedAt: new Date(),
              burnedReason: 'MAX_DOWNLOADS_REACHED',
              publicLinkToken: null,
              isPublic: false,
              ...(refreshed.burnFileOnExpiry ? { isTrashed: true } : {}),
            },
          }).catch(console.error);
        }
      }

      // Background update last accessed
      prisma.file.update({
        where: { id: file.id },
        data: { lastAccessed: new Date() },
        select: { id: true },
      }).catch(console.error);

      const disposition = isInline ? 'inline' : 'attachment';

      recordAccess({
        fileId: file.id,
        action: isInline ? 'VIEW' : 'DOWNLOAD',
        actor: authUser?.name || authUser?.email || `Public Guest (${req.ip || 'link'})`,
        actorEmail: authUser?.email,
        isOwner,
        ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
        userAgent: (req.headers['user-agent'] as string) || '',
      });

      let sendBuffer = file.data;
      const shouldStrip = Boolean(file.stripExifOnShare || req.query.sanitize === '1' || req.query.stripExif === '1');
      if (shouldStrip && file.mimeType?.startsWith('image/')) {
        sendBuffer = stripImageMetadata(file.data, file.mimeType).cleanBuffer;
      }

      res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(file.originalName || file.name)}"`);
      res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', sendBuffer.length);
      res.send(sendBuffer);
      return;
    }

    // Check folder by token OR id
    const folder = await prisma.folder.findFirst({
      where: {
        OR: [
          { publicLinkToken: cleanToken },
          { id: cleanToken },
          { publicLinkToken: token },
          { id: token },
        ],
      },
    });

    if (folder) {
      if (folder.isTrashed) {
        res.status(404).json({ message: 'Folder not found or link is invalid' });
        return;
      }

      // Check Burn-After-Read & Expiry for folder
      const isFolderExpired = folder.linkExpiresAt ? new Date(folder.linkExpiresAt).getTime() <= Date.now() : false;
      if (folder.isBurned || isFolderExpired) {
        if (!folder.isBurned && isFolderExpired) {
          await prisma.folder.update({
            where: { id: folder.id },
            data: {
              isBurned: true,
              burnedAt: new Date(),
              burnedReason: 'EXPIRED',
              publicLinkToken: null,
              isPublic: false,
              ...(folder.burnFileOnExpiry ? { isTrashed: true } : {}),
            },
          }).catch(console.error);
        }
        res.status(410).json({
          burned: true,
          message: 'This folder download link has burned (self-destructed) and is no longer accessible.',
          burnedReason: folder.burnedReason || 'EXPIRED',
        });
        return;
      }

      const isOwner = Boolean(authUser && authUser.id === folder.userId);
      if (!folder.isPublic && !isOwner) {
        res.status(403).json({ message: 'Access denied. This folder is restricted to invited collaborators.', restricted: true });
        return;
      }

      if (folder.publicLinkToken && cleanToken !== folder.publicLinkToken && cleanToken !== folder.id && !isOwner) {
        res.status(403).json({ message: 'This download link is inactive. The owner has generated a new link.', inactiveLink: true });
        return;
      }

      const storedFolderOpts = getPublicLinkOptions(folder.publicLinkToken || folder.id);
      const folderOptions = {
        ...storedFolderOpts,
        allowDownload: folder.allowDownload === false ? false : storedFolderOpts.allowDownload,
      };
      if (!isOwner && folderOptions.allowDownload === false) {
        res.status(403).json({ message: 'Folder downloads are disabled for this public link by the owner.' });
        return;
      }

      // If folder is burnAfterRead:
      if (folder.burnAfterRead) {
        const maxDl = folder.maxDownloads || 1;
        const updateResult = await prisma.folder.updateMany({
          where: {
            id: folder.id,
            isBurned: false,
            downloadCount: { lt: maxDl },
          },
          data: {
            downloadCount: { increment: 1 },
          },
        });

        if (updateResult.count === 0) {
          res.status(410).json({
            burned: true,
            message: 'Download quota reached! This folder link has self-destructed.',
            burnedReason: 'MAX_DOWNLOADS_REACHED',
          });
          return;
        }

        const refreshed = await prisma.folder.findUnique({
          where: { id: folder.id },
          select: { downloadCount: true, burnFileOnExpiry: true },
        });

        if (refreshed && refreshed.downloadCount >= maxDl) {
          await prisma.folder.update({
            where: { id: folder.id },
            data: {
              isBurned: true,
              burnedAt: new Date(),
              burnedReason: 'MAX_DOWNLOADS_REACHED',
              publicLinkToken: null,
              isPublic: false,
              ...(refreshed.burnFileOnExpiry ? { isTrashed: true } : {}),
            },
          }).catch(console.error);
        }
      }

      recordAccess({
        fileId: folder.id,
        action: 'DOWNLOAD',
        actor: authUser?.name || authUser?.email || `Public Guest (${req.ip || 'link'})`,
        actorEmail: authUser?.email,
        isOwner,
        ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
        userAgent: (req.headers['user-agent'] as string) || '',
      });

      res.attachment(`${folder.name}.zip`);
      const archive = new ZipArchive({ zlib: { level: 6 } });

      archive.on('error', (err: any) => {
        console.error(err);
        if (!res.headersSent) res.status(500).end();
      });

      archive.pipe(res);

      const appendFolderToArchive = async (currentFolderId: string, currentPath: string) => {
        const subfolders = await prisma.folder.findMany({ where: { parentId: currentFolderId, isTrashed: false } });
        const files = await prisma.file.findMany({ where: { folderId: currentFolderId, isTrashed: false } });

        for (const f of files) {
          if (f.data) {
            let fileBuffer = f.data;
            if (folder.stripExifOnShare && f.mimeType?.startsWith('image/')) {
              fileBuffer = stripImageMetadata(f.data, f.mimeType).cleanBuffer;
            }
            archive.append(fileBuffer, { name: path.join(currentPath, f.originalName) });
          }
        }
        for (const sub of subfolders) {
          await appendFolderToArchive(sub.id, path.join(currentPath, sub.name));
        }
      };

      await appendFolderToArchive(folder.id, '');
      archive.finalize();
      return;
    }

    res.status(404).json({ message: 'File or folder not found or link is invalid' });
  } catch (error) {
    console.error('publicTokenDownload error:', error);
    if (!res.headersSent) {
      res.status(500).json({ message: 'Internal server error' });
    }
  }
};

export const updatePublicFileContent = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawToken = (req.params.token || req.params.id) as string;
    if (!rawToken || typeof rawToken !== 'string') {
      res.status(400).json({ message: 'Token or file ID is required' });
      return;
    }

    let token = rawToken.trim();
    if (token.includes('/share/')) {
      token = token.split('/share/').pop()?.split('?')[0].split('/')[0] || token;
    } else if (token.includes('/link/')) {
      token = token.split('/link/').pop()?.split('?')[0].split('/')[0] || token;
    }
    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'guest';
    if (!checkRateLimit(clientIp, 'public-edit', 30)) {
      res.status(429).json({ message: 'Too many edit requests. Please slow down.' });
      return;
    }

    const verified = verifyShareToken(token);
    if (verified.isTampered) {
      res.status(403).json({ message: 'Security Alert: Tampered share link. Modifications are blocked.' });
      return;
    }

    const authUser = getOptionalAuthUser(req);
    if (!authUser) {
      res.status(401).json({ message: 'Please sign in to your FileSphere account to edit this file.', requireLogin: true });
      return;
    }

    const cleanToken = verified.cleanToken;
    const { content, name } = req.body;

    const file = await prisma.file.findFirst({
      where: {
        OR: [
          { publicLinkToken: cleanToken },
          { id: cleanToken },
          { publicLinkToken: token },
          { id: token },
        ],
      },
      include: {
        shares: { select: { userId: true, permission: true } },
      },
    });

    if (!file) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    const isOwner = Boolean(authUser && authUser.id === file.userId);
    const hasDirectEditAccess = isOwner || Boolean(authUser && file.shares.some(s => s.userId === authUser.id && s.permission === 'EDIT'));

    const requestedMode = ((req.query.mode as string) || (req.query.permission as string) || '').toLowerCase();
    const storedOpts = getPublicLinkOptions(file.publicLinkToken || file.id);
    const effectivePerm = file.publicPermission === 'EDIT' || storedOpts.permission === 'EDIT' ? 'EDIT' : 'VIEW';
    const options = { ...storedOpts, permission: effectivePerm };

    // If user is owner or direct collaborator with edit permission, they are always authorized to edit!
    if (!hasDirectEditAccess) {
      if (verified.enforcedPermission === 'VIEW') {
        res.status(403).json({ message: 'This file link is view-only. Modifications are strictly forbidden.' });
        return;
      }
      if (requestedMode === 'view') {
        res.status(403).json({ message: 'This file link is in view-only mode. Editing is disabled.' });
        return;
      }
      if (!file.isPublic || options.permission !== 'EDIT') {
        res.status(403).json({ message: 'This file is view-only. Editing is disabled.' });
        return;
      }
    }

    const updateData: any = {};
    if (typeof name === 'string' && name.trim()) {
      updateData.name = name.trim();
      updateData.originalName = name.trim();
    }
    if (typeof content === 'string') {
      const buffer = Buffer.from(content, 'utf-8');
      updateData.data = buffer;
      updateData.size = buffer.length;
      updateData.contentHash = computeBufferHash(buffer);
    }

    const updated = await prisma.file.update({
      where: { id: file.id },
      data: updateData,
      select: fileMetadataSelect,
    });

    recordAccess({
      fileId: file.id,
      action: 'EDIT',
      actor: authUser?.name || authUser?.email || `Collaborator (${req.ip || 'web'})`,
      actorEmail: authUser?.email,
      isOwner,
      ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      userAgent: (req.headers['user-agent'] as string) || '',
    });

    res.json(updated);
  } catch (error) {
    console.error('updatePublicFileContent error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

const TEMP_UPLOAD_DIR = path.join(__dirname, '../../uploads/temp');
let tempDirReady: Promise<void> | null = null;
const ensureTempUploadDir = () => {
  if (!tempDirReady) {
    tempDirReady = fs.promises.mkdir(TEMP_UPLOAD_DIR, { recursive: true }).then(() => {});
  }
  return tempDirReady;
};

export const uploadChunk = async (req: Request, res: Response): Promise<void> => {
  try {
    const chunk = req.file;
    const { uploadId, chunkIndex } = req.body;

    if (!chunk || !uploadId) {
      res.status(400).json({ message: 'Missing chunk or uploadId' });
      return;
    }

    const safeUploadId = path.basename(String(uploadId));
    await ensureTempUploadDir();

    if (chunkIndex !== undefined && chunkIndex !== null && chunkIndex !== '') {
      const idx = Number(chunkIndex);
      if (!Number.isInteger(idx) || idx < 0) {
        res.status(400).json({ message: 'Invalid chunkIndex' });
        return;
      }
      const partPath = path.join(TEMP_UPLOAD_DIR, `${safeUploadId}.part.${idx}`);
      await fs.promises.writeFile(partPath, chunk.buffer);
    } else {
      const tempFilePath = path.join(TEMP_UPLOAD_DIR, safeUploadId);
      await fs.promises.appendFile(tempFilePath, chunk.buffer);
    }

    res.json({ message: 'Chunk uploaded' });
  } catch (error) {
    console.error('uploadChunk error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const uploadFinish = async (req: Request, res: Response): Promise<void> => {
  try {
    const { uploadId, originalName, mimeType, size, folderId, totalChunks } = req.body;
    const userId = (req as any).user.id;

    if (!uploadId || !originalName || !size) {
      res.status(400).json({ message: 'Missing required fields' });
      return;
    }

    const safeUploadId = path.basename(String(uploadId));
    const parsedFolderId = folderId && folderId !== 'root' ? folderId : null;

    // Start DB duplicate-name check in parallel with reading/assembling chunks from disk
    const namePromise = resolveUniqueFileName(originalName, parsedFolderId, userId);

    const legacyTempPath = path.join(TEMP_UPLOAD_DIR, safeUploadId);
    let fileBuffer: Buffer;
    const filesToCleanup: string[] = [];

    const expectedChunks = Number(totalChunks);
    if (Number.isInteger(expectedChunks) && expectedChunks > 0) {
      const partPaths = Array.from({ length: expectedChunks }, (_, i) =>
        path.join(TEMP_UPLOAD_DIR, `${safeUploadId}.part.${i}`)
      );
      try {
        const partBuffers = await Promise.all(partPaths.map((p) => fs.promises.readFile(p)));
        fileBuffer = Buffer.concat(partBuffers);
        filesToCleanup.push(...partPaths);
      } catch {
        // Fall back to legacy single appended file if parts weren't used
        if (!fs.existsSync(legacyTempPath)) {
          res.status(404).json({ message: 'Temp file not found' });
          return;
        }
        fileBuffer = await fs.promises.readFile(legacyTempPath);
        filesToCleanup.push(legacyTempPath);
      }
    } else {
      if (!fs.existsSync(legacyTempPath)) {
        res.status(404).json({ message: 'Temp file not found' });
        return;
      }
      fileBuffer = await fs.promises.readFile(legacyTempPath);
      filesToCleanup.push(legacyTempPath);
    }

    const contentHash = computeBufferHash(fileBuffer);
    const signature = inspectFileSignature(fileBuffer, mimeType, originalName);
    const verifiedMime = signature.isVerified ? signature.detectedMime : (mimeType || 'application/octet-stream');

    const hasLocationData = verifiedMime.startsWith('image/')
      ? inspectImagePrivacy(fileBuffer, verifiedMime).hasGps
      : false;

    const isTemporary = req.body.isTemporary === 'true' || req.body.isTemporary === true;
    const ttlDuration = req.body.ttlDuration || null;
    const ttlAction = req.body.ttlAction || 'trash';
    let ttlExpiresAt: Date | null = null;
    if (isTemporary) {
      if (req.body.ttlExpiresAt) {
        ttlExpiresAt = new Date(req.body.ttlExpiresAt);
      } else if (ttlDuration) {
        ttlExpiresAt = calculateTtlExpiry(ttlDuration);
      }
    }

    const finalName = await namePromise;

    const dbFile = await prisma.file.create({
      data: {
        name: finalName,
        originalName: finalName,
        mimeType: verifiedMime,
        size: Number(size),
        data: fileBuffer,
        contentHash,
        folderId: parsedFolderId,
        userId,
        isExifStripped: false,
        hasLocationData,
        isTemporary,
        ttlDuration: isTemporary ? ttlDuration : null,
        ttlAction: isTemporary ? ttlAction : 'trash',
        ttlExpiresAt,
      },
      select: fileMetadataSelect,
    });

    if (parsedFolderId) {
      updateFolderSize(parsedFolderId, Number(size)).catch(console.error);
    }

    // Clean up temp chunk files asynchronously after response is queued
    Promise.all(filesToCleanup.map((p) => fs.promises.unlink(p).catch(() => {}))).catch(() => {});
    res.status(201).json(dbFile);
  } catch (error) {
    console.error('uploadFinish error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const uploadCancel = async (req: Request, res: Response): Promise<void> => {
  try {
    const safeUploadId = path.basename(String(req.params.uploadId || ''));
    const tempFilePath = path.join(TEMP_UPLOAD_DIR, safeUploadId);

    const cleanupTasks: Promise<void>[] = [];
    if (fs.existsSync(tempFilePath)) {
      cleanupTasks.push(fs.promises.unlink(tempFilePath).catch(() => {}));
    }
    if (fs.existsSync(TEMP_UPLOAD_DIR)) {
      const entries = await fs.promises.readdir(TEMP_UPLOAD_DIR).catch(() => [] as string[]);
      for (const entry of entries) {
        if (entry.startsWith(`${safeUploadId}.part.`)) {
          cleanupTasks.push(fs.promises.unlink(path.join(TEMP_UPLOAD_DIR, entry)).catch(() => {}));
        }
      }
    }
    await Promise.all(cleanupTasks);
    res.json({ message: 'Upload cancelled' });
  } catch (error) {
    console.error('uploadCancel error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const batchRevert = async (req: Request, res: Response): Promise<void> => {
  try {
    const { fileIds } = req.body;
    const userId = (req as any).user.id;

    if (!fileIds || !Array.isArray(fileIds)) {
      res.status(400).json({ message: 'Invalid fileIds' });
      return;
    }

    for (const id of fileIds) {
      const file = await prisma.file.findUnique({
        where: { id },
        select: { id: true, userId: true, size: true, folderId: true },
      });
      if (file && file.userId === userId) {
        await prisma.file.delete({ where: { id }, select: { id: true } });
        if (file.folderId) {
          updateFolderSize(file.folderId, -file.size).catch(console.error);
        }
      }
    }
    res.json({ message: 'Batch reverted' });
  } catch (error) {
    console.error('batchRevert error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const renameFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { name } = req.body;
    const userId = (req as any).user.id;

    if (!name || typeof name !== 'string' || !name.trim()) {
      res.status(400).json({ message: 'Valid name is required' });
      return;
    }

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, isPublic: true, publicLinkToken: true, folderId: true },
    });

    if (!file) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    let canEdit = file.userId === userId;
    if (!canEdit) {
      if (file.isPublic && file.publicLinkToken) {
        const publicOpts = getPublicLinkOptions(file.publicLinkToken);
        if (publicOpts.permission === 'EDIT') canEdit = true;
      }
      if (!canEdit && file.folderId) {
        const parentFolder = await prisma.folder.findUnique({
          where: { id: file.folderId },
          select: { isPublic: true, publicLinkToken: true },
        });
        if (parentFolder?.isPublic && parentFolder.publicLinkToken) {
          const folderOpts = getPublicLinkOptions(parentFolder.publicLinkToken);
          if (folderOpts.permission === 'EDIT') canEdit = true;
        }
      }
      if (!canEdit) {
        const share = await prisma.fileShare.findFirst({
          where: { fileId: id, userId, permission: 'EDIT' },
        });
        if (share) canEdit = true;
      }
    }

    if (!canEdit) {
      res.status(403).json({ message: 'Unauthorized to edit this file' });
      return;
    }

    const updated = await prisma.file.update({
      where: { id },
      data: { name: name.trim(), originalName: name.trim() },
      select: fileMetadataSelect,
    });

    res.json(updated);
  } catch (error) {
    console.error('renameFile error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const updateFileContent = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { content, name } = req.body;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, isPublic: true, publicLinkToken: true, folderId: true },
    });

    if (!file) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    let canEdit = file.userId === userId;
    if (!canEdit) {
      if (file.isPublic && file.publicLinkToken) {
        const publicOpts = getPublicLinkOptions(file.publicLinkToken);
        if (publicOpts.permission === 'EDIT') canEdit = true;
      }
      if (!canEdit && file.folderId) {
        const parentFolder = await prisma.folder.findUnique({
          where: { id: file.folderId },
          select: { isPublic: true, publicLinkToken: true },
        });
        if (parentFolder?.isPublic && parentFolder.publicLinkToken) {
          const folderOpts = getPublicLinkOptions(parentFolder.publicLinkToken);
          if (folderOpts.permission === 'EDIT') canEdit = true;
        }
      }
      if (!canEdit) {
        const share = await prisma.fileShare.findFirst({
          where: { fileId: id, userId, permission: 'EDIT' },
        });
        if (share) canEdit = true;
      }
    }

    if (!canEdit) {
      res.status(403).json({ message: 'Unauthorized to edit this file' });
      return;
    }

    const updateData: any = {};
    if (typeof name === 'string' && name.trim()) {
      updateData.name = name.trim();
      updateData.originalName = name.trim();
    }
    if (typeof content === 'string') {
      const buffer = Buffer.from(content, 'utf-8');
      updateData.data = buffer;
      updateData.size = buffer.length;
      updateData.contentHash = computeBufferHash(buffer);
    }

    const updated = await prisma.file.update({
      where: { id },
      data: updateData,
      select: fileMetadataSelect,
    });

    recordAccess({
      fileId: id,
      action: 'EDIT',
      actor: (req as any).user?.name || (req as any).user?.email || 'User',
      actorEmail: (req as any).user?.email,
      isOwner: canEdit,
      ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      userAgent: (req.headers['user-agent'] as string) || '',
    });

    res.json(updated);
  } catch (error) {
    console.error('updateFileContent error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const moveFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { folderId } = req.body;
    const userId = (req as any).user.id;

    const targetFolderId = !folderId || folderId === 'root' ? null : folderId;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true, size: true, folderId: true },
    });

    if (!file || file.userId !== userId) {
      res.status(404).json({ message: 'File not found or unauthorized' });
      return;
    }

    if (targetFolderId) {
      const folder = await prisma.folder.findUnique({
        where: { id: targetFolderId },
        select: { id: true, userId: true },
      });
      if (!folder || folder.userId !== userId) {
        res.status(404).json({ message: 'Target folder not found or unauthorized' });
        return;
      }
    }

    const oldFolderId = file.folderId;

    const updated = await prisma.file.update({
      where: { id },
      data: { folderId: targetFolderId },
      select: fileMetadataSelect,
    });

    if (oldFolderId) updateFolderSize(oldFolderId, -file.size).catch(console.error);
    if (targetFolderId) updateFolderSize(targetFolderId, file.size).catch(console.error);

    res.json(updated);
  } catch (error) {
    console.error('moveFile error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getFileActivity = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      include: {
        shares: {
          include: {
            user: { select: { id: true, name: true, email: true } },
            sharedBy: { select: { id: true, name: true, email: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
        folder: { select: { id: true, name: true } },
      },
    });

    if (!file) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    const isOwner = file.userId === userId;
    const isShared = file.shares.some(s => s.userId === userId);
    if (!isOwner && !isShared && !file.isPublic) {
      res.status(403).json({ message: 'Unauthorized' });
      return;
    }

    const activities = [];

    activities.push({
      id: `created-${file.id}`,
      type: 'CREATED',
      title: 'File Created',
      description: `${file.name} was uploaded by ${file.user.name || file.user.email}`,
      timestamp: file.createdAt,
      actor: file.user.name || file.user.email,
    });

    if (file.isPublic) {
      activities.push({
        id: `public-${file.id}`,
        type: 'PUBLIC_LINK',
        title: 'Public Link Enabled',
        description: 'File was made accessible to anyone with the link',
        timestamp: file.updatedAt,
        actor: file.user.name || file.user.email,
      });
    }

    file.shares.forEach(s => {
      activities.push({
        id: `share-${s.id}`,
        type: 'SHARED',
        title: `Shared with ${s.user.name || s.user.email}`,
        description: `Permission: ${s.permission} access granted by ${s.sharedBy.name || s.sharedBy.email}`,
        timestamp: s.createdAt,
        actor: s.sharedBy.name || s.sharedBy.email,
        recipient: s.user.name || s.user.email,
        permission: s.permission,
      });
    });

    const historyRecords = getAccessHistoryForFile(file.id);
    historyRecords.forEach(rec => {
      let title = 'File Opened';
      let iconType = 'OPENED';
      if (rec.action === 'VIEW' || rec.action === 'OPEN') {
        title = rec.isOwner ? 'Opened by Owner' : `Viewed via Link by ${rec.actor}`;
        iconType = 'VIEWED';
      } else if (rec.action === 'DOWNLOAD') {
        title = `Downloaded by ${rec.actor}`;
        iconType = 'DOWNLOADED';
      } else if (rec.action === 'EDIT') {
        title = `Edited by ${rec.actor}`;
        iconType = 'EDITED';
      } else if (rec.action === 'REQUEST_ACCESS') {
        title = `Edit Access Requested by ${rec.actor}`;
        iconType = 'REQUEST_ACCESS';
      }
      const clientDevice = rec.deviceSummary || [rec.browserName, rec.deviceName].filter(Boolean).join(' on ');
      const clientInfo = [clientDevice, rec.ip ? `IP: ${rec.ip}` : null]
        .filter(Boolean)
        .join(' • ');
      activities.push({
        id: `access-${rec.id}`,
        type: iconType,
        title,
        description: clientInfo ? `${clientInfo} • ${rec.actorEmail || rec.actor}` : (rec.actorEmail || rec.actor),
        timestamp: rec.timestamp,
        actor: rec.actor,
        actorEmail: rec.actorEmail,
        deviceName: rec.deviceName,
        browserName: rec.browserName,
        deviceSummary: rec.deviceSummary,
        ip: rec.ip,
      });
    });

    activities.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    const openHistory = historyRecords;

    res.json({
      file: {
        id: file.id,
        name: file.name,
        size: file.size,
        mimeType: file.mimeType,
        isPublic: file.isPublic,
        publicLinkToken: file.publicLinkToken,
        createdAt: file.createdAt,
        updatedAt: file.updatedAt,
        lastAccessed: file.lastAccessed,
        folderName: file.folder?.name || 'My Files',
        owner: file.user.name || file.user.email,
      },
      shares: file.shares,
      activities,
      openHistory,
      isOwner,
    });
  } catch (error) {
    console.error('getFileActivity error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getFileOpenHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const file = await prisma.file.findUnique({
      where: { id },
      select: { id: true, userId: true },
    });

    if (!file || file.userId !== userId) {
      res.status(403).json({ message: 'Only file owner can view open history' });
      return;
    }

    const history = getAccessHistoryForFile(id);
    res.json(history);
  } catch (error) {
    console.error('getFileOpenHistory error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const requestPublicEditAccess = async (req: Request, res: Response): Promise<void> => {
  try {
    let token = (req.params.token || req.params.id) as string;
    if (!token) {
      res.status(400).json({ message: 'Token is required' });
      return;
    }
    if (token.includes('/link/')) {
      token = token.split('/link/').pop()?.split('?')[0].split('/')[0] || token;
    }
    token = token.replace(/\/+$/, '').trim();

    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'guest';
    if (!checkRateLimit(clientIp, 'request-access', 15)) {
      res.status(429).json({ message: 'Too many requests. Please wait a moment before requesting access again.' });
      return;
    }

    const verified = verifyShareToken(token);
    const cleanToken = verified.cleanToken;
    const authUser = getOptionalAuthUser(req);
    const { email, message } = req.body || {};

    const requesterEmail = (authUser?.email || email || '').trim().toLowerCase();
    if (!requesterEmail || !requesterEmail.includes('@')) {
      res.status(400).json({ message: 'A valid email address is required to request edit access.' });
      return;
    }

    // Lookup file or folder
    const [file, folder] = await Promise.all([
      prisma.file.findFirst({
        where: {
          OR: [
            { publicLinkToken: cleanToken },
            { id: cleanToken },
            { publicLinkToken: token },
            { id: token },
          ],
        },
        include: { user: { select: { id: true, name: true, email: true } } },
      }),
      prisma.folder.findFirst({
        where: {
          OR: [
            { publicLinkToken: cleanToken },
            { id: cleanToken },
            { publicLinkToken: token },
            { id: token },
          ],
        },
        include: { user: { select: { id: true, name: true, email: true } } },
      }),
    ]);

    const item = file || folder;
    if (!item || (item as any).isTrashed) {
      res.status(404).json({ message: 'Item not found' });
      return;
    }

    const owner = item.user;
    const itemName = (item as any).originalName || item.name;
    const itemType = file ? 'file' : 'folder';

    recordAccess({
      fileId: item.id,
      action: 'REQUEST_ACCESS',
      actor: requesterEmail,
      actorEmail: requesterEmail,
      isOwner: false,
      ip: clientIp,
      userAgent: (req.headers['user-agent'] as string) || '',
    });

    // If SMTP configured, dispatch email to owner
    if (process.env.SMTP_USER && owner?.email) {
      transporter.sendMail({
        from: `"FileSphere" <${process.env.SMTP_USER}>`,
        to: owner.email,
        subject: `Edit Access Requested: ${itemName}`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background: #F4F1EA; color: #2B2A26;">
            <div style="background: #FFFFFF; border-radius: 14px; padding: 32px; border: 1px solid #DEDACD;">
              <h2 style="font-family: Georgia, serif; color: #2F4E3B; margin-top: 0;">Edit Access Requested</h2>
              <p>Hello <b>${owner.name || 'File Owner'}</b>,</p>
              <p><b>${requesterEmail}</b> has requested <b>Edit Access</b> to your shared ${itemType}:</p>
              <div style="background: #ECE7DC; padding: 16px; border-radius: 8px; margin: 20px 0;">
                <div style="font-size: 16px; font-weight: bold; color: #2B2A26;">${file ? '📄' : '📁'} ${itemName}</div>
                ${message ? `<div style="font-size: 13px; color: #5C5A52; margin-top: 6px;">Note from requester: "${message.trim()}"</div>` : ''}
              </div>
              <p>You can grant them edit access from your dashboard under <b>Manage Access</b> by inviting <b>${requesterEmail}</b> with Edit permission.</p>
            </div>
          </div>
        `,
      }).catch((e) => console.error('Error sending access request email:', e));
    }

    res.json({
      message: `Edit access request sent to the owner (${owner?.name || 'File Owner'}). They will review your request.`,
      success: true,
      ownerEmail: owner?.email,
    });
  } catch (error) {
    console.error('requestPublicEditAccess error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getFilePrivacyReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user?.id;
    if (!userId) {
      res.status(401).json({ message: 'Authentication required' });
      return;
    }

    const file = await prisma.file.findFirst({
      where: { id, userId, isTrashed: false },
      select: {
        id: true,
        name: true,
        originalName: true,
        mimeType: true,
        size: true,
        isExifStripped: true,
        hasLocationData: true,
        data: true,
      },
    });

    if (!file) {
      res.status(404).json({ message: 'File not found' });
      return;
    }
    if (!file.data) {
      res.status(404).json({ message: 'File data empty' });
      return;
    }

    const report = inspectImagePrivacy(file.data, file.mimeType);
    res.json({
      fileId: file.id,
      fileName: file.originalName || file.name,
      mimeType: file.mimeType,
      size: file.size,
      isExifStripped: file.isExifStripped,
      ...report,
    });
  } catch (error) {
    console.error('getFilePrivacyReport error:', error);
    res.status(500).json({ message: 'Failed to inspect file privacy' });
  }
};

export const stripFilePrivacy = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user?.id;
    if (!userId) {
      res.status(401).json({ message: 'Authentication required' });
      return;
    }

    const file = await prisma.file.findFirst({
      where: { id, userId, isTrashed: false },
    });

    if (!file || !file.data) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    if (!file.mimeType.startsWith('image/')) {
      res.status(400).json({ message: 'Privacy stripping is only supported for image files (JPEG, PNG, WebP)' });
      return;
    }

    const result = stripImageMetadata(file.data, file.mimeType);
    if (!result.wasModified) {
      res.json({
        message: 'No metadata detected or already stripped.',
        bytesSaved: 0,
        file: { id: file.id, isExifStripped: true, hasLocationData: false },
      });
      return;
    }

    const updated = await prisma.file.update({
      where: { id: file.id },
      data: {
        data: result.cleanBuffer,
        size: result.cleanBuffer.length,
        isExifStripped: true,
        hasLocationData: false,
      },
      select: fileMetadataSelect,
    });

    res.json({
      message: 'Image successfully sanitized! GPS, camera serials, and metadata stripped.',
      bytesSaved: result.strippedBytes,
      file: updated,
    });
  } catch (error) {
    console.error('stripFilePrivacy error:', error);
    res.status(500).json({ message: 'Failed to sanitize file privacy' });
  }
};

export const setFileTtl = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;
    const { isTemporary, ttlDuration, ttlAction, ttlExpiresAt } = req.body;

    const file = await prisma.file.findFirst({
      where: { id, userId },
      select: { id: true },
    });

    if (!file) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    let calculatedExpires: Date | null = null;
    if (isTemporary) {
      if (ttlExpiresAt) {
        calculatedExpires = new Date(ttlExpiresAt);
      } else if (ttlDuration) {
        calculatedExpires = calculateTtlExpiry(ttlDuration);
      }
    }

    const updated = await prisma.file.update({
      where: { id },
      data: {
        isTemporary: Boolean(isTemporary),
        ttlDuration: isTemporary ? (ttlDuration || null) : null,
        ttlAction: isTemporary ? (ttlAction || 'trash') : 'trash',
        ttlExpiresAt: isTemporary ? calculatedExpires : null,
      },
      select: fileMetadataSelect,
    });

    res.json(updated);
  } catch (error) {
    console.error('setFileTtl error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const triggerTtlCleanup = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await runTtlCleanupJob();
    res.json({ message: 'TTL cleanup cycle completed', ...result });
  } catch (error) {
    console.error('triggerTtlCleanup error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};



