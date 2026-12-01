import { createContext, useState, useCallback, useEffect, useRef } from 'react';
import api from '../services/api';
import { ChunkUploader } from '../utils/chunkUploader';
import { useAuth } from './useAuth';

const FilesContext = createContext(null);
const MAX_CONCURRENT_UPLOADS = 6;

export const formatDateTime = (dateVal) => {
  if (!dateVal) return '';
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
};

export function FilesProvider({ children }) {
  const { user } = useAuth();
  const [files, setFiles] = useState([]);
  const filesRef = useRef([]);
  useEffect(() => {
    filesRef.current = files;
  }, [files]);
  const [storage, setStorage] = useState({ usedBytes: 0, limitBytes: 10 * 1024 * 1024 * 1024 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [uploadingFiles, setUploadingFiles] = useState([]);

  // Tracks IDs permanently deleted client-side so they never re-appear on refetch
  const permanentlyDeletedIds = useRef(new Set());

  // Tracks the active view parameters to prevent incorrect screen updates on background changes
  const currentView = useRef({ type: 'folder', folderId: 'root' });

  // SWR View Cache for instant 0ms navigation between sections
  const viewCache = useRef(new Map());

  // Debounced background sync timer
  const syncTimeout = useRef(null);
  const activeFetchId = useRef(0);
  const inFlightRequests = useRef(new Map());

  /**
   * Fetch files/folders for a given view.
   * For regular folder browsing pass { type: 'folder', folderId: 'root' | <id> }.
   * For special views pass { type: 'trash' | 'starred' | 'shared' | 'storage' }.
   * SWR pattern: immediately serves cached view in 0ms, revalidates seamlessly in background.
   */
  const fetchFiles = useCallback(async ({ type = 'folder', folderId = 'root', query = '' } = {}, silent = false) => {
    const fetchId = ++activeFetchId.current;
    currentView.current = { type, folderId, query };
    const cacheKey = `${type}_${folderId}_${query}`;

    // 0ms instant display if cached view exists on navigation
    if (!silent) {
      if (viewCache.current.has(cacheKey)) {
        const cached = viewCache.current.get(cacheKey).filter(f => !permanentlyDeletedIds.current.has(f.id));
        setFiles(cached);
        setLoading(false);
      } else {
        setLoading(true);
      }
    }

    setError(null);
    try {
      let url;
      if (type === 'trash') url = '/trash';
      else if (type === 'starred') url = '/starred';
      else if (type === 'shared') url = '/shared';
      else if (type === 'shared-with-me') url = '/shared?scope=with-me';
      else if (type === 'shared-by-me') url = '/shared?scope=by-me';
      else if (type === 'storage') url = '/storage';
      else if (type === 'recent') url = '/recent';
      else if (type === 'search') url = `/search?q=${encodeURIComponent(query)}`;
      else url = `/folders/${folderId}`;

      // Reuse in-flight request for the exact same endpoint if already active
      let promise = inFlightRequests.current.get(url);
      if (!promise) {
        promise = api.get(url);
        inFlightRequests.current.set(url, promise);
      }
      let res;
      try {
        res = await promise;
      } finally {
        inFlightRequests.current.delete(url);
      }
      const data = res.data;

      const mappedFolders = (data.folders || []).map(f => ({
        id: f.id,
        name: f.name,
        type: 'folder',
        status: f.isTrashed ? 'trash' : 'active',
        size: f.size || 0,
        folderId: f.parentId || null,
        modifiedAt: formatDateTime(f.updatedAt || f.createdAt),
        rawDate: f.updatedAt || f.createdAt,
        timestamp: new Date(f.updatedAt || f.createdAt).getTime(),
        starred: f.isStarred,
        shared: f.isPublic,
        publicLinkToken: f.publicLinkToken,
        path: f.parent?.name || 'My Files',
        sharedBy: f.sharedBy || null,
        sharedWithUser: f.sharedWithUser || null,
        shareScope: f.shareScope || (f.sharedBy ? 'with-me' : 'by-me'),
        permission: f.permission || null,
        sharedAt: f.sharedAt || null,
        burnAfterRead: f.burnAfterRead,
        maxDownloads: f.maxDownloads,
        downloadCount: f.downloadCount,
        linkExpiresAt: f.linkExpiresAt,
        burnFileOnExpiry: f.burnFileOnExpiry,
        isBurned: f.isBurned,
        stripExifOnShare: f.stripExifOnShare,
      }));

      const mappedFiles = (data.files || []).map(f => ({
        id: f.id,
        name: f.name,
        type: f.mimeType || 'file',
        status: f.isTrashed ? 'trash' : 'active',
        size: f.size,
        folderId: f.folderId || null,
        modifiedAt: formatDateTime(f.updatedAt || f.createdAt),
        rawDate: f.updatedAt || f.createdAt,
        timestamp: new Date(f.updatedAt || f.createdAt).getTime(),
        starred: f.isStarred,
        shared: f.isPublic,
        publicLinkToken: f.publicLinkToken,
        path: f.folder?.name || 'My Files',
        sharedBy: f.sharedBy || null,
        sharedWithUser: f.sharedWithUser || null,
        shareScope: f.shareScope || (f.sharedBy ? 'with-me' : 'by-me'),
        permission: f.permission || null,
        sharedAt: f.sharedAt || null,
        hasLocationData: f.hasLocationData,
        isExifStripped: f.isExifStripped,
        burnAfterRead: f.burnAfterRead,
        maxDownloads: f.maxDownloads,
        downloadCount: f.downloadCount,
        linkExpiresAt: f.linkExpiresAt,
        burnFileOnExpiry: f.burnFileOnExpiry,
        isBurned: f.isBurned,
        stripExifOnShare: f.stripExifOnShare,
      }));

      // Filter out any items permanently deleted this session
      const serverItems = [...mappedFolders, ...mappedFiles].filter(f => !permanentlyDeletedIds.current.has(f.id));
      viewCache.current.set(cacheKey, serverItems);

      // Only preserve active/paused uploads that aren't already represented by ID in serverItems
      if (fetchId === activeFetchId.current) {
        setFiles(prev => {
          const uploadingItems = prev.filter(f => f.isOptimistic || f.status === 'uploading' || f.status === 'paused');
          const activeUploads = uploadingItems.filter(u => !serverItems.some(s => s.id === u.id));
          return [...activeUploads, ...serverItems];
        });
      }
    } catch (err) {
      console.error(err);
      if (fetchId === activeFetchId.current) {
        setError(err.response?.data?.message || err.message);
      }
    } finally {
      if (fetchId === activeFetchId.current && !silent) {
        setLoading(false);
      }
    }
  }, []);

  const fetchStorageStats = useCallback(async () => {
    if (!localStorage.getItem('token')) return;
    try {
      let promise = inFlightRequests.current.get('/storage-stats');
      if (!promise) {
        promise = api.get('/storage-stats');
        inFlightRequests.current.set('/storage-stats', promise);
      }
      let res;
      try {
        res = await promise;
      } finally {
        inFlightRequests.current.delete('/storage-stats');
      }
      setStorage(res.data);
    } catch (err) {
      console.error(err);
    }
  }, []);

  const uploadJobs = useRef(new Map());

  const triggerBackgroundSync = useCallback(() => {
    if (syncTimeout.current) clearTimeout(syncTimeout.current);
    syncTimeout.current = setTimeout(() => {
      // Avoid redundant full-folder re-fetches while other files in a batch are still uploading
      const hasActive = Array.from(uploadJobs.current.values()).some(
        (j) => j.status === 'uploading' || j.status === 'pending'
      );
      fetchStorageStats();
      if (!hasActive) {
        const { type, folderId } = currentView.current;
        fetchFiles({ type, folderId }, true);
      }
    }, 600);
  }, [fetchStorageStats, fetchFiles]);

  // Initial load / clear cache on auth state change
  useEffect(() => {
    if (user) {
      fetchStorageStats();
    } else {
      setFiles([]);
      setStorage({ usedBytes: 0, limitBytes: 10 * 1024 * 1024 * 1024 });
      viewCache.current.clear();
      permanentlyDeletedIds.current.clear();
    }
  }, [user, fetchStorageStats]);

  const onJobProgress = useCallback((job) => {
    setUploadingFiles(prev => prev.map(u => u.id === job.uploadId ? { ...u, progress: job.progress } : u));
    setFiles(prev => prev.map(f => f.tempUploadId === job.uploadId ? { ...f, progress: job.progress } : f));
  }, []);

  const batchDismissTimers = useRef(new Map());

  const onJobStatusChange = useCallback((job) => {
    setUploadingFiles(prev => {
      const updated = prev.map(u =>
        u.id === job.uploadId
          ? { ...u, status: job.status, progress: job.progress, dbId: job.dbId }
          : u
      );

      const batchId = job.batchId;
      const existingTimer = batchDismissTimers.current.get(batchId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        batchDismissTimers.current.delete(batchId);
      }

      // Auto-dismiss completed/cancelled batch panel after 1.8s (keep errors visible until dismissed)
      const batchFiles = updated.filter(u => u.batchId === batchId);
      const allFinishedNoError =
        batchFiles.length > 0 &&
        batchFiles.every(f => f.status === 'completed' || f.status === 'cancelled');

      if (allFinishedNoError) {
        const timer = setTimeout(() => {
          batchDismissTimers.current.delete(batchId);
          setUploadingFiles(current => current.filter(u => u.batchId !== batchId));
          for (const [uid, j] of uploadJobs.current.entries()) {
            if (j.batchId === batchId && (j.status === 'completed' || j.status === 'cancelled')) {
              uploadJobs.current.delete(uid);
            }
          }
        }, 1800);
        batchDismissTimers.current.set(batchId, timer);
      }

      return updated;
    });

    if (job.status === 'paused' || job.status === 'uploading') {
      setFiles(prev =>
        prev.map(f =>
          f.tempUploadId === job.uploadId
            ? { ...f, status: job.status, progress: job.progress }
            : f
        )
      );
    } else if (job.status === 'error') {
      // Remove broken optimistic placeholder so user doesn't click/download a non-existent temp ID
      setFiles(prev => prev.filter(f => f.tempUploadId !== job.uploadId && f.id !== `temp-upload-${job.uploadId}`));
      for (const [key, items] of viewCache.current.entries()) {
        viewCache.current.set(key, items.filter(f => f.tempUploadId !== job.uploadId && f.id !== `temp-upload-${job.uploadId}`));
      }
    }

    if (job.status === 'completed') {
      // Instant UI Reflection: Immediately inject or swap file into view without waiting for network re-fetch
      if (job.uploadedFile) {
        const dbFile = job.uploadedFile;
        if (dbFile.size) {
          setStorage(prev => ({ ...prev, usedBytes: (prev.usedBytes || 0) + dbFile.size }));
        }
        const resolvedJobFolderId = job.folderId === 'root' || !job.folderId ? null : job.folderId;
        const rawDate = dbFile.updatedAt || dbFile.createdAt || Date.now();
        const newFileItem = {
          id: dbFile.id,
          name: dbFile.name,
          type: dbFile.mimeType || 'file',
          status: dbFile.isTrashed ? 'trash' : 'active',
          size: dbFile.size,
          folderId: dbFile.folderId ?? resolvedJobFolderId,
          modifiedAt: formatDateTime(rawDate),
          rawDate,
          timestamp: new Date(rawDate).getTime(),
          starred: dbFile.isStarred || false,
          shared: dbFile.isPublic || false,
          publicLinkToken: dbFile.publicLinkToken || null,
          path: dbFile.folder?.name || 'My Files',
          sharedBy: null,
          permission: null,
          isOptimistic: false,
          hasLocationData: dbFile.hasLocationData || false,
          isExifStripped: dbFile.isExifStripped || false,
          burnAfterRead: dbFile.burnAfterRead || false,
          isTemporary: dbFile.isTemporary || false,
          ttlExpiresAt: dbFile.ttlExpiresAt || null,
          ttlAction: dbFile.ttlAction || 'trash',
          ttlDuration: dbFile.ttlDuration || null,
        };

        const { type, folderId } = currentView.current;
        const resolvedCurrentFolderId = folderId === 'root' || !folderId ? null : folderId;

        setFiles(prev => {
          const index = prev.findIndex(f => f.tempUploadId === job.uploadId || f.id === `temp-upload-${job.uploadId}` || f.id === dbFile.id);
          if (index !== -1) {
            const next = [...prev];
            next[index] = newFileItem;
            return next;
          }
          if ((type === 'folder' && resolvedJobFolderId === resolvedCurrentFolderId) || type === 'recent' || type === 'storage') {
            return [newFileItem, ...prev];
          }
          return prev;
        });

        const cacheKey = `${type}_${folderId}_`;
        if (viewCache.current.has(cacheKey)) {
          const cached = viewCache.current.get(cacheKey);
          const idx = cached.findIndex(f => f.tempUploadId === job.uploadId || f.id === `temp-upload-${job.uploadId}` || f.id === dbFile.id);
          if (idx !== -1) {
            const nextCached = [...cached];
            nextCached[idx] = newFileItem;
            viewCache.current.set(cacheKey, nextCached);
          } else if ((type === 'folder' && resolvedJobFolderId === resolvedCurrentFolderId) || type === 'recent' || type === 'storage') {
            viewCache.current.set(cacheKey, [newFileItem, ...cached]);
          }
        }
      }

      // Background silent refresh for exact state sync
      triggerBackgroundSync();
    }
  }, [triggerBackgroundSync]);

  const activeWorkersPerBatch = useRef(new Map());

  // Queue runner — tops up concurrent pool workers up to MAX_CONCURRENT_UPLOADS without race deadlocks
  const runQueue = useCallback((batchId) => {
    const getJobs = () =>
      Array.from(uploadJobs.current.values()).filter(j => j.batchId === batchId);

    const currentWorkers = activeWorkersPerBatch.current.get(batchId) || 0;
    const pendingCount = getJobs().filter(j => j.status === 'pending').length;
    const needed = Math.min(MAX_CONCURRENT_UPLOADS - currentWorkers, pendingCount);
    if (needed <= 0) return;

    const runWorker = async () => {
      activeWorkersPerBatch.current.set(batchId, (activeWorkersPerBatch.current.get(batchId) || 0) + 1);
      try {
        while (true) {
          const nextJob = getJobs().find(j => j.status === 'pending');
          if (!nextJob) break;
          nextJob.status = 'uploading';
          await nextJob.run();
        }
      } finally {
        const remaining = (activeWorkersPerBatch.current.get(batchId) || 1) - 1;
        if (remaining <= 0) {
          activeWorkersPerBatch.current.delete(batchId);
        } else {
          activeWorkersPerBatch.current.set(batchId, remaining);
        }
      }
    };

    for (let i = 0; i < needed; i++) {
      runWorker();
    }
  }, []);

  // Warn user before reloading/closing tab while uploads are active or paused
  useEffect(() => {
    const hasInProgress = uploadingFiles.some(
      u => u.status === 'uploading' || u.status === 'pending' || u.status === 'paused'
    );
    if (!hasInProgress) return;
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [uploadingFiles]);

  const uploadFile = useCallback(async (fileBlob, folderId = null, batchId = null) => {
    const job = new ChunkUploader(fileBlob, folderId, batchId, onJobProgress, onJobStatusChange);
    uploadJobs.current.set(job.uploadId, job);

    const tempId = `temp-upload-${job.uploadId}`;
    const optimisticFile = {
      id: tempId,
      tempUploadId: job.uploadId,
      name: job.name,
      type: fileBlob.type || 'file',
      status: 'uploading',
      progress: 5,
      size: fileBlob.size,
      modifiedAt: 'Just now',
      starred: false,
      shared: false,
      publicLinkToken: null,
      path: 'My Files',
      sharedBy: null,
      permission: null,
      isOptimistic: true,
      folderId: job.folderId,
    };

    setUploadingFiles(prev => [...prev, {
      id: job.uploadId,
      name: job.name,
      folderId: job.folderId,
      batchId: job.batchId,
      progress: 5,
      status: 'pending',
      dbId: null
    }]);

    // Instant UI Reflection: Immediately inject file into view within 0ms!
    const { type, folderId: curFolderId } = currentView.current;
    const resolvedJobFolderId = job.folderId === 'root' || !job.folderId ? null : job.folderId;
    const resolvedCurFolderId = curFolderId === 'root' || !curFolderId ? null : curFolderId;

    if (
      (type === 'folder' && resolvedJobFolderId === resolvedCurFolderId) ||
      type === 'recent' ||
      type === 'storage'
    ) {
      setFiles(prev => [optimisticFile, ...prev.filter(f => f.id !== tempId && f.tempUploadId !== job.uploadId)]);
      
      const cacheKey = `${type}_${curFolderId}_`;
      if (viewCache.current.has(cacheKey)) {
        const cached = viewCache.current.get(cacheKey);
        viewCache.current.set(cacheKey, [optimisticFile, ...cached.filter(f => f.id !== tempId && f.tempUploadId !== job.uploadId)]);
      }
    }

    return job.uploadId;
  }, [onJobProgress, onJobStatusChange]);

  // Called once per batch after all files are added — starts concurrent processing
  const startBatch = useCallback((batchId) => {
    runQueue(batchId);
  }, [runQueue]);

  const pauseUpload = useCallback((id) => {
    const job = uploadJobs.current.get(id);
    if (job) {
      job.pause();
      setUploadingFiles(prev => prev.map(u => u.id === id ? { ...u, status: 'paused' } : u));
      setFiles(prev => prev.map(f => f.tempUploadId === id ? { ...f, status: 'paused' } : f));
    }
  }, []);

  const resumeUpload = useCallback((id) => {
    const job = uploadJobs.current.get(id);
    if (job) {
      const existingTimer = batchDismissTimers.current.get(job.batchId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        batchDismissTimers.current.delete(job.batchId);
      }
      job.resume();
      setUploadingFiles(prev => prev.map(u => u.id === id ? { ...u, status: 'pending' } : u));
      setFiles(prev => prev.map(f => f.tempUploadId === id ? { ...f, status: 'uploading' } : f));
      runQueue(job.batchId);
    }
  }, [runQueue]);

  const cancelUpload = useCallback(async (id) => {
    const job = uploadJobs.current.get(id);
    if (!job) return;
    const dbId = job.dbId;
    job.cancel().catch(() => {});
    setUploadingFiles(prev => prev.map(u => u.id === id ? { ...u, status: 'cancelled' } : u));
    setFiles(prev => prev.filter(f => f.tempUploadId !== id && f.id !== `temp-upload-${id}`));
    for (const [key, items] of viewCache.current.entries()) {
      viewCache.current.set(key, items.filter(f => f.tempUploadId !== id && f.id !== `temp-upload-${id}`));
    }
    if (dbId) {
      try {
        await api.post('/files/batch-revert', { fileIds: [dbId] });
        setFiles(prev => prev.filter(f => f.id !== dbId));
        fetchStorageStats();
      } catch (e) { }
    }
  }, [fetchStorageStats]);

  const pauseBatch = useCallback((batchId) => {
    const jobs = Array.from(uploadJobs.current.values()).filter(j => j.batchId === batchId);
    setUploadingFiles(prev => prev.map(u => {
      if (u.batchId !== batchId) return u;
      if (u.status === 'uploading' || u.status === 'pending') return { ...u, status: 'paused' };
      return u;
    }));
    setFiles(prev => prev.map(f => {
      const match = jobs.find(j => f.tempUploadId === j.uploadId);
      if (match && (f.status === 'uploading' || f.status === 'pending')) {
        return { ...f, status: 'paused' };
      }
      return f;
    }));
    for (const job of jobs) {
      if (job.status === 'uploading' || job.status === 'pending') {
        job.pause();
      }
    }
  }, []);

  const resumeBatch = useCallback((batchId) => {
    const existingTimer = batchDismissTimers.current.get(batchId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      batchDismissTimers.current.delete(batchId);
    }
    const jobs = Array.from(uploadJobs.current.values()).filter(j => j.batchId === batchId);
    setUploadingFiles(prev => prev.map(u => {
      if (u.batchId !== batchId) return u;
      if (u.status === 'paused') return { ...u, status: 'pending' };
      return u;
    }));
    setFiles(prev => prev.map(f => {
      const match = jobs.find(j => f.tempUploadId === j.uploadId);
      if (match && f.status === 'paused') {
        return { ...f, status: 'uploading' };
      }
      return f;
    }));
    for (const job of jobs) {
      if (job.status === 'paused') {
        job.resume();
      }
    }
    runQueue(batchId);
  }, [runQueue]);

  const cancelBatch = useCallback(async (batchId) => {
    const jobs = Array.from(uploadJobs.current.values()).filter(j => j.batchId === batchId);
    const completedIds = [];

    setUploadingFiles(prev => prev.map(u =>
      u.batchId === batchId ? { ...u, status: 'cancelled', progress: u.progress } : u
    ));

    for (const job of jobs) {
      if (job.status === 'completed' && job.dbId) {
        completedIds.push(job.dbId);
      }
      job.cancel().catch(() => {});
    }

    setFiles(prev => prev.filter(f => !jobs.some(j => f.tempUploadId === j.uploadId || f.id === `temp-upload-${j.uploadId}`) && !completedIds.includes(f.id)));

    for (const [key, items] of viewCache.current.entries()) {
      viewCache.current.set(key, items.filter(f => !jobs.some(j => f.tempUploadId === j.uploadId || f.id === `temp-upload-${j.uploadId}`) && !completedIds.includes(f.id)));
    }

    if (completedIds.length > 0) {
      api.post('/files/batch-revert', { fileIds: completedIds })
        .then(() => fetchStorageStats())
        .catch(() => {});
    }
  }, [fetchStorageStats]);

  const dismissUploads = useCallback(() => {
    setUploadingFiles(prev => prev.filter(u => u.status === 'uploading' || u.status === 'paused' || u.status === 'pending'));
    for (const [id, job] of uploadJobs.current.entries()) {
      if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'error') {
        uploadJobs.current.delete(id);
      }
    }
  }, []);

  // Instant optimistic folder injection (0ms reflection)
  const addOptimisticFolder = useCallback((name, folderSize = 0) => {
    const tempId = `temp-folder-${Date.now()}`;
    const optimisticFolder = {
      id: tempId,
      name,
      type: 'folder',
      status: 'uploading',
      size: folderSize,
      modifiedAt: 'Just now',
      starred: false,
      shared: false,
      publicLinkToken: null,
      path: 'My Files',
      sharedBy: null,
      permission: null,
      isOptimistic: true,
    };
    setFiles(prev => [optimisticFolder, ...prev.filter(f => f.name !== name)]);
    const { type, folderId } = currentView.current;
    const cacheKey = `${type}_${folderId}_`;
    if (viewCache.current.has(cacheKey)) {
      const cached = viewCache.current.get(cacheKey);
      viewCache.current.set(cacheKey, [optimisticFolder, ...cached.filter(f => f.name !== name)]);
    }
    return tempId;
  }, []);

  const createFolder = useCallback(async (name, parentId = null) => {
    const tempId = `temp-folder-${Date.now()}`;
    const optimisticFolder = {
      id: tempId,
      name,
      type: 'folder',
      status: 'active',
      size: 0,
      modifiedAt: 'Just now',
      starred: false,
      shared: false,
      publicLinkToken: null,
      path: 'My Files',
      sharedBy: null,
      permission: null,
      isOptimistic: true,
    };
    setFiles(prev => [optimisticFolder, ...prev.filter(f => f.name !== name)]);

    try {
      const res = await api.post('/folders', { name, parentId });
      const created = res.data;
      const realFolder = {
        id: created.id,
        name: created.name,
        type: 'folder',
        status: created.isTrashed ? 'trash' : 'active',
        size: created.size || 0,
        modifiedAt: formatDateTime(created.updatedAt || created.createdAt || Date.now()),
        starred: created.isStarred || false,
        shared: created.isPublic || false,
        publicLinkToken: created.publicLinkToken || null,
        path: created.parent?.name || 'My Files',
        sharedBy: null,
        permission: null,
        isOptimistic: false,
      };
      setFiles(prev => prev.map(f => f.id === tempId ? realFolder : f));
      const { type, folderId } = currentView.current;
      const cacheKey = `${type}_${folderId}_`;
      if (viewCache.current.has(cacheKey)) {
        const cached = viewCache.current.get(cacheKey);
        viewCache.current.set(cacheKey, [realFolder, ...cached.filter(f => f.id !== tempId && f.name !== name)]);
      }
      return created;
    } catch (err) {
      setFiles(prev => prev.filter(f => f.id !== tempId));
      console.error(err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  // Helper to locate an item in current state or any cached view
  const findItemEverywhere = useCallback((id) => {
    const inState = filesRef.current.find(f => f.id === id);
    if (inState) return inState;
    for (const items of viewCache.current.values()) {
      const found = items.find(f => f.id === id);
      if (found) return found;
    }
    return null;
  }, []);

  // Synchronize item updates or removals dynamically across active state and every cached view
  const syncItemAcrossViews = useCallback((id, patchOrNull, opts = {}) => {
    const { removePermanently = false } = opts;

    const applyUpdate = (list) => {
      if (removePermanently || patchOrNull === null) {
        return list.filter(f => f.id !== id);
      }
      return list.map(f => (f.id === id ? { ...f, ...patchOrNull } : f));
    };

    setFiles(prev => applyUpdate(prev));

    const existing = findItemEverywhere(id);
    const nextItem = patchOrNull && existing ? { ...existing, ...patchOrNull } : null;

    for (const [key, items] of viewCache.current.entries()) {
      let nextList = applyUpdate(items);

      if (nextItem) {
        const isTrashed = nextItem.status === 'trash';
        const isTrashCache = key.startsWith('trash_');
        const isStarredCache = key.startsWith('starred_');
        const isSharedByMeCache = key.startsWith('shared-by-me_') || key === 'shared_root_';
        const isFolderCache = key.startsWith('folder_');
        const isRecentOrStorageCache = key.startsWith('recent_') || key.startsWith('storage_');

        if (isTrashCache) {
          if (isTrashed) {
            if (!nextList.some(f => f.id === id)) nextList = [nextItem, ...nextList];
          } else {
            nextList = nextList.filter(f => f.id !== id);
          }
        } else if (isTrashed) {
          nextList = nextList.filter(f => f.id !== id);
        } else {
          if (isStarredCache) {
            if (nextItem.starred) {
              if (!nextList.some(f => f.id === id)) nextList = [nextItem, ...nextList];
            } else {
              nextList = nextList.filter(f => f.id !== id);
            }
          }
          if (isSharedByMeCache) {
            const isSharedByMe = Boolean(nextItem.shared || nextItem.sharedWithUser || nextItem.shareScope === 'by-me');
            if (isSharedByMe) {
              if (!nextList.some(f => f.id === id)) nextList = [nextItem, ...nextList];
            } else if (!nextItem.sharedBy) {
              nextList = nextList.filter(f => f.id !== id);
            }
          }
          if (isFolderCache && patchOrNull && patchOrNull.status === 'active') {
            const targetFolderKey = `folder_${nextItem.folderId || 'root'}_`;
            if (key === targetFolderKey && !nextList.some(f => f.id === id)) {
              nextList = [nextItem, ...nextList];
            }
          }
          if (isRecentOrStorageCache && patchOrNull && patchOrNull.status === 'active') {
            if (!nextList.some(f => f.id === id)) nextList = [nextItem, ...nextList];
          }
        }
      }

      viewCache.current.set(key, nextList);
    }
  }, [findItemEverywhere]);

  const toggleStar = useCallback(async (id) => {
    const item = findItemEverywhere(id);
    if (!item) return;
    const nextStarred = !item.starred;
    syncItemAcrossViews(id, { starred: nextStarred });
    try {
      if (item.type === 'folder') await api.post(`/folders/${id}/star`);
      else await api.post(`/files/${id}/star`);
    } catch (err) {
      console.error(err);
      syncItemAcrossViews(id, { starred: item.starred });
    }
  }, [findItemEverywhere, syncItemAcrossViews]);

  const toggleShare = useCallback(async (id) => {
    const item = findItemEverywhere(id);
    if (!item) return;
    const nextShared = !item.shared;
    syncItemAcrossViews(id, { shared: nextShared });
    try {
      let res;
      if (item.type === 'folder') res = await api.post(`/folders/${id}/share`);
      else res = await api.post(`/files/${id}/share`);
      if (res.data) {
        syncItemAcrossViews(id, {
          shared: res.data.isPublic,
          publicLinkToken: res.data.publicLinkToken,
        });
      }
    } catch (err) {
      console.error(err);
      syncItemAcrossViews(id, { shared: item.shared, publicLinkToken: item.publicLinkToken });
    }
  }, [findItemEverywhere, syncItemAcrossViews]);

  const moveToTrash = useCallback(async (id) => {
    const item = findItemEverywhere(id);
    syncItemAcrossViews(id, { status: 'trash' });
    try {
      if (item?.type === 'folder') await api.delete(`/folders/${id}`);
      else await api.delete(`/files/${id}`);
      fetchStorageStats();
    } catch (err) {
      console.error(err);
      if (item) syncItemAcrossViews(id, { status: item.status || 'active' });
    }
  }, [findItemEverywhere, syncItemAcrossViews, fetchStorageStats]);

  const restoreItem = useCallback(async (id) => {
    const item = findItemEverywhere(id);
    syncItemAcrossViews(id, { status: 'active' });
    try {
      if (item?.type === 'folder') await api.post(`/folders/${id}/restore`);
      else await api.post(`/files/${id}/restore`);
      fetchStorageStats();
    } catch (err) {
      console.error(err);
      if (item) syncItemAcrossViews(id, { status: 'trash' });
    }
  }, [findItemEverywhere, syncItemAcrossViews, fetchStorageStats]);

  const deleteItemPermanently = useCallback(async (id) => {
    const item = findItemEverywhere(id);
    permanentlyDeletedIds.current.add(id);
    syncItemAcrossViews(id, null, { removePermanently: true });
    try {
      if (item?.type === 'folder') await api.delete(`/folders/${id}/permanent`);
      else await api.delete(`/files/${id}/permanent`);
      fetchStorageStats();
    } catch (err) {
      console.error(err);
    }
  }, [findItemEverywhere, syncItemAcrossViews, fetchStorageStats]);

  const renameItem = useCallback(async (id, newName, isFolder = false) => {
    const cleanName = newName.trim();
    if (!cleanName) return;
    setFiles(prev => prev.map(f => f.id === id ? { ...f, name: cleanName } : f));
    for (const [key, items] of viewCache.current.entries()) {
      viewCache.current.set(key, items.map(f => f.id === id ? { ...f, name: cleanName } : f));
    }
    try {
      const endpoint = isFolder ? `/folders/${id}/rename` : `/files/${id}/rename`;
      const res = await api.patch(endpoint, { name: cleanName });
      return res.data;
    } catch (err) {
      console.error('renameItem error:', err);
      triggerBackgroundSync();
      throw err;
    }
  }, [triggerBackgroundSync]);

  const moveItem = useCallback(async (id, targetFolderId, isFolder = false) => {
    // 0ms instant UI removal from current view
    setFiles(prev => prev.filter(f => f.id !== id));
    for (const [key, items] of viewCache.current.entries()) {
      viewCache.current.set(key, items.filter(f => f.id !== id));
    }
    try {
      const endpoint = isFolder ? `/folders/${id}/move` : `/files/${id}/move`;
      const payload = isFolder ? { parentId: targetFolderId } : { folderId: targetFolderId };
      const res = await api.patch(endpoint, payload);
      triggerBackgroundSync();
      return res.data;
    } catch (err) {
      console.error('moveItem error:', err);
      triggerBackgroundSync();
      throw err;
    }
  }, [triggerBackgroundSync]);

  const fetchFolderTree = useCallback(async () => {
    try {
      const res = await api.get('/folders/tree/all');
      return res.data.folders || [];
    } catch (err) {
      console.error('fetchFolderTree error:', err);
      return [];
    }
  }, []);

  const fetchFileActivity = useCallback(async (id, isFolder = false) => {
    try {
      const endpoint = isFolder ? `/folders/${id}/activity` : `/files/${id}/activity`;
      const res = await api.get(endpoint);
      return res.data;
    } catch (err) {
      console.error('fetchFileActivity error:', err);
      return null;
    }
  }, []);

  const updateFileContent = useCallback(async (id, name, content) => {
    try {
      const res = await api.patch(`/files/${id}/content`, { name, content });
      setFiles(prev => prev.map(f => f.id === id ? { ...f, name: res.data.name, size: res.data.size } : f));
      for (const [key, items] of viewCache.current.entries()) {
        viewCache.current.set(key, items.map(f => f.id === id ? { ...f, name: res.data.name, size: res.data.size } : f));
      }
      return res.data;
    } catch (err) {
      console.error('updateFileContent error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const downloadFile = useCallback(async (id, name, isFolder = false) => {
    if (!id || String(id).startsWith('temp-upload-') || String(id).startsWith('temp-folder-')) {
      throw new Error('Upload is still in progress. Please wait until it finishes.');
    }
    try {
      const url = isFolder ? `/folders/${id}/download` : `/files/download/${id}`;
      const res = await api.get(url, { responseType: 'blob' });
      const blobUrl = window.URL.createObjectURL(res.data);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.setAttribute('download', isFolder ? `${name}.zip` : name);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1000);
    } catch (err) {
      console.error(err);
      let errorMsg = err.message || 'Download failed';
      if (err.response?.data instanceof Blob) {
        try {
          const text = await err.response.data.text();
          const json = JSON.parse(text);
          errorMsg = json.message || errorMsg;
        } catch (e) { }
      } else if (err.response?.data?.message) {
        errorMsg = err.response.data.message;
      }
      throw new Error(errorMsg);
    }
  }, []);

  const shareFileWithUser = useCallback(async (id, email, permission) => {
    try {
      const res = await api.post(`/files/${id}/share-with`, { email, permission });
      return res.data;
    } catch (err) {
      console.error(err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const generatePublicLink = useCallback(async (id, isFolder = false, options = {}) => {
    try {
      const endpoint = isFolder ? `/folders/${id}/public-link` : `/files/${id}/generate-link`;
      const res = await api.post(endpoint, options);
      const token = res.data.publicLinkToken;

      syncItemAcrossViews(id, {
        publicLinkToken: token,
        shared: true,
        ...(res.data.burnAfterRead !== undefined && { burnAfterRead: res.data.burnAfterRead }),
        ...(res.data.maxDownloads !== undefined && { maxDownloads: res.data.maxDownloads }),
        ...(res.data.linkExpiresAt !== undefined && { linkExpiresAt: res.data.linkExpiresAt }),
        ...(res.data.burnFileOnExpiry !== undefined && { burnFileOnExpiry: res.data.burnFileOnExpiry }),
        ...(res.data.stripExifOnShare !== undefined && { stripExifOnShare: res.data.stripExifOnShare }),
      });
      return res.data;
    } catch (err) {
      console.error(err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, [syncItemAcrossViews]);

  const revokePublicLink = useCallback(async (id, isFolder = false) => {
    try {
      const endpoint = isFolder ? `/folders/${id}/public-link` : `/files/${id}/revoke-link`;
      const res = await api.delete(endpoint);

      syncItemAcrossViews(id, { publicLinkToken: null, shared: false });
      return res.data;
    } catch (err) {
      console.error(err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, [syncItemAcrossViews]);

  const fetchItemShares = useCallback(async (id) => {
    try {
      const res = await api.get(`/shares/item/${id}`);
      return res.data;
    } catch (err) {
      console.error('fetchItemShares error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const revokeItemShare = useCallback(async (shareId) => {
    try {
      const res = await api.delete(`/shares/${shareId}`);
      return res.data;
    } catch (err) {
      console.error('revokeItemShare error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const updateSharePermission = useCallback(async (shareId, permission) => {
    try {
      const res = await api.patch(`/shares/${shareId}`, { permission });
      return res.data;
    } catch (err) {
      console.error('updateSharePermission error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const fetchDuplicates = useCallback(async () => {
    try {
      const res = await api.get('/duplicates');
      return res.data;
    } catch (err) {
      console.error('fetchDuplicates error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const cleanupDuplicates = useCallback(async ({ keep = 'oldest', fileIds = null, mode = 'trash' } = {}) => {
    try {
      const res = await api.post('/duplicates/cleanup', { keep, fileIds, mode });
      viewCache.current.clear();
      fetchFiles(currentView.current, true);
      fetchStorageStats();
      return res.data;
    } catch (err) {
      console.error('cleanupDuplicates error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, [fetchFiles, fetchStorageStats]);

  const getOrganizePlan = useCallback(async ({ folderId = 'root', strategy = 'by-type' } = {}) => {
    try {
      const res = await api.post('/organize/plan', { folderId, strategy });
      return res.data;
    } catch (err) {
      console.error('getOrganizePlan error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const executeOrganize = useCallback(async ({ folderId = 'root', strategy = 'by-type', fileIds = null } = {}) => {
    try {
      const res = await api.post('/organize/execute', { folderId, strategy, fileIds });
      viewCache.current.clear();
      fetchFiles(currentView.current, false);
      fetchStorageStats();
      return res.data;
    } catch (err) {
      console.error('executeOrganize error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, [fetchFiles, fetchStorageStats]);

  const getFilePrivacyReport = useCallback(async (id) => {
    try {
      const res = await api.get(`/files/${id}/privacy-report`);
      return res.data;
    } catch (err) {
      console.error('getFilePrivacyReport error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const stripFilePrivacy = useCallback(async (id) => {
    try {
      const res = await api.post(`/files/${id}/strip-privacy`);
      if (res.data?.file) {
        setFiles(prev => prev.map(f => f.id === id ? { ...f, isExifStripped: true, hasLocationData: false, size: res.data.file.size } : f));
      }
      return res.data;
    } catch (err) {
      console.error('stripFilePrivacy error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const setItemTtl = useCallback(async (id, isFolder, ttlData) => {
    try {
      // Optimistic update in 0ms
      setFiles(prev => prev.map(item => {
        if (item.id === id) {
          return {
            ...item,
            isTemporary: ttlData.isTemporary,
            ttlDuration: ttlData.ttlDuration,
            ttlAction: ttlData.ttlAction,
            ttlExpiresAt: ttlData.ttlExpiresAt,
          };
        }
        return item;
      }));

      const endpoint = isFolder ? `/folders/${id}/ttl` : `/files/${id}/ttl`;
      const res = await api.patch(endpoint, ttlData);
      return res.data;
    } catch (err) {
      console.error('setItemTtl error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const createDropBox = useCallback(async (data) => {
    try {
      const res = await api.post('/dropbox', data);
      return res.data;
    } catch (err) {
      console.error('createDropBox error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const fetchDropBoxes = useCallback(async () => {
    try {
      const res = await api.get('/dropbox');
      return res.data;
    } catch (err) {
      console.error('fetchDropBoxes error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const toggleDropBox = useCallback(async (id) => {
    try {
      const res = await api.patch(`/dropbox/${id}/toggle`);
      return res.data;
    } catch (err) {
      console.error('toggleDropBox error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const deleteDropBox = useCallback(async (id) => {
    try {
      const res = await api.delete(`/dropbox/${id}`);
      return res.data;
    } catch (err) {
      console.error('deleteDropBox error:', err);
      throw new Error(err.response?.data?.message || err.message);
    }
  }, []);

  const value = {
    files,
    storage,
    loading,
    error,
    fetchFiles,
    fetchStorageStats,
    uploadFile,
    startBatch,
    pauseUpload,
    resumeUpload,
    cancelUpload,
    pauseBatch,
    resumeBatch,
    cancelBatch,
    dismissUploads,
    createFolder,
    addOptimisticFolder,
    downloadFile,
    toggleStar,
    toggleShare,
    moveToTrash,
    restoreItem,
    deleteItemPermanently,
    setStorage,
    uploadingFiles,
    shareFileWithUser,
    generatePublicLink,
    revokePublicLink,
    renameItem,
    moveItem,
    fetchFolderTree,
    fetchFileActivity,
    fetchItemShares,
    revokeItemShare,
    updateSharePermission,
    updateFileContent,
    fetchDuplicates,
    cleanupDuplicates,
    getOrganizePlan,
    executeOrganize,
    getFilePrivacyReport,
    stripFilePrivacy,
    setItemTtl,
    createDropBox,
    fetchDropBoxes,
    toggleDropBox,
    deleteDropBox,
  };

  return <FilesContext.Provider value={value}>{children}</FilesContext.Provider>;
}

export { FilesContext };
