import { Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import prisma from '../config/db';
import { resolveUniqueFileName } from './files';
import { updateFolderSize } from '../utils/folderSize';
import { inspectFileSignature, computeBufferHash } from '../utils/fileSignature';
import { inspectImagePrivacy } from '../utils/exifStripper';
import { checkRateLimit } from '../utils/security';

/**
 * Create a new Anonymous Blind Drop Box for a specific folder.
 * Authenticated owner route.
 */
export const createDropBox = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const {
      folderId,
      title,
      description,
      maxFileSizeMb = 2048,
      maxUploads,
      expiresAt,
      password,
    } = req.body;

    if (!folderId || !title) {
      res.status(400).json({ message: 'folderId and title are required' });
      return;
    }

    // Verify folder ownership
    const folder = await prisma.folder.findFirst({
      where: { id: folderId, userId, isTrashed: false },
      select: { id: true, name: true },
    });

    if (!folder) {
      res.status(404).json({ message: 'Folder not found or you do not have permission' });
      return;
    }

    const token = crypto.randomBytes(16).toString('hex');
    let passwordHash: string | null = null;
    if (password && typeof password === 'string' && password.trim().length > 0) {
      passwordHash = await bcrypt.hash(password.trim(), 10);
    }

    const dropBox = await prisma.dropBox.create({
      data: {
        token,
        title: title.trim(),
        description: description ? description.trim() : null,
        folderId,
        userId,
        maxFileSizeMb: maxFileSizeMb ? Number(maxFileSizeMb) : 2048,
        maxUploads: maxUploads ? Number(maxUploads) : null,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        passwordHash,
      },
      include: {
        folder: {
          select: { id: true, name: true },
        },
      },
    });

    res.status(201).json({
      ...dropBox,
      hasPassword: !!passwordHash,
      dropUrl: `/drop/${token}`,
    });
  } catch (error) {
    console.error('createDropBox error:', error);
    res.status(500).json({ message: 'Internal server error creating drop box' });
  }
};

/**
 * List all Drop Boxes created by the authenticated user.
 */
