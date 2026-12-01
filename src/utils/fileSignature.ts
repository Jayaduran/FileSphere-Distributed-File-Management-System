import crypto from 'crypto';
import path from 'path';

export interface FileTypeInspection {
  detectedMime: string;
  category: 'image' | 'video' | 'audio' | 'document' | 'archive' | 'code' | 'other';
  isVerified: boolean;
  isExecutableOrSuspicious: boolean;
}

/**
 * Computes a SHA-256 hexadecimal hash from a buffer.
 */
export function computeBufferHash(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Inspects binary magic numbers (first 64 bytes) to reliably detect the actual file type
 * and guard against file extension spoofing (e.g. an .exe disguised as a .pdf).
 */
export function inspectFileSignature(
  buffer: Buffer,
  declaredMime?: string,
  fileName?: string
): FileTypeInspection {
  const ext = fileName ? path.extname(fileName).toLowerCase().replace('.', '') : '';
  const len = buffer.length;

  if (len >= 2) {
    // Windows PE Executable (MZ)
    if (buffer[0] === 0x4d && buffer[1] === 0x5a) {
      return {
        detectedMime: 'application/x-msdownload',
        category: 'other',
        isVerified: true,
        isExecutableOrSuspicious: true,
      };
    }
  }

  if (len >= 4) {
    // Linux ELF Executable
    if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
      return {
        detectedMime: 'application/x-executable',
        category: 'other',
        isVerified: true,
        isExecutableOrSuspicious: true,
      };
    }

    // PDF (%PDF)
    if (buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) {
      return {
        detectedMime: 'application/pdf',
        category: 'document',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // GIF (GIF87a / GIF89a)
    if (
      buffer[0] === 0x47 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x38
    ) {
      return {
        detectedMime: 'image/gif',
        category: 'image',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // ZIP and ZIP-based Office formats (DOCX, XLSX, PPTX, APK, JAR)
    if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
      let mime = 'application/zip';
      let cat: FileTypeInspection['category'] = 'archive';

      if (['docx', 'doc'].includes(ext)) {
        mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        cat = 'document';
      } else if (['xlsx', 'xls'].includes(ext)) {
        mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        cat = 'document';
      } else if (['pptx', 'ppt'].includes(ext)) {
        mime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
        cat = 'document';
      }

      return {
        detectedMime: mime,
        category: cat,
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // FLAC (fLaC)
    if (buffer[0] === 0x66 && buffer[1] === 0x4c && buffer[2] === 0x61 && buffer[3] === 0x43) {
      return {
        detectedMime: 'audio/flac',
        category: 'audio',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // OGG (OggS)
    if (buffer[0] === 0x4f && buffer[1] === 0x67 && buffer[2] === 0x67 && buffer[3] === 0x53) {
      return {
        detectedMime: 'audio/ogg',
        category: 'audio',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }
  }

  if (len >= 3) {
    // JPEG / JPG (\xFF\xD8\xFF)
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return {
        detectedMime: 'image/jpeg',
        category: 'image',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // MP3 with ID3 tag (ID3)
    if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) {
      return {
        detectedMime: 'audio/mpeg',
        category: 'audio',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }
  }

  if (len >= 8) {
    // PNG (\x89PNG\r\n\x1a\n)
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return {
        detectedMime: 'image/png',
        category: 'image',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // WebP (RIFF .... WEBP)
    if (
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x45 &&
      buffer[10] === 0x42 &&
      buffer[11] === 0x50
    ) {
      return {
        detectedMime: 'image/webp',
        category: 'image',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // WAV (RIFF .... WAVE)
    if (
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x41 &&
      buffer[10] === 0x56 &&
      buffer[11] === 0x45
    ) {
      return {
        detectedMime: 'audio/wav',
        category: 'audio',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // MP4 / MOV (ftyp box at offset 4)
    if (
      buffer[4] === 0x66 &&
      buffer[5] === 0x74 &&
      buffer[6] === 0x79 &&
      buffer[7] === 0x70
    ) {
      return {
        detectedMime: 'video/mp4',
        category: 'video',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }

    // 7-Zip (7z\xBC\xAF\x27\x1C)
    if (
      buffer[0] === 0x37 &&
      buffer[1] === 0x7a &&
      buffer[2] === 0xbc &&
      buffer[3] === 0xaf &&
      buffer[4] === 0x27 &&
      buffer[5] === 0x1c
    ) {
      return {
        detectedMime: 'application/x-7z-compressed',
        category: 'archive',
        isVerified: true,
        isExecutableOrSuspicious: false,
      };
    }
  }

  // Fallback to extension and declared MIME heuristic
  const fallbackCategory = categorizeByExtensionOrMime(ext, declaredMime);
  return {
    detectedMime: declaredMime || 'application/octet-stream',
    category: fallbackCategory,
    isVerified: false,
    isExecutableOrSuspicious: ['exe', 'bat', 'cmd', 'sh', 'bin', 'msi', 'vbs', 'ps1'].includes(ext),
  };
}

/**
 * Determines file category from extension and MIME type.
 */
export function categorizeByExtensionOrMime(
  ext: string,
  mime?: string
): 'image' | 'video' | 'audio' | 'document' | 'archive' | 'code' | 'other' {
  const e = ext.toLowerCase().replace('.', '');
  const m = (mime || '').toLowerCase();

  if (m.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif', 'tiff'].includes(e)) {
    return 'image';
  }
  if (m.startsWith('video/') || ['mp4', 'mkv', 'avi', 'mov', 'webm', 'wmv', 'flv', 'm4v'].includes(e)) {
    return 'video';
  }
  if (m.startsWith('audio/') || ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'wma'].includes(e)) {
    return 'audio';
  }
  if (
    m.includes('pdf') ||
    m.includes('word') ||
    m.includes('excel') ||
    m.includes('powerpoint') ||
    m.includes('document') ||
    m.includes('text/') ||
    ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'csv', 'odt', 'ods'].includes(e)
  ) {
    return 'document';
  }
  if (
    m.includes('zip') ||
    m.includes('tar') ||
    m.includes('compressed') ||
    ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'].includes(e)
  ) {
    return 'archive';
  }
  if (
    ['js', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'cpp', 'cs', 'go', 'rs', 'php', 'rb', 'html', 'css', 'scss', 'json', 'yaml', 'yml', 'xml', 'sql', 'sh', 'dart'].includes(e)
  ) {
    return 'code';
  }
  return 'other';
}

