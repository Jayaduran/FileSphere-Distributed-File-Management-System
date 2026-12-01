import api from '../services/api';

const CHUNK_SIZE = 1024 * 1024 * 4; // 4MB per chunk for responsive pause/resume
const DIRECT_UPLOAD_LIMIT = 1024 * 1024 * 5; // 5MB direct upload; >5MB uses parallel resumable chunks
const CHUNK_CONCURRENCY = 4; // Parallel chunk uploads for files > 5MB

export class ChunkUploader {
  constructor(fileBlob, folderId, batchId, onProgress, onStatusChange) {
    this.uploadId = Math.random().toString(36).substr(2, 9);
    this.fileBlob = fileBlob;
    this.folderId = folderId || 'root';
    this.batchId = batchId;
    this.name = fileBlob.name;
    this.totalChunks = fileBlob.size <= DIRECT_UPLOAD_LIMIT ? 1 : Math.ceil(fileBlob.size / CHUNK_SIZE) || 1;
    this.chunkIndex = 0;
    this.completedChunks = new Set();
    this.chunkBytesLoaded = new Map();
    this.progress = 0;
    this.status = 'pending'; // pending, uploading, paused, cancelled, completed, error
    this.controllers = new Set();
    this.dbId = null;
    this.uploadedFile = null;

    this.onProgress = onProgress;
    this.onStatusChange = onStatusChange;
    this._lastProgressTime = 0;
  }

  _abortActive() {
    for (const ctrl of this.controllers) {
      try { ctrl.abort(); } catch (e) {}
    }
    this.controllers.clear();
  }

  // Throttle progress updates to at most once per 80ms to keep main thread completely unblocked (60fps)
  _reportProgress(newPercent) {
    const clamped = Math.min(99, Math.max(this.progress, newPercent));
    const now = Date.now();
    if (clamped !== this.progress && (now - this._lastProgressTime > 80 || clamped === 99 || clamped === 0)) {
      this._lastProgressTime = now;
      this.progress = clamped;
      if (this.onProgress) {
        this.onProgress(this);
      }
    }
  }

  _recomputeChunkProgress() {
    if (!this.fileBlob.size) return;
    let loaded = 0;
    for (const bytes of this.chunkBytesLoaded.values()) {
      loaded += bytes;
    }
    const pct = Math.round((loaded * 100) / this.fileBlob.size);
    this._reportProgress(pct);
  }

  // Called by the queue runner — begins or resumes uploading
  async run() {
    if (this.status === 'cancelled' || this.status === 'paused') return;
    this.status = 'uploading';
    this.onStatusChange(this);
    await this._process();
  }

  // Pause the currently active chunk upload immediately
  pause() {
    if (this.status === 'uploading' || this.status === 'pending') {
      this.status = 'paused';
      this._abortActive();
      this.onStatusChange(this);
    }
  }

  // Resume from paused
  resume() {
    if (this.status === 'paused') {
      this.status = 'pending';
      this.onStatusChange(this);
    }
  }

  // Hard cancel — abort immediately and wipe temp chunks on server
  async cancel() {
    const wasUploading = this.status === 'uploading';
    this.status = 'cancelled';
    this._abortActive();
    this.onStatusChange(this);

    // Call server cleanup in background if chunks were sent
    if (wasUploading || this.completedChunks.size > 0 || this.chunkIndex > 0) {
      api.delete(`/files/upload-cancel/${this.uploadId}`).catch(() => {});
    }
  }

  async _process() {
    try {
      // Direct upload for files <= 50MB to maximize network speed and reduce roundtrips
      if (this.fileBlob.size <= DIRECT_UPLOAD_LIMIT) {
        const formData = new FormData();
        formData.append('file', this.fileBlob, this.name);
        if (this.folderId && this.folderId !== 'root') {
          formData.append('folderId', this.folderId);
        }

        const ctrl = new AbortController();
        this.controllers.add(ctrl);

        try {
          const res = await api.post('/files/upload', formData, {
            signal: ctrl.signal,
            headers: { 'Content-Type': 'multipart/form-data' },
            onUploadProgress: (progressEvent) => {
              if (this.status !== 'uploading') return;
              if (progressEvent.total) {
                const pct = Math.round((progressEvent.loaded * 100) / progressEvent.total);
                this._reportProgress(pct);
              }
            }
          });

          if (this.status === 'cancelled' || this.status === 'paused') return;

          this.uploadedFile = res.data;
          this.dbId = res.data.id;
          this.progress = 100;
          this.status = 'completed';
          this.onStatusChange(this);
        } finally {
          this.controllers.delete(ctrl);
        }
        return;
      }

      // Parallel chunked upload for larger files (> 50MB)
      const pendingIndices = [];
      for (let i = 0; i < this.totalChunks; i++) {
        if (!this.completedChunks.has(i)) pendingIndices.push(i);
      }

      let cursor = 0;
      const uploadWorker = async () => {
        while (this.status === 'uploading') {
          const nextPos = cursor++;
          if (nextPos >= pendingIndices.length) break;
          const idx = pendingIndices[nextPos];

          const start = idx * CHUNK_SIZE;
          const end = Math.min(start + CHUNK_SIZE, this.fileBlob.size);
          const chunkBlob = this.fileBlob.slice(start, end);
          const expectedChunkBytes = end - start;

          const formData = new FormData();
          formData.append('chunk', chunkBlob, this.name);
          formData.append('uploadId', this.uploadId);
          formData.append('chunkIndex', String(idx));

          const ctrl = new AbortController();
          this.controllers.add(ctrl);

          try {
            await api.post('/files/upload-chunk', formData, {
              signal: ctrl.signal,
              headers: { 'Content-Type': 'multipart/form-data' },
              onUploadProgress: (progressEvent) => {
                if (this.status !== 'uploading') return;
                const loaded = progressEvent.total
                  ? Math.min(expectedChunkBytes, Math.round((progressEvent.loaded / progressEvent.total) * expectedChunkBytes))
                  : Math.min(expectedChunkBytes, progressEvent.loaded);
                this.chunkBytesLoaded.set(idx, loaded);
                this._recomputeChunkProgress();
              }
            });
          } finally {
            this.controllers.delete(ctrl);
          }

          if (this.status !== 'uploading') return;
          this.completedChunks.add(idx);
          this.chunkBytesLoaded.set(idx, expectedChunkBytes);
          this.chunkIndex = this.completedChunks.size;
          this._recomputeChunkProgress();
        }
      };

      const workerCount = Math.min(CHUNK_CONCURRENCY, pendingIndices.length);
      await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));

      // All chunks sent and still in uploading state — finalize
      if (this.status === 'uploading' && this.completedChunks.size === this.totalChunks) {
        const finishData = {
          uploadId: this.uploadId,
          originalName: this.name,
          mimeType: this.fileBlob.type,
          size: this.fileBlob.size,
          folderId: this.folderId,
          totalChunks: this.totalChunks,
        };
        const res = await api.post('/files/upload-finish', finishData);
        if (this.status === 'cancelled' || this.status === 'paused') return;
        this.uploadedFile = res.data;
        this.dbId = res.data.id;
        this.progress = 100;
        this.status = 'completed';
        this.onStatusChange(this);
      }
    } catch (err) {
      if (err.name === 'CanceledError' || err.name === 'AbortError' || err.code === 'ERR_CANCELED') {
        // Aborted cleanly by pause() or cancel()
      } else {
        if (this.status === 'uploading') {
          this.status = 'error';
          this.onStatusChange(this);
        }
      }
    }
  }
}