export const getUserDropBoxes = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;

    const dropBoxes = await prisma.dropBox.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        folder: {
          select: { id: true, name: true },
        },
      },
    });

    const sanitized = dropBoxes.map((db) => ({
      id: db.id,
      token: db.token,
      title: db.title,
      description: db.description,
      folderId: db.folderId,
      folderName: db.folder.name,
      isActive: db.isActive,
      maxFileSizeMb: db.maxFileSizeMb,
      maxUploads: db.maxUploads,
      uploadCount: db.uploadCount,
      expiresAt: db.expiresAt,
      hasPassword: !!db.passwordHash,
      createdAt: db.createdAt,
      dropUrl: `/drop/${db.token}`,
    }));

    res.json(sanitized);
  } catch (error) {
    console.error('getUserDropBoxes error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Toggle Drop Box active status.
 */
export const toggleDropBoxStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const { id } = req.params;

    const dropBox = await prisma.dropBox.findFirst({
      where: { id: id as string, userId },
    });

    if (!dropBox) {
      res.status(404).json({ message: 'Drop box not found' });
      return;
    }

    const updated = await prisma.dropBox.update({
      where: { id: dropBox.id },
      data: { isActive: !dropBox.isActive },
    });

    res.json(updated);
  } catch (error) {
    console.error('toggleDropBoxStatus error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Delete a Drop Box.
 */
export const deleteDropBox = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user.id;
    const { id } = req.params;

    const dropBox = await prisma.dropBox.findFirst({
      where: { id: id as string, userId },
    });

    if (!dropBox) {
      res.status(404).json({ message: 'Drop box not found' });
      return;
    }

    await prisma.dropBox.delete({
      where: { id: dropBox.id },
    });

    res.json({ message: 'Drop box deleted successfully' });
  } catch (error) {
    console.error('deleteDropBox error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * PUBLIC: Get Drop Box Portal Info (Blind Security).
 * Recipient NEVER sees files or directory contents!
 */
export const getDropBoxPublicInfo = async (req: Request, res: Response): Promise<void> => {
  try {
    const token = req.params.token as string;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

    if (!checkRateLimit(clientIp, 'drop_info', 100)) {
      res.status(429).json({ message: 'Too many requests. Please wait a minute.' });
      return;
    }

    const dropBox = await prisma.dropBox.findUnique({
      where: { token },
      include: {
        user: {
          select: { name: true, email: true },
        },
      },
    });

    if (!dropBox || !dropBox.isActive) {
      res.status(404).json({ message: 'This Drop Box link is invalid or has been closed by the owner.' });
      return;
    }

    // Check expiration
    if (dropBox.expiresAt && new Date(dropBox.expiresAt).getTime() < Date.now()) {
      res.status(410).json({
        message: 'This Drop Box link has expired and is no longer accepting uploads.',
        expired: true,
      });
      return;
    }

    // Check quota
    if (dropBox.maxUploads && dropBox.uploadCount >= dropBox.maxUploads) {
      res.status(410).json({
        message: 'This Drop Box has reached its maximum upload limit.',
        quotaReached: true,
      });
      return;
    }

    const ownerDisplay = dropBox.user.name || dropBox.user.email.split('@')[0];

    res.json({
      valid: true,
      title: dropBox.title,
      description: dropBox.description,
      ownerName: ownerDisplay,
      maxFileSizeMb: dropBox.maxFileSizeMb || 2048,
      maxUploads: dropBox.maxUploads,
      uploadCount: dropBox.uploadCount,
      requiresPassword: !!dropBox.passwordHash,
      expiresAt: dropBox.expiresAt,
    });
  } catch (error) {
    console.error('getDropBoxPublicInfo error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * PUBLIC: Upload file into Drop Box (Blind Virtual Secure Mailbox).
 * Guest uploads directly into the target folder without an account.
 */
export const uploadToDropBox = async (req: Request, res: Response): Promise<void> => {
  try {
    const token = req.params.token as string;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

    if (!checkRateLimit(clientIp, 'drop_upload', 30)) {
      res.status(429).json({ message: 'Upload rate limit exceeded. Please wait a moment.' });
      return;
    }

    const dropBox = await prisma.dropBox.findUnique({
      where: { token },
      include: {
        user: { select: { id: true, name: true, email: true } },
        folder: { select: { id: true, name: true, isTrashed: true } },
      },
    });

    if (!dropBox || !dropBox.isActive || dropBox.folder.isTrashed) {
      res.status(404).json({ message: 'Drop Box link is closed or unavailable' });
      return;
    }

    if (dropBox.expiresAt && new Date(dropBox.expiresAt).getTime() < Date.now()) {
      res.status(410).json({ message: 'Drop Box link has expired' });
      return;
    }

    if (dropBox.maxUploads && dropBox.uploadCount >= dropBox.maxUploads) {
      res.status(410).json({ message: 'Drop Box has reached its maximum upload limit' });
      return;
    }

    // Verify password if protected
    if (dropBox.passwordHash) {
      const providedPassword = (req.headers['x-drop-password'] as string) || req.body.password;
      if (!providedPassword) {
        res.status(401).json({ message: 'Password required to drop files here', requiresPassword: true });
        return;
      }
      const isMatch = await bcrypt.compare(providedPassword, dropBox.passwordHash);
      if (!isMatch) {
        res.status(401).json({ message: 'Incorrect password', requiresPassword: true });
        return;
      }
    }

    const file = req.file;
    if (!file) {
      res.status(400).json({ message: 'No file received' });
      return;
    }

    // Enforce max file size
    const maxBytes = (dropBox.maxFileSizeMb || 2048) * 1024 * 1024;
    if (file.size > maxBytes) {
      res.status(413).json({
        message: `File exceeds maximum allowed size of ${dropBox.maxFileSizeMb}MB`,
      });
      return;
    }

    const uploaderName = (req.body.uploaderName || 'Anonymous Guest').trim().substring(0, 80);
    const uploaderNote = (req.body.uploaderNote || '').trim().substring(0, 500);

    // Overlap DB collision check with synchronous CPU signature/privacy/hash work
    const namePromise = resolveUniqueFileName(file.originalname, dropBox.folderId, dropBox.userId);

    const signature = inspectFileSignature(file.buffer, file.mimetype, file.originalname);
    const verifiedMime = signature.isVerified ? signature.detectedMime : file.mimetype;

    const hasLocationData = verifiedMime.startsWith('image/')
      ? inspectImagePrivacy(file.buffer, verifiedMime).hasGps
      : false;
    const contentHash = computeBufferHash(file.buffer);
    const finalName = await namePromise;

    // Atomic transaction: create file and increment dropBox.uploadCount
    const [dbFile] = await prisma.$transaction([
      prisma.file.create({
        data: {
          name: finalName,
          originalName: finalName,
          mimeType: verifiedMime,
          size: file.size,
          data: file.buffer,
          contentHash,
          folderId: dropBox.folderId,
          userId: dropBox.userId,
          isExifStripped: false,
          hasLocationData,
          isDropBoxUpload: true,
          uploaderName,
          uploaderNote: uploaderNote || null,
        },
        select: {
          id: true,
          name: true,
          size: true,
          createdAt: true,
        },
      }),
      prisma.dropBox.update({
        where: { id: dropBox.id },
        data: { uploadCount: { increment: 1 } },
      }),
    ]);

    // Update folder size in background
    updateFolderSize(dropBox.folderId, file.size).catch(console.error);

    // Response strictly gives guest a receipt of what they submitted, preserving blind security
    res.status(201).json({
      success: true,
      message: `File "${finalName}" uploaded successfully into ${dropBox.user.name || 'host'}'s Drop Box!`,
      receipt: {
        fileId: dbFile.id,
        fileName: dbFile.name,
        size: dbFile.size,
        uploader: uploaderName,
        timestamp: dbFile.createdAt,
      },
    });
  } catch (error) {
    console.error('uploadToDropBox error:', error);
    res.status(500).json({ message: 'Internal server error while processing drop box upload' });
  }
};
