import { Request, Response } from 'express';
import path from 'path';
import prisma from '../config/db';
import transporter from '../config/mail';
import { fileMetadataSelect } from '../utils/fileSelect';
import { getPublicLinkOptions, createSignedShareToken } from '../utils/publicLinkStore';
import { computeBufferHash, categorizeByExtensionOrMime } from '../utils/fileSignature';
import { resolveUniqueFileName } from './files';
import { updateFolderSize } from '../utils/folderSize';

const getTrashedFolderIds = async (userId: string): Promise<Set<string>> => {
  const trashedFolders = await prisma.folder.findMany({
    where: { userId, isTrashed: true },
    select: { id: true }
  });

  if (trashedFolders.length === 0) {
    return new Set<string>();
  }

  const allFolders = await prisma.folder.findMany({
    where: { userId },
    select: { id: true, parentId: true, isTrashed: true }
  });

  const folderMap = new Map<string, { parentId: string | null; isTrashed: boolean }>();
  allFolders.forEach(f => {
    folderMap.set(f.id, { parentId: f.parentId, isTrashed: f.isTrashed });
  });

  const trashedIds = new Set<string>();

  const isAncestorTrashed = (folderId: string | null): boolean => {
    let currentId = folderId;
    while (currentId) {
      const node = folderMap.get(currentId);
      if (!node) break;
      if (node.isTrashed) return true;
      currentId = node.parentId;
    }
    return false;
  };

  allFolders.forEach(f => {
    if (f.isTrashed || isAncestorTrashed(f.parentId)) {
      trashedIds.add(f.id);
    }
  });

  return trashedIds;
};

