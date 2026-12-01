import { Router } from 'express';
import {
  uploadFile,
  downloadFile,
  deleteFile,
  deleteFilePermanently,
  restoreFile,
  toggleStarFile,
  toggleShareFile,
  generatePublicLink,
  revokePublicLink,
  uploadChunk,
  uploadFinish,
  uploadCancel,
  batchRevert,
  renameFile,
  updateFileContent,
  moveFile,
  getFileActivity,
  getFileOpenHistory,
  getFilePrivacyReport,
  stripFilePrivacy,
  setFileTtl,
  triggerTtlCleanup,
} from '../controllers/files';
import { authenticateToken } from '../middleware/auth';
import { upload } from '../config/multer';

const router = Router();

router.use(authenticateToken); // Protect all file routes

router.post('/upload', upload.single('file'), uploadFile);
router.post('/upload-chunk', upload.single('chunk'), uploadChunk);
router.post('/upload-finish', uploadFinish);
router.delete('/upload-cancel/:uploadId', uploadCancel);
router.post('/batch-revert', batchRevert);
router.get('/download/:id', downloadFile);
router.patch('/:id/rename', renameFile);
router.patch('/:id/content', updateFileContent);
router.patch('/:id/move', moveFile);
router.get('/:id/activity', getFileActivity);
router.get('/:id/open-history', getFileOpenHistory);
router.get('/:id/privacy-report', getFilePrivacyReport);
router.post('/:id/strip-privacy', stripFilePrivacy);
router.patch('/:id/ttl', setFileTtl);
router.post('/ttl-cleanup', triggerTtlCleanup);
router.delete('/:id', deleteFile);
router.delete('/:id/permanent', deleteFilePermanently);
router.post('/:id/restore', restoreFile);
router.post('/:id/star', toggleStarFile);
router.post('/:id/share', toggleShareFile);
router.post('/:id/generate-link', generatePublicLink);
router.post('/:id/public-link', generatePublicLink);
router.post('/:id/revoke-link', revokePublicLink);
router.delete('/:id/revoke-link', revokePublicLink);
router.delete('/:id/public-link', revokePublicLink);

export default router;
