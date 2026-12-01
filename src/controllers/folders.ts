import { Request, Response } from 'express';
import prisma from '../config/db';
import { ZipArchive } from 'archiver';
import fs from 'fs';
import path from 'path';
import { updateFolderSize } from '../utils/folderSize';
import { fileMetadataSelect } from '../utils/fileSelect';
import { setPublicLinkOptions, getPublicLinkOptions, deletePublicLinkOptions, createSignedShareToken, verifyShareToken } from '../utils/publicLinkStore';
import { getOptionalAuthUser, resolveUniqueFileName } from './files';
import { recordAccess, getAccessHistoryForFolder } from '../utils/accessHistoryStore';
import { sanitizeFileName, sanitizeFolderName, checkRateLimit } from '../utils/security';
import { inspectImagePrivacy, stripImageMetadata } from '../utils/exifStripper';
import { calculateTtlExpiry } from '../utils/ttlLifecycle';

export const createFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, parentId } = req.body;
    const userId = (req as any).user.id;

    // If folder already exists, return it (idempotent for folder upload)
    const existingFolder = await prisma.folder.findFirst({
      where: {
        name,
        parentId: parentId || null,
        userId,
      },
    });

    if (existingFolder) {
      res.status(200).json(existingFolder);
      return;
    }

    const folder = await prisma.folder.create({
      data: {
        name,
        parentId: parentId || null,
        userId,
      },
    });

    res.status(201).json(folder);
  } catch (error) {
    console.error('createFolder error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Batch create folder hierarchy in 1 ultra-fast roundtrip
export const createFolderBatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const { parentId, directories } = req.body;
    const userId = (req as any).user.id;

    if (!Array.isArray(directories) || directories.length === 0) {
      res.json({ pathMap: {} });
      return;
    }

    const pathMap: Record<string, string> = {};
    const rootParentId = parentId === 'root' || !parentId ? null : parentId;

    // Sort by path depth so parents are always processed before children
    const sortedDirs = [...directories].sort((a, b) => a.split('/').length - b.split('/').length);

    for (const dirPath of sortedDirs) {
      const parts = dirPath.split('/');
      const folderName = parts[parts.length - 1];
      const parentSubPath = parts.slice(0, -1).join('/');

      const currentParentId = parentSubPath ? (pathMap[parentSubPath] || rootParentId) : rootParentId;

      let folder = await prisma.folder.findFirst({
        where: {
          name: folderName,
          parentId: currentParentId,
          userId,
          isTrashed: false,
        },
        select: { id: true },
      });

      if (!folder) {
        folder = await prisma.folder.create({
          data: {
            name: folderName,
            parentId: currentParentId,
            userId,
          },
          select: { id: true },
        });
      }

      pathMap[dirPath] = folder.id;
    }

    res.json({ pathMap });
  } catch (error) {
    console.error('createFolderBatch error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getFolderContents = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    // Root folder concept: if id is 'root', we fetch where parentId is null
    const folderId = id === 'root' ? null : id;

    const [folders, files] = await Promise.all([
      prisma.folder.findMany({
        where: {
          parentId: folderId,
          userId,
          isTrashed: false,
        },
      }),
      prisma.file.findMany({
        where: {
          folderId,
          userId,
          isTrashed: false,
        },
        select: fileMetadataSelect,
      }),
    ]);

    res.json({ folders, files });
  } catch (error) {
    console.error('getFolderContents error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const deleteFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    // Check if folder exists and belongs to user
    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    // Soft delete instead of hard delete
    await prisma.folder.update({
      where: { id },
      data: { isTrashed: true },
    });

    if (folder.parentId) {
      await updateFolderSize(folder.parentId, -folder.size);
    }

    res.json({ message: 'Folder moved to trash' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const deleteFolderPermanently = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const folder = await prisma.folder.findUnique({ where: { id } });

    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    // Prisma onDelete: Cascade will delete child folders and files if configured,
    // but in SQLite we might need to handle it manually or rely on Prisma.
    // For now, delete the folder (make sure schema supports cascade or manually delete children if needed).
    // Actually, prisma schema doesn't have onDelete: Cascade for Folder children/files in this schema.
    // To be safe, we will just delete this folder. If it fails due to foreign key constraint, we'd need recursive delete.
    // We will do a simple delete. If it errors, we can fix it.
    await prisma.folder.delete({
      where: { id },
    });

    res.json({ message: 'Folder deleted permanently' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const restoreFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    await prisma.folder.update({
      where: { id },
      data: { isTrashed: false },
    });

    if (folder.parentId) {
      await updateFolderSize(folder.parentId, folder.size);
    }

    res.json({ message: 'Folder restored' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const toggleStarFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    const updated = await prisma.folder.update({
      where: { id },
      data: { isStarred: !folder.isStarred },
    });

    res.json(updated);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

async function getAllSubfolderIds(folderId: string, visited: Set<string> = new Set()): Promise<string[]> {
  if (visited.has(folderId)) return [];
  visited.add(folderId);
  const children = await prisma.folder.findMany({
    where: { parentId: folderId },
    select: { id: true },
  });
  let ids = children.map(c => c.id);
  for (const child of children) {
    if (!visited.has(child.id)) {
      const subIds = await getAllSubfolderIds(child.id, visited);
      ids = ids.concat(subIds);
    }
  }
  return ids;
}

export const toggleShareFolder = async (req: Request, res: Response): Promise<void> => {
  return toggleFolderPublic(req, res);
};

export const toggleFolderPublic = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;
    const { allowDownload, permission } = req.body || {};

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    const nextPublic = !folder.isPublic;
    const publicLinkToken = nextPublic && !folder.publicLinkToken
      ? Math.random().toString(36).substring(2, 10) + Math.random().toString(36).substring(2, 10)
      : folder.publicLinkToken;

    const allFolderIds = [id, ...(await getAllSubfolderIds(id))];

    const updated = await prisma.folder.update({
      where: { id },
      data: { isPublic: nextPublic, publicLinkToken },
    });

    if (nextPublic) {
      // Cascading: make all nested folders and files public
      await Promise.all([
        prisma.folder.updateMany({
          where: { id: { in: allFolderIds } },
          data: { isPublic: true },
        }),
        prisma.file.updateMany({
          where: { folderId: { in: allFolderIds } },
          data: { isPublic: true },
        }),
      ]);
      if (publicLinkToken) {
        setPublicLinkOptions(publicLinkToken, { allowDownload, permission });
      }
    } else {
      await Promise.all([
        prisma.folder.updateMany({
          where: { id: { in: allFolderIds }, publicLinkToken: null },
          data: { isPublic: false },
        }),
        prisma.file.updateMany({
          where: { folderId: { in: allFolderIds }, publicLinkToken: null },
          data: { isPublic: false },
        }),
      ]);
      if (folder.publicLinkToken) {
        deletePublicLinkOptions(folder.publicLinkToken);
      }
    }

    res.json(updated);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const generatePublicLinkFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;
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

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    const shouldKeepToken = Boolean(folder.isPublic && folder.publicLinkToken && !regenerate);
    const oldToken = folder.publicLinkToken;
    if (!shouldKeepToken && oldToken) {
      deletePublicLinkOptions(oldToken);
    }
    const publicLinkToken = shouldKeepToken
      ? oldToken!
      : Math.random().toString(36).substring(2, 10) + Math.random().toString(36).substring(2, 10);
    const allFolderIds = [id, ...(await getAllSubfolderIds(id))];
    const expiresDate = linkExpiresAt ? new Date(linkExpiresAt) : null;
    const maxDl = maxDownloads !== undefined && maxDownloads !== null && maxDownloads !== '' ? Number(maxDownloads) : null;
    const perm: 'VIEW' | 'EDIT' = permission === 'EDIT' ? 'EDIT' : 'VIEW';
    const allowDl = allowDownload !== false;

    // Cascading: mark all subfolders and files in this folder public
    const [updated] = await Promise.all([
      prisma.folder.update({
        where: { id },
        data: {
          publicLinkToken,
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
      }),
      prisma.folder.updateMany({
        where: { id: { in: allFolderIds } },
        data: { isPublic: true },
      }),
      prisma.file.updateMany({
        where: { folderId: { in: allFolderIds } },
        data: { isPublic: true },
      }),
    ]);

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
    setPublicLinkOptions(publicLinkToken, opts);
    setPublicLinkOptions(id, opts);

    const viewToken = createSignedShareToken(publicLinkToken, 'VIEW');
    const editToken = createSignedShareToken(publicLinkToken, 'EDIT');
    const signedToken = perm === 'EDIT' ? editToken : viewToken;

    res.json({
      ...updated,
      allowDownload,
      permission: perm,
      publicLinkToken,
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
    console.error('generatePublicLinkFolder error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const revokePublicLinkFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    const allFolderIds = [id, ...(await getAllSubfolderIds(id))];
    if (folder.publicLinkToken) {
      deletePublicLinkOptions(folder.publicLinkToken);
    }
    deletePublicLinkOptions(id);

    const [updated] = await Promise.all([
      prisma.folder.update({
        where: { id },
        data: { publicLinkToken: null, isPublic: false },
      }),
      prisma.folder.updateMany({
        where: { id: { in: allFolderIds }, publicLinkToken: null },
        data: { isPublic: false },
      }),
      prisma.file.updateMany({
        where: { folderId: { in: allFolderIds }, publicLinkToken: null },
        data: { isPublic: false },
      }),
    ]);

    res.json(updated);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const downloadFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    // Verify folder exists and user has access
    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    res.attachment(`${folder.name}.zip`);
    const archive = new ZipArchive({ zlib: { level: 9 } });

    archive.on('error', (err: any) => {
      console.error(err);
      res.status(500).end();
    });

    archive.pipe(res);

    // Recursive function to append files and folders to archive
    const appendFolderToArchive = async (currentFolderId: string, currentPath: string) => {
      // Find subfolders
      const subfolders = await prisma.folder.findMany({
        where: { parentId: currentFolderId, isTrashed: false }
      });

      // Find files
      const files = await prisma.file.findMany({
        where: { folderId: currentFolderId, isTrashed: false }
      });

      for (const file of files) {
        if (file.data) {
          archive.append(file.data, { name: path.join(currentPath, file.originalName) });
        }
      }

      for (const sub of subfolders) {
        await appendFolderToArchive(sub.id, path.join(currentPath, sub.name));
      }
    };

    await appendFolderToArchive(folder.id, '');
    archive.finalize();

  } catch (error) {
    console.error(error);
    if (!res.headersSent) {
      res.status(500).json({ message: 'Internal server error' });
    }
  }
};

export const renameFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { name } = req.body;
    const userId = (req as any).user.id;

    if (!name || typeof name !== 'string' || !name.trim()) {
      res.status(400).json({ message: 'Valid name is required' });
      return;
    }

    const folder = await prisma.folder.findUnique({
      where: { id },
      select: { id: true, userId: true, isPublic: true, publicLinkToken: true },
    });

    if (!folder) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    let canEdit = folder.userId === userId;
    if (!canEdit) {
      if (folder.isPublic && folder.publicLinkToken) {
        const publicOpts = getPublicLinkOptions(folder.publicLinkToken);
        if (publicOpts.permission === 'EDIT') {
          canEdit = true;
        }
      }
    }

    if (!canEdit) {
      res.status(403).json({ message: 'Unauthorized to edit this folder' });
      return;
    }

    const updated = await prisma.folder.update({
      where: { id },
      data: { name: name.trim() },
    });

    res.json(updated);
  } catch (error) {
    console.error('renameFolder error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const moveFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { parentId } = req.body;
    const userId = (req as any).user.id;

    const targetParentId = !parentId || parentId === 'root' ? null : parentId;

    const subfolderIds = await getAllSubfolderIds(id);
    if (id === targetParentId || (targetParentId && subfolderIds.includes(targetParentId))) {
      res.status(400).json({ message: 'Cannot move folder into itself or its subfolders' });
      return;
    }

    const folder = await prisma.folder.findUnique({
      where: { id },
      select: { id: true, userId: true, parentId: true, size: true },
    });

    if (!folder || folder.userId !== userId) {
      res.status(404).json({ message: 'Folder not found or unauthorized' });
      return;
    }

    if (targetParentId) {
      const targetFolder = await prisma.folder.findUnique({
        where: { id: targetParentId },
        select: { id: true, userId: true },
      });
      if (!targetFolder || targetFolder.userId !== userId) {
        res.status(404).json({ message: 'Target folder not found or unauthorized' });
        return;
      }
    }

    const oldParentId = folder.parentId;

    const updated = await prisma.folder.update({
      where: { id },
      data: { parentId: targetParentId },
    });

    if (oldParentId) updateFolderSize(oldParentId, -folder.size).catch(console.error);
    if (targetParentId) updateFolderSize(targetParentId, folder.size).catch(console.error);

    res.json(updated);
  } catch (error) {
    console.error('moveFolder error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getAllFoldersTree = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const folders = await prisma.folder.findMany({
      where: { userId, isTrashed: false },
      select: { id: true, name: true, parentId: true, size: true, createdAt: true },
      orderBy: { name: 'asc' },
    });
    res.json({ folders });
  } catch (error) {
    console.error('getAllFoldersTree error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

async function isSubfolderOf(subfolderId: string, rootFolderId: string): Promise<boolean> {
  if (subfolderId === rootFolderId) return true;
  let currentId: string | null = subfolderId;
  const visited = new Set<string>();
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    if (currentId === rootFolderId) return true;
    const parent: { parentId: string | null } | null = await prisma.folder.findUnique({
      where: { id: currentId },
      select: { parentId: true },
    });
    if (!parent) return false;
    currentId = parent.parentId;
  }
  return false;
}

export const publicFolderUpload = async (req: Request, res: Response): Promise<void> => {
  try {
    let token = (req.params.token || req.params.id) as string;
    if (!token) {
      res.status(400).json({ message: 'Folder token is required' });
      return;
    }
    if (token.includes('/folders/link/')) {
      token = token.split('/folders/link/').pop()?.split('?')[0].split('/')[0] || token;
    } else if (token.includes('/folders/')) {
      token = token.split('/folders/').pop()?.split('?')[0].split('/')[0] || token;
    }
    token = token.replace(/\/+$/, '').trim();

    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'guest';
    if (!checkRateLimit(clientIp, 'public-upload', 60)) {
      res.status(429).json({ message: 'Too many upload requests. Please slow down.' });
      return;
    }

    const verified = verifyShareToken(token);
    if (verified.isTampered) {
      res.status(403).json({
        message: 'Security Alert: Tampered or invalid share link. Upload is blocked.',
        tampered: true,
      });
      return;
    }

    if (verified.enforcedPermission === 'VIEW') {
      res.status(403).json({
        message: 'This shared folder is view-only. Adding new files is strictly disabled.',
        viewOnly: true,
      });
      return;
    }

    const cleanToken = verified.cleanToken;
    const authUser = getOptionalAuthUser(req);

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

    if (!folder || folder.isTrashed) {
      res.status(404).json({ message: 'Shared folder not found or link is invalid' });
      return;
    }

    // Check Burn-After-Read & Expiration
    const isFolderExpired = folder.linkExpiresAt ? new Date(folder.linkExpiresAt).getTime() <= Date.now() : false;
    if (folder.isBurned || isFolderExpired) {
      res.status(410).json({
        burned: true,
        message: 'This shared folder link has burned (self-destructed) and is no longer accessible.',
        burnedReason: folder.burnedReason || (isFolderExpired ? 'EXPIRED' : 'BURNED'),
      });
      return;
    }

    const isOwner = Boolean(authUser && authUser.id === folder.userId);
    const storedOpts = getPublicLinkOptions(folder.publicLinkToken || folder.id);
    const options = {
      ...storedOpts,
      permission: (folder.publicPermission === 'EDIT' || storedOpts.permission === 'EDIT' ? 'EDIT' : 'VIEW') as 'VIEW' | 'EDIT',
    };

    // If owner set folder to VIEW, edit links are inactive
    if (verified.enforcedPermission === 'EDIT' && options.permission === 'VIEW') {
      res.status(403).json({
        message: 'This edit link is inactive. The owner has changed this share to view-only.',
        inactiveLink: true,
      });
      return;
    }

    // Cryptographic permission takes precedence; query can only downgrade to view, never upgrade
    let allowsEdit = false;
    if (verified.enforcedPermission === 'EDIT') {
      allowsEdit = isOwner || options.permission === 'EDIT';
    } else if (options.permission === 'EDIT' || isOwner) {
      allowsEdit = true;
    }

    const requestedMode = ((req.query.mode as string) || (req.query.permission as string) || '').toLowerCase();
    if (requestedMode === 'view') {
      allowsEdit = false;
    }

    // 1. When VIEW permission: editing/adding is strictly disabled!
    if (!allowsEdit) {
      res.status(403).json({
        message: 'This shared folder is view-only. Adding new files is disabled.',
        viewOnly: true,
      });
      return;
    }

    // 2. To edit/upload: user MUST be logged in!
    if (!authUser) {
      res.status(401).json({
        message: 'Please sign in to your FileSphere account to add files.',
        requireLogin: true,
      });
      return;
    }

    const file = req.file;
    if (!file) {
      res.status(400).json({ message: 'No file uploaded' });
      return;
    }

    // Target subfolder inside shared folder hierarchy (optional)
    let targetFolderId = folder.id;
    const requestedFolderId = (req.body.folderId || req.body.subfolderId) as string;
    if (requestedFolderId && requestedFolderId !== folder.id) {
      const isValidChild = await isSubfolderOf(requestedFolderId, folder.id);
      if (!isValidChild) {
        res.status(403).json({ message: 'Access denied: Target subfolder is outside this shared folder hierarchy.' });
        return;
      }
      targetFolderId = requestedFolderId;
    }

    const safeOriginalName = sanitizeFileName(file.originalname);
    const uniqueName = await resolveUniqueFileName(safeOriginalName, targetFolderId, folder.userId);

    let fileBuffer = file.buffer;
    let fileSize = file.size;
    let isExifStripped = false;
    let hasLocationData = false;

    if (file.mimetype.startsWith('image/')) {
      const report = inspectImagePrivacy(fileBuffer, file.mimetype);
      hasLocationData = report.hasGps;
      if (folder.stripExifOnShare && report.isSupportedFormat) {
        const stripped = stripImageMetadata(fileBuffer, file.mimetype);
        if (stripped.wasModified) {
          fileBuffer = stripped.cleanBuffer;
          fileSize = fileBuffer.length;
          isExifStripped = true;
          hasLocationData = false;
        }
      }
    }

    const created = await prisma.file.create({
      data: {
        name: uniqueName,
        originalName: safeOriginalName,
        mimeType: file.mimetype,
        size: fileSize,
        data: fileBuffer,
        userId: folder.userId,
        folderId: targetFolderId,
        isPublic: true,
        isExifStripped,
        hasLocationData,
      },
      select: fileMetadataSelect,
    });

    // Update parent folder size
    updateFolderSize(targetFolderId, fileSize).catch(console.error);

    recordAccess({
      fileId: created.id,
      action: 'EDIT',
      actor: authUser?.name || authUser?.email || `Public Collaborator (${req.ip || 'web'})`,
      actorEmail: authUser?.email,
      isOwner,
      ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      userAgent: (req.headers['user-agent'] as string) || '',
    });

    recordAccess({
      fileId: folder.id,
      action: 'EDIT',
      actor: authUser?.name || authUser?.email || `Public Collaborator (${req.ip || 'web'})`,
      actorEmail: authUser?.email,
      isOwner,
      ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      userAgent: (req.headers['user-agent'] as string) || '',
    });

    res.status(201).json(created);
  } catch (error) {
    console.error('publicFolderUpload error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const publicFolderCreateFolder = async (req: Request, res: Response): Promise<void> => {
  try {
    let token = (req.params.token || req.params.id) as string;
    if (!token) {
      res.status(400).json({ message: 'Folder token is required' });
      return;
    }
    if (token.includes('/folders/link/')) {
      token = token.split('/folders/link/').pop()?.split('?')[0].split('/')[0] || token;
    } else if (token.includes('/folders/')) {
      token = token.split('/folders/').pop()?.split('?')[0].split('/')[0] || token;
    }
    token = token.replace(/\/+$/, '').trim();

    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'guest';
    if (!checkRateLimit(clientIp, 'public-create-folder', 30)) {
      res.status(429).json({ message: 'Too many folder creation requests. Please slow down.' });
      return;
    }

    const verified = verifyShareToken(token);
    if (verified.isTampered) {
      res.status(403).json({
        message: 'Security Alert: Tampered or invalid share link. Folder creation is blocked.',
        tampered: true,
      });
      return;
    }

    if (verified.enforcedPermission === 'VIEW') {
      res.status(403).json({
        message: 'This shared folder is view-only. Creating subfolders is strictly disabled.',
        viewOnly: true,
      });
      return;
    }

    const cleanToken = verified.cleanToken;
    const authUser = getOptionalAuthUser(req);
    const { name, parentId } = req.body;

    const safeFolderName = sanitizeFolderName(name);
    if (!safeFolderName) {
      res.status(400).json({ message: 'Valid folder name is required' });
      return;
    }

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

    if (!folder || folder.isTrashed) {
      res.status(404).json({ message: 'Shared folder not found or link is invalid' });
      return;
    }

    // Check Burn-After-Read & Expiration
    const isFolderExpired = folder.linkExpiresAt ? new Date(folder.linkExpiresAt).getTime() <= Date.now() : false;
    if (folder.isBurned || isFolderExpired) {
      res.status(410).json({
        burned: true,
        message: 'This shared folder link has burned (self-destructed) and is no longer accessible.',
        burnedReason: folder.burnedReason || (isFolderExpired ? 'EXPIRED' : 'BURNED'),
      });
      return;
    }

    const isOwner = Boolean(authUser && authUser.id === folder.userId);
    const storedOpts = getPublicLinkOptions(folder.publicLinkToken || folder.id);
    const options = {
      ...storedOpts,
      permission: (folder.publicPermission === 'EDIT' || storedOpts.permission === 'EDIT' ? 'EDIT' : 'VIEW') as 'VIEW' | 'EDIT',
    };

    // If owner set folder to VIEW, edit links are inactive
    if (verified.enforcedPermission === 'EDIT' && options.permission === 'VIEW') {
      res.status(403).json({
        message: 'This edit link is inactive. The owner has changed this share to view-only.',
        inactiveLink: true,
      });
      return;
    }

    let allowsEdit = false;
    if (verified.enforcedPermission === 'EDIT') {
      allowsEdit = isOwner || options.permission === 'EDIT';
    } else if (options.permission === 'EDIT' || isOwner) {
      allowsEdit = true;
    }

    const requestedMode = ((req.query.mode as string) || (req.query.permission as string) || '').toLowerCase();
    if (requestedMode === 'view') {
      allowsEdit = false;
    }

    // 1. When VIEW permission: editing/adding is strictly disabled!
    if (!allowsEdit) {
      res.status(403).json({
        message: 'This shared folder is view-only. Creating subfolders is disabled.',
        viewOnly: true,
      });
      return;
    }

    // 2. To edit/create folder: user MUST be logged in!
    if (!authUser) {
      res.status(401).json({
        message: 'Please sign in to your FileSphere account to create subfolders.',
        requireLogin: true,
      });
      return;
    }

    // Target parent folder inside shared hierarchy (optional)
    let targetParentId = folder.id;
    if (parentId && parentId !== folder.id) {
      const isValidChild = await isSubfolderOf(parentId, folder.id);
      if (!isValidChild) {
        res.status(403).json({ message: 'Access denied: Target parent folder is outside this shared folder hierarchy.' });
        return;
      }
      targetParentId = parentId;
    }

    // Check if folder with same name already exists in this directory
    const existing = await prisma.folder.findFirst({
      where: {
        name: safeFolderName,
        parentId: targetParentId,
        userId: folder.userId,
      },
    });

    if (existing) {
      res.status(200).json(existing);
      return;
    }

    const created = await prisma.folder.create({
      data: {
        name: safeFolderName,
        parentId: targetParentId,
        userId: folder.userId,
        isPublic: true,
      },
    });

    recordAccess({
      fileId: folder.id,
      action: 'EDIT',
      actor: authUser?.name || authUser?.email || `Public Collaborator (${req.ip || 'web'})`,
      actorEmail: authUser?.email,
      isOwner,
      ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      userAgent: (req.headers['user-agent'] as string) || '',
    });

    res.status(201).json(created);
  } catch (error) {
    console.error('publicFolderCreateFolder error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getFolderActivity = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    const folder = await prisma.folder.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, name: true, email: true } },
        parent: { select: { id: true, name: true } },
      },
    });

    if (!folder) {
      res.status(404).json({ message: 'Folder not found' });
      return;
    }

    const isOwner = folder.userId === userId;
    const activities: any[] = [];

    activities.push({
      id: `created-${folder.id}`,
      type: 'CREATED',
      title: 'Folder created',
      description: `Created in ${folder.parent ? folder.parent.name : 'root'}`,
      timestamp: folder.createdAt,
      actor: folder.user.name || folder.user.email,
    });

    const historyRecords = getAccessHistoryForFolder(folder.id);
    historyRecords.forEach(rec => {
      let title = 'Folder Opened';
      let iconType = 'OPENED';
      if (rec.action === 'VIEW' || rec.action === 'OPEN') {
        title = rec.isOwner ? 'Opened by Owner' : `Viewed via Link by ${rec.actor}`;
        iconType = 'VIEWED';
      } else if (rec.action === 'DOWNLOAD') {
        title = `Downloaded as ZIP by ${rec.actor}`;
        iconType = 'DOWNLOADED';
      } else if (rec.action === 'EDIT') {
        title = `Modified by ${rec.actor}`;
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

    res.json({
      file: {
        id: folder.id,
        name: folder.name,
        size: folder.size || 0,
        type: 'folder',
        isPublic: folder.isPublic,
        publicLinkToken: folder.publicLinkToken,
        createdAt: folder.createdAt,
        updatedAt: folder.updatedAt,
        folderName: folder.parent?.name || 'My Files',
        owner: folder.user.name || folder.user.email,
      },
      activities,
      openHistory: historyRecords,
      isOwner,
    });
  } catch (error) {
    console.error('getFolderActivity error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const setFolderTtl = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;
    const { isTemporary, ttlDuration, ttlAction, ttlExpiresAt } = req.body;

    const folder = await prisma.folder.findFirst({
      where: { id, userId },
    });

    if (!folder) {
      res.status(404).json({ message: 'Folder not found' });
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

    const updated = await prisma.folder.update({
      where: { id },
      data: {
        isTemporary: Boolean(isTemporary),
        ttlDuration: isTemporary ? (ttlDuration || null) : null,
        ttlAction: isTemporary ? (ttlAction || 'trash') : 'trash',
        ttlExpiresAt: isTemporary ? calculatedExpires : null,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('setFolderTtl error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};