export const getTrash = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;

    // Parallel execution for instant response (< 10ms)
    const [folders, files] = await Promise.all([
      prisma.folder.findMany({
        where: { userId, isTrashed: true },
      }),
      prisma.file.findMany({
        where: { userId, isTrashed: true },
        select: fileMetadataSelect,
      }),
    ]);

    res.json({ folders, files });
  } catch (error) {
    console.error('getTrash error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getStarred = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;

    // Parallel execution
    const [trashedFolderIds, folders, files] = await Promise.all([
      getTrashedFolderIds(userId),
      prisma.folder.findMany({
        where: { userId, isStarred: true, isTrashed: false },
      }),
      prisma.file.findMany({
        where: { userId, isStarred: true, isTrashed: false },
        select: fileMetadataSelect,
      }),
    ]);

    const filteredFolders = folders.filter(f => !trashedFolderIds.has(f.id));
    const filteredFiles = files.filter(f => !f.folderId || !trashedFolderIds.has(f.folderId));

    res.json({ folders: filteredFolders, files: filteredFiles });
  } catch (error) {
    console.error('getStarred error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

function parseSearchOperators(rawQuery: string) {
  const tokens = rawQuery.trim().split(/\s+/);
  const freeTextWords: string[] = [];
  let category: string | undefined;
  let ext: string | undefined;
  let minSize: number | undefined;
  let maxSize: number | undefined;
  let isStarred: boolean | undefined;
  let afterDate: Date | undefined;
  let beforeDate: Date | undefined;

  for (const token of tokens) {
    if (!token) continue;
    const lower = token.toLowerCase();

    if (lower.startsWith('type:')) {
      const val = lower.slice(5).trim();
      if (['image', 'images', 'img'].includes(val)) category = 'image';
      else if (['document', 'documents', 'doc', 'docs'].includes(val)) category = 'document';
      else if (['video', 'videos', 'movie', 'movies'].includes(val)) category = 'video';
      else if (['audio', 'music', 'sound', 'sounds'].includes(val)) category = 'audio';
      else if (['archive', 'archives', 'zip'].includes(val)) category = 'archive';
      else if (['code', 'dev', 'script', 'scripts'].includes(val)) category = 'code';
      else category = val;
      continue;
    }

    if (lower.startsWith('ext:')) {
      ext = lower.slice(4).replace(/^\./, '').trim();
      continue;
    }
    if (lower.startsWith('*.') && lower.length > 2) {
      ext = lower.slice(2).trim();
      continue;
    }

    if (lower === 'is:starred' || lower === 'starred:true') {
      isStarred = true;
      continue;
    }
    if (lower === 'starred:false') {
      isStarred = false;
      continue;
    }

    const sizeMatch = lower.match(/^([><]=?)([0-9.]+)(kb|mb|gb|b)?$/);
    if (sizeMatch) {
      const op = sizeMatch[1];
      const num = parseFloat(sizeMatch[2]);
      const unit = sizeMatch[3] || 'b';
      let multiplier = 1;
      if (unit === 'kb') multiplier = 1024;
      else if (unit === 'mb') multiplier = 1024 * 1024;
      else if (unit === 'gb') multiplier = 1024 * 1024 * 1024;
      const bytes = Math.round(num * multiplier);

      if (op === '>' || op === '>=') {
        minSize = bytes;
      } else if (op === '<' || op === '<=') {
        maxSize = bytes;
      }
      continue;
    }

    if (lower.startsWith('modified:')) {
      const timeframe = lower.slice(9);
      const now = new Date();
      if (timeframe === 'today') {
        afterDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (timeframe === 'week' || timeframe === 'last-week' || timeframe === 'this-week') {
        afterDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      } else if (timeframe === 'month' || timeframe === 'this-month') {
        afterDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      } else if (timeframe === 'year' || timeframe === 'this-year') {
        afterDate = new Date(now.getFullYear(), 0, 1);
      }
      continue;
    }

    if (lower.startsWith('after:')) {
      const d = new Date(lower.slice(6));
      if (!isNaN(d.getTime())) afterDate = d;
      continue;
    }

    if (lower.startsWith('before:')) {
      const d = new Date(lower.slice(7));
      if (!isNaN(d.getTime())) beforeDate = d;
      continue;
    }

    freeTextWords.push(token);
  }

  return {
    freeText: freeTextWords.join(' ').trim(),
    category,
    ext,
    minSize,
    maxSize,
    isStarred,
    afterDate,
    beforeDate,
  };
}

export const search = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const query = req.query.q as string;

    if (!query || !query.trim()) {
      res.status(400).json({ message: 'Query parameter "q" is required' });
      return;
    }

    const parsed = parseSearchOperators(query);

    // Build Prisma query conditions for File
    const fileWhere: any = {
      userId,
      isTrashed: false,
    };

    if (parsed.freeText) {
      fileWhere.name = { contains: parsed.freeText, mode: 'insensitive' };
    }

    if (parsed.ext) {
      fileWhere.name = {
        ...(fileWhere.name || {}),
        endsWith: '.' + parsed.ext,
        mode: 'insensitive',
      };
    }

    if (parsed.isStarred !== undefined) {
      fileWhere.isStarred = parsed.isStarred;
    }

    if (parsed.minSize !== undefined || parsed.maxSize !== undefined) {
      fileWhere.size = {};
      if (parsed.minSize !== undefined) fileWhere.size.gte = parsed.minSize;
      if (parsed.maxSize !== undefined) fileWhere.size.lte = parsed.maxSize;
    }

    if (parsed.afterDate || parsed.beforeDate) {
      fileWhere.createdAt = {};
      if (parsed.afterDate) fileWhere.createdAt.gte = parsed.afterDate;
      if (parsed.beforeDate) fileWhere.createdAt.lte = parsed.beforeDate;
    }

    // Build Folder query (only if user is not specifically filtering by file attributes like size/ext/type)
    const canSearchFolders = !parsed.category && !parsed.ext && parsed.minSize === undefined && parsed.maxSize === undefined;
    const folderWhere: any = {
      userId,
      isTrashed: false,
    };

    if (parsed.freeText) {
      folderWhere.name = { contains: parsed.freeText, mode: 'insensitive' };
    }
    if (parsed.isStarred !== undefined) {
      folderWhere.isStarred = parsed.isStarred;
    }
    if (parsed.afterDate || parsed.beforeDate) {
      folderWhere.createdAt = {};
      if (parsed.afterDate) folderWhere.createdAt.gte = parsed.afterDate;
      if (parsed.beforeDate) folderWhere.createdAt.lte = parsed.beforeDate;
    }

    const [trashedFolderIds, folders, files] = await Promise.all([
      getTrashedFolderIds(userId),
      canSearchFolders
        ? prisma.folder.findMany({
            where: folderWhere,
            include: { parent: { select: { name: true } } },
          })
        : Promise.resolve([]),
      prisma.file.findMany({
        where: fileWhere,
        select: {
          ...fileMetadataSelect,
          folder: { select: { name: true } },
        },
      }),
    ]);

    // If category filter is requested, filter files in memory using robust categorization
    let matchingFiles = files;
    if (parsed.category) {
      matchingFiles = files.filter(f => {
        const ext = path.extname(f.name).toLowerCase().replace('.', '');
        const cat = categorizeByExtensionOrMime(ext, f.mimeType);
        return cat === parsed.category;
      });
    }

    const filteredFolders = folders.filter(f => !trashedFolderIds.has(f.id));
    const filteredFiles = matchingFiles.filter(f => !f.folderId || !trashedFolderIds.has(f.folderId));

    res.json({
      folders: filteredFolders,
      files: filteredFiles,
      parsedQuery: parsed,
    });
  } catch (error) {
    console.error('search error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getShared = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const scope = (req.query.scope as string) || 'all'; // 'all' | 'with-me' | 'by-me'

    const trashedFolderIdsPromise = getTrashedFolderIds(userId);

    // 1. Files shared with me by others
    const sharedWithMePromise = (scope === 'all' || scope === 'with-me')
      ? prisma.fileShare.findMany({
          where: { userId },
          include: {
            file: { select: fileMetadataSelect },
            sharedBy: { select: { id: true, name: true, email: true } },
          },
        })
      : Promise.resolve([]);

    // 2. Files shared by me to others
    const sharedByMeUserPromise = (scope === 'all' || scope === 'by-me')
      ? prisma.fileShare.findMany({
          where: { sharedById: userId },
          include: {
            file: { select: fileMetadataSelect },
            user: { select: { id: true, name: true, email: true } },
          },
        })
      : Promise.resolve([]);

    // 3. Public files & folders owned by me
    const publicFoldersPromise = (scope === 'all' || scope === 'by-me')
      ? prisma.folder.findMany({
          where: { userId, isPublic: true, isTrashed: false },
        })
      : Promise.resolve([]);

    const publicFilesPromise = (scope === 'all' || scope === 'by-me')
      ? prisma.file.findMany({
          where: { userId, isPublic: true, isTrashed: false },
          select: fileMetadataSelect,
        })
      : Promise.resolve([]);

    const [trashedFolderIds, sharedWithMe, sharedByMeUser, publicFolders, publicFiles] = await Promise.all([
      trashedFolderIdsPromise,
      sharedWithMePromise,
      sharedByMeUserPromise,
      publicFoldersPromise,
      publicFilesPromise,
    ]);

    // Format files shared with me
    const withMeFiles = sharedWithMe
      .filter(s => s.file && !s.file.isTrashed)
      .map(s => ({
        ...s.file,
        shareScope: 'with-me',
        sharedBy: s.sharedBy.name || s.sharedBy.email,
        sharedByEmail: s.sharedBy.email,
        permission: s.permission,
        sharedAt: s.createdAt,
      }));

    // Format files shared by me to users
    const byMeDirectFiles = sharedByMeUser
      .filter(s => s.file && !s.file.isTrashed)
      .map(s => ({
        ...s.file,
        shareScope: 'by-me',
        sharedWithUser: s.user.name || s.user.email,
        sharedWithEmail: s.user.email,
        permission: s.permission,
        sharedAt: s.createdAt,
      }));

    // Format public files (shared by me via public link)
    const byMePublicFiles = publicFiles.map(f => ({
      ...f,
      shareScope: 'by-me',
      isPublic: true,
      sharedWithUser: 'Anyone with link',
      permission: 'VIEW',
      sharedAt: f.updatedAt || f.createdAt,
    }));

    // Deduplicate / aggregate by scope
    const allFilesMap = new Map();
    if (scope === 'with-me') {
      withMeFiles.forEach(f => allFilesMap.set(f.id, f));
    } else if (scope === 'by-me') {
      byMePublicFiles.forEach(f => allFilesMap.set(f.id, f));
      byMeDirectFiles.forEach(f => allFilesMap.set(f.id, f));
    } else {
      byMePublicFiles.forEach(f => allFilesMap.set(f.id, f));
      byMeDirectFiles.forEach(f => allFilesMap.set(f.id, f));
      withMeFiles.forEach(f => allFilesMap.set(f.id, f));
    }

    const files = Array.from(allFilesMap.values());
    const filteredFolders = publicFolders.filter(f => !trashedFolderIds.has(f.id));
    const filteredFiles = files.filter(f => !f.folderId || !trashedFolderIds.has(f.folderId));

    res.json({ folders: filteredFolders, files: filteredFiles });
  } catch (error) {
    console.error('getShared error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getStorage = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;

    const [trashedFolderIds, files] = await Promise.all([
      getTrashedFolderIds(userId),
      prisma.file.findMany({
        where: { userId, isTrashed: false },
        select: fileMetadataSelect,
        orderBy: { size: 'desc' },
      }),
    ]);

    const filteredFiles = files.filter(f => !f.folderId || !trashedFolderIds.has(f.folderId));

    res.json({ folders: [], files: filteredFiles });
  } catch (error) {
    console.error('getStorage error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getStorageStats = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;

    const [trashedFolderIds, files] = await Promise.all([
      getTrashedFolderIds(userId),
      prisma.file.findMany({
        where: { userId, isTrashed: false },
        select: { size: true, mimeType: true, folderId: true },
      }),
    ]);

    const filteredFiles = files.filter(f => !f.folderId || !trashedFolderIds.has(f.folderId));

    let images = 0, imagesCount = 0;
    let videos = 0, videosCount = 0;
    let documents = 0, documentsCount = 0;
    let other = 0, otherCount = 0;
    let totalBytes = 0;

    filteredFiles.forEach(f => {
      const s = f.size || 0;
      totalBytes += s;
      const type = f.mimeType || '';

      if (type.startsWith('image/')) {
        images += s;
        imagesCount++;
      } else if (type.startsWith('video/')) {
        videos += s;
        videosCount++;
      } else if (type.includes('pdf') || type.includes('document') || type.includes('text')) {
        documents += s;
        documentsCount++;
      } else {
        other += s;
        otherCount++;
      }
    });

    const breakdown = [
      { label: 'Images', size: images, count: imagesCount, color: '#007BFF' },
      { label: 'Videos', size: videos, count: videosCount, color: '#28A745' },
      { label: 'Documents', size: documents, count: documentsCount, color: '#FFC107' },
      { label: 'Other', size: other, count: otherCount, color: '#6C757D' },
    ].filter(item => item.count > 0);

    res.json({
      usedBytes: totalBytes,
      limitBytes: 10 * 1024 * 1024 * 1024,
      breakdown,
    });
  } catch (error) {
    console.error('getStorageStats error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getRecent = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;

    const [trashedFolderIds, files] = await Promise.all([
      getTrashedFolderIds(userId),
      prisma.file.findMany({
        where: { userId, isTrashed: false },
        select: {
          ...fileMetadataSelect,
          folder: { select: { name: true } },
        },
        orderBy: { lastAccessed: 'desc' },
        take: 50,
      }),
    ]);

    const filteredFiles = files
      .filter(f => !f.folderId || !trashedFolderIds.has(f.folderId))
      .slice(0, 20);

    res.json({ folders: [], files: filteredFiles });
  } catch (error) {
    console.error('getRecent error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const shareFileWithUser = async (req: Request, res: Response): Promise<void> => {
  try {
    const fileId = req.params.id as string;
    const { email, permission } = req.body;
    const sharedById = (req as any).user.id;

    if (!email || !email.includes('@')) {
      res.status(400).json({ message: 'Please provide a valid email address' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();

    const file = await prisma.file.findUnique({
      where: { id: fileId },
      select: { id: true, name: true, originalName: true, userId: true },
    });

    if (!file || file.userId !== sharedById) {
      res.status(404).json({ message: 'File not found or unauthorized' });
      return;
    }

    // 1. Find or auto-provision account for recipient so file is waiting in their account immediately!
    let targetUser = await prisma.user.findUnique({
      where: { email: cleanEmail },
      select: { id: true, name: true, email: true },
    });

    let isNewUser = false;
    if (!targetUser) {
      targetUser = await prisma.user.create({
        data: {
          email: cleanEmail,
          name: cleanEmail.split('@')[0],
          role: 'User',
        },
        select: { id: true, name: true, email: true },
      });
      isNewUser = true;
    }

    const sharingUser = await prisma.user.findUnique({
      where: { id: sharedById },
      select: { name: true, email: true },
    });

    const sharingUserIdentifier = sharingUser?.name || sharingUser?.email || 'A user';

    // 2. Upsert FileShare record
    const fileShare = await prisma.fileShare.upsert({
      where: {
        fileId_userId: { fileId, userId: targetUser.id },
      },
      update: {
        permission: permission || 'VIEW',
      },
      create: {
        fileId,
        userId: targetUser.id,
        sharedById,
        permission: permission || 'VIEW',
      },
    });

    const clientUrl = (process.env.CLIENT_URL || (req.headers.origin as string) || 'http://localhost:5173').replace(/\/$/, '');
    const directAccessUrl = `${clientUrl}/shared-with-me`;

    // 3. Send email notification in background
    if (process.env.SMTP_USER) {
      transporter.sendMail({
        from: `"FileSphere" <${process.env.SMTP_USER}>`,
        to: cleanEmail,
        subject: `File shared with you: ${file.originalName || file.name}`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background: #F4F1EA; color: #2B2A26;">
            <div style="background: #FFFFFF; border-radius: 14px; padding: 32px; border: 1px solid #DEDACD;">
              <h2 style="font-family: Georgia, serif; color: #2F4E3B; margin-top: 0;">FileSphere File Sharing</h2>
              <p>Hello <b>${targetUser.name}</b>,</p>
              <p><b>${sharingUserIdentifier}</b> has shared a file with your account:</p>
              <div style="background: #ECE7DC; padding: 16px; border-radius: 8px; margin: 20px 0;">
                <div style="font-size: 16px; font-weight: bold; color: #2B2A26;">📄 ${file.originalName || file.name}</div>
                <div style="font-size: 13px; color: #5C5A52; margin-top: 4px;">Access permission: <b>${permission || 'VIEW'}</b></div>
              </div>
              <p style="margin: 24px 0;">
                <a href="${directAccessUrl}" style="background: #3F6B4F; color: #FFFFFF; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; display: inline-block;">
                  Open File in FileSphere
                </a>
              </p>
              ${isNewUser ? `<p style="font-size: 12px; color: #5C5A52;">An account was prepared for ${cleanEmail}. You can sign in or set a password anytime.</p>` : ''}
            </div>
            <div style="text-align: center; font-size: 11px; color: #5C5A52; margin-top: 16px;">
              FileSphere Distributed Storage Architecture
            </div>
          </div>
        `,
      }).then(() => {
        console.log(`Share email successfully sent to ${cleanEmail}`);
      }).catch(emailErr => {
        console.error('Failed to send share email:', emailErr);
      });
    } else {
      console.log(`[Dev Simulation] Share notification for ${cleanEmail}: ${directAccessUrl}`);
    }

    res.json({
      message: `File shared with ${cleanEmail} successfully!`,
      fileShare,
      emailSent: !!process.env.SMTP_USER,
      isNewUser,
      targetUser: { name: targetUser.name, email: targetUser.email },
      accessUrl: directAccessUrl,
    });
  } catch (error) {
    console.error('shareFileWithUser error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getItemShares = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const userId = (req as any).user.id;

    // Ultra-fast parallel lookup for file or folder
    const [file, folder] = await Promise.all([
      prisma.file.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          userId: true,
          isPublic: true,
          publicLinkToken: true,
          publicPermission: true,
          allowDownload: true,
          user: { select: { id: true, name: true, email: true } },
          shares: {
            include: {
              user: { select: { id: true, name: true, email: true } },
            },
          },
        },
      }),
      prisma.folder.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          userId: true,
          isPublic: true,
          publicLinkToken: true,
          publicPermission: true,
          allowDownload: true,
          user: { select: { id: true, name: true, email: true } },
        },
      }),
    ]);

    if (file) {
      if (file.userId !== userId) {
        res.status(403).json({ message: 'Unauthorized' });
        return;
      }
      const fileOpts = getPublicLinkOptions(file.publicLinkToken || file.id);
      const perm = (file.publicPermission === 'EDIT' || fileOpts.permission === 'EDIT') ? 'EDIT' : 'VIEW';
      const allowDl = file.allowDownload === false ? false : fileOpts.allowDownload !== false;
      const baseToken = file.publicLinkToken || file.id;
      const viewToken = createSignedShareToken(baseToken, 'VIEW');
      const editToken = createSignedShareToken(baseToken, 'EDIT');
      const signedToken = perm === 'EDIT' ? editToken : viewToken;

      res.json({
        owner: file.user,
        isPublic: file.isPublic,
        publicLinkToken: file.publicLinkToken,
        signedToken,
        viewToken,
        editToken,
        permission: perm,
        allowDownload: allowDl,
        shares: file.shares.map(s => ({
          id: s.id,
          userId: s.userId,
          user: s.user,
          permission: s.permission,
          createdAt: s.createdAt,
        })),
      });
      return;
    }

    if (folder) {
      if (folder.userId !== userId) {
        res.status(403).json({ message: 'Unauthorized' });
        return;
      }
      const folderOpts = getPublicLinkOptions(folder.publicLinkToken || folder.id);
      const perm = (folder.publicPermission === 'EDIT' || folderOpts.permission === 'EDIT') ? 'EDIT' : 'VIEW';
      const allowDl = folder.allowDownload === false ? false : folderOpts.allowDownload !== false;
      const baseToken = folder.publicLinkToken || folder.id;
      const viewToken = createSignedShareToken(baseToken, 'VIEW');
      const editToken = createSignedShareToken(baseToken, 'EDIT');
      const signedToken = perm === 'EDIT' ? editToken : viewToken;

      res.json({
        owner: folder.user,
        isPublic: folder.isPublic,
        publicLinkToken: folder.publicLinkToken,
        signedToken,
        viewToken,
        editToken,
        permission: perm,
        allowDownload: allowDl,
        shares: [],
      });
      return;
    }

    res.status(404).json({ message: 'Item not found' });
  } catch (error) {
    console.error('getItemShares error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const revokeShare = async (req: Request, res: Response): Promise<void> => {
  try {
    const shareId = req.params.shareId as string;
    const userId = (req as any).user.id;

    const fileShare = await prisma.fileShare.findUnique({
      where: { id: shareId },
      include: { file: { select: { userId: true } } },
    });

    if (!fileShare || fileShare.file.userId !== userId) {
      res.status(403).json({ message: 'Unauthorized or share not found' });
      return;
    }

    await prisma.fileShare.delete({ where: { id: shareId } });
    res.json({ message: 'Collaborator access revoked successfully' });
  } catch (error) {
    console.error('revokeShare error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const updateSharePermission = async (req: Request, res: Response): Promise<void> => {
  try {
    const shareId = req.params.shareId as string;
    const { permission } = req.body;
    const userId = (req as any).user.id;

    const fileShare = await prisma.fileShare.findUnique({
      where: { id: shareId },
      include: { file: { select: { userId: true } } },
    });

    if (!fileShare || fileShare.file.userId !== userId) {
      res.status(403).json({ message: 'Unauthorized or share not found' });
      return;
    }

    const updated = await prisma.fileShare.update({
      where: { id: shareId },
      data: { permission: permission === 'EDIT' ? 'EDIT' : 'VIEW' },
    });

    res.json(updated);
  } catch (error) {
    console.error('updateSharePermission error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

function formatSize(bytes: number): string {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

// -----------------------------------------------------------------------
// 1. DUPLICATE FILE DETECTION & STORAGE CLEANER (Inspired by Mise)
// -----------------------------------------------------------------------

export const getDuplicates = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;

    const files = await prisma.file.findMany({
      where: {
        userId,
        isTrashed: false,
        size: { gt: 0 },
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        mimeType: true,
        size: true,
        contentHash: true,
        folderId: true,
        data: true,
        createdAt: true,
        lastAccessed: true,
        folder: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Backfill any missing contentHash if data buffer is present
    const filesNeedingHash = files.filter(f => !f.contentHash && f.data);
    if (filesNeedingHash.length > 0) {
      await Promise.all(
        filesNeedingHash.map(async (f) => {
          const hash = computeBufferHash(f.data!);
          f.contentHash = hash;
          await prisma.file.update({
            where: { id: f.id },
            data: { contentHash: hash },
            select: { id: true },
          }).catch(console.error);
        })
      );
    }

    // Group files by contentHash
    const hashMap = new Map<string, typeof files>();
    for (const f of files) {
      if (!f.contentHash) continue;
      const list = hashMap.get(f.contentHash) || [];
      list.push(f);
      hashMap.set(f.contentHash, list);
    }

    const groups: Array<{
      contentHash: string;
      fileName: string;
      mimeType: string;
      size: number;
      count: number;
      reclaimableBytes: number;
      files: Array<{
        id: string;
        name: string;
        originalName: string;
        folderId: string | null;
        folderName: string;
        size: number;
        mimeType: string;
        createdAt: Date;
        lastAccessed: Date;
      }>;
    }> = [];

    let totalDuplicateFiles = 0;
    let totalReclaimableBytes = 0;

    for (const [hash, groupFiles] of hashMap.entries()) {
      if (groupFiles.length > 1) {
        const sizePerCopy = groupFiles[0].size;
        const wasted = (groupFiles.length - 1) * sizePerCopy;
        totalDuplicateFiles += groupFiles.length - 1;
        totalReclaimableBytes += wasted;

        groups.push({
          contentHash: hash,
          fileName: groupFiles[0].name,
          mimeType: groupFiles[0].mimeType,
          size: sizePerCopy,
          count: groupFiles.length,
          reclaimableBytes: wasted,
          files: groupFiles.map((gf) => ({
            id: gf.id,
            name: gf.name,
            originalName: gf.originalName,
            folderId: gf.folderId,
            folderName: gf.folder?.name || 'Root Drive',
            size: gf.size,
            mimeType: gf.mimeType,
            createdAt: gf.createdAt,
            lastAccessed: gf.lastAccessed,
          })),
        });
      }
    }

    // Sort largest space wasters first
    groups.sort((a, b) => b.reclaimableBytes - a.reclaimableBytes);

    res.json({
      groups,
      totalDuplicateGroups: groups.length,
      totalDuplicateFiles,
      totalReclaimableBytes,
      totalReclaimableFormatted: formatSize(totalReclaimableBytes),
    });
  } catch (error) {
    console.error('getDuplicates error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const cleanupDuplicates = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const { keep = 'oldest', fileIds, mode = 'trash' } = req.body;

    let targetFileIds: string[] = [];

    if (Array.isArray(fileIds) && fileIds.length > 0) {
      targetFileIds = fileIds;
    } else {
      const files = await prisma.file.findMany({
        where: { userId, isTrashed: false, size: { gt: 0 } },
        select: { id: true, contentHash: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      });

      const hashMap = new Map<string, typeof files>();
      for (const f of files) {
        if (!f.contentHash) continue;
        const list = hashMap.get(f.contentHash) || [];
        list.push(f);
        hashMap.set(f.contentHash, list);
      }

      for (const groupFiles of hashMap.values()) {
        if (groupFiles.length > 1) {
          if (keep === 'newest') {
            const toRemove = groupFiles.slice(0, groupFiles.length - 1);
            targetFileIds.push(...toRemove.map(f => f.id));
          } else {
            const toRemove = groupFiles.slice(1);
            targetFileIds.push(...toRemove.map(f => f.id));
          }
        }
      }
    }

    if (targetFileIds.length === 0) {
      res.json({ success: true, count: 0, reclaimedBytes: 0, message: 'No duplicate files to clean.' });
      return;
    }

    const filesToClean = await prisma.file.findMany({
      where: { id: { in: targetFileIds }, userId },
      select: { id: true, size: true, folderId: true },
    });

    const reclaimedBytes = filesToClean.reduce((acc, f) => acc + f.size, 0);

    if (mode === 'permanent') {
      await prisma.file.deleteMany({
        where: { id: { in: filesToClean.map(f => f.id) } },
      });
    } else {
      await prisma.file.updateMany({
        where: { id: { in: filesToClean.map(f => f.id) } },
        data: { isTrashed: true },
      });
    }

    for (const f of filesToClean) {
      if (f.folderId) {
        updateFolderSize(f.folderId, -f.size).catch(console.error);
      }
    }

    res.json({
      success: true,
      count: filesToClean.length,
      reclaimedBytes,
      message: `Cleaned up ${filesToClean.length} duplicate file(s) and reclaimed ${formatSize(reclaimedBytes)}.`,
    });
  } catch (error) {
    console.error('cleanupDuplicates error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// -----------------------------------------------------------------------
// 2. SMART AUTO-ORGANIZER (Plan Preview & Safe Execution)
// -----------------------------------------------------------------------

function getTargetFolderName(fileName: string, mimeType?: string, strategy: 'by-type' | 'by-date' = 'by-type', createdAt?: Date): string {
  if (strategy === 'by-date' && createdAt) {
    const d = new Date(createdAt);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  const ext = path.extname(fileName).toLowerCase().replace('.', '');
  const m = (mimeType || '').toLowerCase();

  if (m.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'].includes(ext)) {
    return 'Images';
  }
  if (['xls', 'xlsx', 'csv', 'ods'].includes(ext) || m.includes('spreadsheet') || m.includes('excel')) {
    return 'Spreadsheets';
  }
  if (['ppt', 'pptx', 'key'].includes(ext) || m.includes('presentation') || m.includes('powerpoint')) {
    return 'Presentations';
  }
  if (['pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'pages', 'epub'].includes(ext) || m.includes('pdf') || m.includes('word') || m.includes('document')) {
    return 'Documents';
  }
  if (m.startsWith('video/') || ['mp4', 'mkv', 'avi', 'mov', 'webm', 'wmv'].includes(ext)) {
    return 'Videos';
  }
  if (m.startsWith('audio/') || ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac'].includes(ext)) {
    return 'Audio';
  }
  if (m.includes('zip') || m.includes('tar') || m.includes('compressed') || ['zip', 'rar', '7z', 'tar', 'gz', 'bz2'].includes(ext)) {
    return 'Archives';
  }
  if (['js', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'cpp', 'cs', 'go', 'rs', 'php', 'html', 'css', 'json', 'sql', 'sh', 'dart'].includes(ext)) {
    return 'Code & Data';
  }
  return 'Other Files';
}

export const getOrganizePlan = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const { folderId, strategy = 'by-type' } = req.body;
    const targetFolderId = folderId && folderId !== 'root' ? folderId : null;

    // Get all files in this specific folder
    const files = await prisma.file.findMany({
      where: {
        userId,
        isTrashed: false,
        folderId: targetFolderId,
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        mimeType: true,
        size: true,
        createdAt: true,
        folderId: true,
      },
      orderBy: { name: 'asc' },
    });

    const moves: Array<{
      fileId: string;
      fileName: string;
      size: number;
      mimeType: string;
      targetFolderName: string;
    }> = [];

    const bucketMap = new Map<string, { count: number; size: number; files: Array<{ id: string; name: string; size: number; mimeType: string }> }>();

    for (const f of files) {
      const targetFolder = getTargetFolderName(f.name, f.mimeType, strategy, f.createdAt);
      moves.push({
        fileId: f.id,
        fileName: f.name,
        size: f.size,
        mimeType: f.mimeType,
        targetFolderName: targetFolder,
      });

      const b = bucketMap.get(targetFolder) || { count: 0, size: 0, files: [] };
      b.count += 1;
      b.size += f.size;
      b.files.push({ id: f.id, name: f.name, size: f.size, mimeType: f.mimeType });
      bucketMap.set(targetFolder, b);
    }

    const buckets = Array.from(bucketMap.entries()).map(([name, data]) => ({
      name,
      count: data.count,
      size: data.size,
      sizeFormatted: formatSize(data.size),
      files: data.files,
    }));

    buckets.sort((a, b) => b.count - a.count);

    const totalFiles = moves.length;
    const totalSize = moves.reduce((sum, m) => sum + m.size, 0);

    res.json({
      folderId: targetFolderId,
      strategy,
      totalFiles,
      totalSize,
      totalSizeFormatted: formatSize(totalSize),
      buckets,
      moves,
    });
  } catch (error) {
    console.error('getOrganizePlan error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const executeOrganize = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const { folderId, strategy = 'by-type', fileIds } = req.body;
    const targetFolderId = folderId && folderId !== 'root' ? folderId : null;

    const fileWhere: any = {
      userId,
      isTrashed: false,
      folderId: targetFolderId,
    };

    if (Array.isArray(fileIds) && fileIds.length > 0) {
      fileWhere.id = { in: fileIds };
    }

    const files = await prisma.file.findMany({
      where: fileWhere,
      select: {
        id: true,
        name: true,
        originalName: true,
        mimeType: true,
        size: true,
        createdAt: true,
      },
    });

    if (files.length === 0) {
      res.json({ success: true, movedCount: 0, message: 'No files to organize.' });
      return;
    }

    // Determine target folder names
    const folderNameToFiles = new Map<string, typeof files>();
    for (const f of files) {
      const folderName = getTargetFolderName(f.name, f.mimeType, strategy, f.createdAt);
      const list = folderNameToFiles.get(folderName) || [];
      list.push(f);
      folderNameToFiles.set(folderName, list);
    }

    // Ensure all target folders exist under parent targetFolderId
    const folderNameToId = new Map<string, string>();
    const createdFolders: string[] = [];

    for (const folderName of folderNameToFiles.keys()) {
      let folder = await prisma.folder.findFirst({
        where: {
          name: folderName,
          parentId: targetFolderId,
          userId,
          isTrashed: false,
        },
      });

      if (!folder) {
        folder = await prisma.folder.create({
          data: {
            name: folderName,
            parentId: targetFolderId,
            userId,
          },
        });
        createdFolders.push(folderName);
      }
      folderNameToId.set(folderName, folder.id);
    }

    // Safely move files into their respective folders with collision resolution
    let movedCount = 0;
    for (const [folderName, groupFiles] of folderNameToFiles.entries()) {
      const destinationFolderId = folderNameToId.get(folderName)!;

      for (const f of groupFiles) {
        const safeName = await resolveUniqueFileName(f.name, destinationFolderId, userId);
        await prisma.file.update({
          where: { id: f.id },
          data: {
            folderId: destinationFolderId,
            name: safeName,
          },
        });

        // Update target folder size
        updateFolderSize(destinationFolderId, f.size).catch(console.error);
        movedCount++;
      }
    }

    // If source folder was a subfolder, subtract sizes
    if (targetFolderId) {
      const totalMovedSize = files.reduce((acc, f) => acc + f.size, 0);
      updateFolderSize(targetFolderId, -totalMovedSize).catch(console.error);
    }

    res.json({
      success: true,
      movedCount,
      createdFolders,
      message: `Successfully organized ${movedCount} file(s) into ${folderNameToFiles.size} categorised folder(s).`,
    });
  } catch (error) {
    console.error('executeOrganize error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};
