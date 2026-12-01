import { Router } from 'express';
import { 
  getTrash, getStarred, search, getShared, getStorage, getStorageStats, getRecent, 
  shareFileWithUser, getItemShares, revokeShare, updateSharePermission,
  getDuplicates, cleanupDuplicates, getOrganizePlan, executeOrganize
} from '../controllers/advanced';
import { authenticateToken } from '../middleware/auth';

const router = Router();

router.use(authenticateToken); // Protect routes

router.get('/trash', getTrash);
router.get('/starred', getStarred);
router.get('/shared', getShared);
router.get('/storage', getStorage);
router.get('/storage-stats', getStorageStats);
router.get('/search', search);
router.get('/recent', getRecent);
router.post('/files/:id/share-with', shareFileWithUser);
router.get('/shares/item/:id', getItemShares);
router.delete('/shares/:shareId', revokeShare);
router.patch('/shares/:shareId', updateSharePermission);

// Duplicate Detection & Storage Cleaner (Mise-inspired)
router.get('/duplicates', getDuplicates);
router.get('/advanced/duplicates', getDuplicates);
router.post('/duplicates/cleanup', cleanupDuplicates);
router.post('/advanced/duplicates/cleanup', cleanupDuplicates);

// Smart Auto-Organizer with Plan Preview & Safe Execution
router.post('/organize/plan', getOrganizePlan);
router.post('/advanced/organize/plan', getOrganizePlan);
router.post('/organize/execute', executeOrganize);
router.post('/advanced/organize/execute', executeOrganize);

export default router;
