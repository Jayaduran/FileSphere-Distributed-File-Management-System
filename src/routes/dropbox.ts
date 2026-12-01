import { Router } from 'express';
import {
  createDropBox,
  getUserDropBoxes,
  toggleDropBoxStatus,
  deleteDropBox,
  getDropBoxPublicInfo,
  uploadToDropBox,
} from '../controllers/dropbox';
import { authenticateToken } from '../middleware/auth';
import { upload } from '../config/multer';

const router = Router();

// Public routes for guests dropping files
router.get('/public/:token/info', getDropBoxPublicInfo);
router.post('/public/:token/upload', upload.single('file'), uploadToDropBox);

// Protected routes for the drive owner managing drop boxes
router.use(authenticateToken);
router.post('/', createDropBox);
router.get('/', getUserDropBoxes);
router.patch('/:id/toggle', toggleDropBoxStatus);
router.delete('/:id', deleteDropBox);

export default router;

