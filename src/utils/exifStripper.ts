/**
 * Zero-dependency, pure binary EXIF & Metadata Privacy Sanitizer.
 * Safely strips GPS coordinates, camera hardware serials, timestamps,
 * and user identifiers from JPEG, PNG, and WebP images.
 */

export interface ImagePrivacyReport {
  isSupportedFormat: boolean;
  hasPrivacyRisks: boolean;
  hasGps: boolean;
  deviceMake?: string;
  deviceModel?: string;
  software?: string;
  dateTaken?: string;
  metadataBytesEstimate: number;
  detectedFormat: 'jpeg' | 'png' | 'webp' | 'unknown';
}

export interface StripResult {
  cleanBuffer: Buffer;
  strippedBytes: number;
  detectedFormat: 'jpeg' | 'png' | 'webp' | 'unknown';
  wasModified: boolean;
}

// ---------------------------------------------------------------------------
// CRC32 Table for PNG Chunk Recalculation
// ---------------------------------------------------------------------------
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// JPEG EXIF Inspection & Stripping
// ---------------------------------------------------------------------------

function isJpeg(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function parseJpegMetadata(buf: Buffer): {
  hasGps: boolean;
  deviceMake?: string;
  deviceModel?: string;
  software?: string;
  dateTaken?: string;
  metadataBytes: number;
} {
  let offset = 2;
  let hasGps = false;
  let deviceMake: string | undefined;
  let deviceModel: string | undefined;
  let software: string | undefined;
  let dateTaken: string | undefined;
  let metadataBytes = 0;

  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];

    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }

    if (offset + 4 > buf.length) break;
    const length = buf.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buf.length) break;

    const segmentPayload = buf.slice(offset + 4, offset + 2 + length);

    // APP1: EXIF or XMP
    if (marker === 0xe1) {
      metadataBytes += length + 2;

      // Check Exif header
      if (segmentPayload.length > 6 && segmentPayload.slice(0, 6).toString('ascii') === 'Exif\0\0') {
        const tiffData = segmentPayload.slice(6);
        const tiffInfo = parseTiffHeader(tiffData);
        if (tiffInfo.hasGps) hasGps = true;
        if (tiffInfo.deviceMake) deviceMake = tiffInfo.deviceMake;
        if (tiffInfo.deviceModel) deviceModel = tiffInfo.deviceModel;
        if (tiffInfo.software) software = tiffInfo.software;
        if (tiffInfo.dateTaken) dateTaken = tiffInfo.dateTaken;
      }

      // Check XMP header
      const strPayload = segmentPayload.toString('utf-8', 0, Math.min(segmentPayload.length, 500));
      if (strPayload.includes('http://ns.adobe.com/xap/1.0/')) {
        if (strPayload.includes('GPS') || strPayload.includes('Location')) {
          hasGps = true;
        }
      }
    } else if (marker === 0xe2 || marker === 0xed || marker === 0xfe) {
      // APP2 (FlashPix), APP13 (Photoshop IRB), COM (Comment)
      metadataBytes += length + 2;
    }

    offset += 2 + length;
    if (marker === 0xda) break; // Start of Scan (SOS) - image stream follows
  }

  return { hasGps, deviceMake, deviceModel, software, dateTaken, metadataBytes };
}

function parseTiffHeader(tiff: Buffer): {
  hasGps: boolean;
  deviceMake?: string;
  deviceModel?: string;
  software?: string;
  dateTaken?: string;
} {
  let hasGps = false;
  let deviceMake: string | undefined;
  let deviceModel: string | undefined;
  let software: string | undefined;
  let dateTaken: string | undefined;

  if (tiff.length < 8) return { hasGps };

  const isLittle = tiff[0] === 0x49 && tiff[1] === 0x49; // 'II'
  const isBig = tiff[0] === 0x4d && tiff[1] === 0x4d;    // 'MM'
  if (!isLittle && !isBig) return { hasGps };

  const readU16 = (o: number) => isLittle ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o);
  const readU32 = (o: number) => isLittle ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o);

  try {
    const firstIfdOffset = readU32(4);
    if (firstIfdOffset + 2 > tiff.length) return { hasGps };

    const numEntries = readU16(firstIfdOffset);
    let entryOffset = firstIfdOffset + 2;

    for (let i = 0; i < numEntries && entryOffset + 12 <= tiff.length; i++) {
      const tag = readU16(entryOffset);
      const count = readU32(entryOffset + 4);
      const valOffset = readU32(entryOffset + 8);

      if (tag === 0x8825) {
        // GPS IFD Pointer
        hasGps = true;
      } else if (tag === 0x010f && count > 0 && valOffset < tiff.length) {
        // Make
        deviceMake = tiff.toString('utf-8', valOffset, Math.min(valOffset + count, tiff.length)).replace(/\0+$/, '').trim();
      } else if (tag === 0x0110 && count > 0 && valOffset < tiff.length) {
        // Model
        deviceModel = tiff.toString('utf-8', valOffset, Math.min(valOffset + count, tiff.length)).replace(/\0+$/, '').trim();
      } else if (tag === 0x0131 && count > 0 && valOffset < tiff.length) {
        // Software
        software = tiff.toString('utf-8', valOffset, Math.min(valOffset + count, tiff.length)).replace(/\0+$/, '').trim();
      } else if (tag === 0x0132 && count > 0 && valOffset < tiff.length) {
        // DateTime
        dateTaken = tiff.toString('utf-8', valOffset, Math.min(valOffset + count, tiff.length)).replace(/\0+$/, '').trim();
      }

      entryOffset += 12;
    }
  } catch (e) {
    // Gracefully handle malformed TIFF data
  }

  return { hasGps, deviceMake, deviceModel, software, dateTaken };
}

function stripJpeg(buf: Buffer): Buffer {
  const parts: Buffer[] = [buf.slice(0, 2)]; // SOI
  let offset = 2;

  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      parts.push(buf.slice(offset));
      break;
    }

    const marker = buf[offset + 1];

    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(buf.slice(offset, offset + 2));
      offset += 2;
      continue;
    }

    const length = buf.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buf.length) {
      parts.push(buf.slice(offset));
      break;
    }

    // Strip APP1 (EXIF/XMP), APP2 (Extended), APP13 (Photoshop metadata), COM (Comment)
    const shouldStrip = marker === 0xe1 || marker === 0xe2 || marker === 0xed || marker === 0xfe;

    if (!shouldStrip) {
      parts.push(buf.slice(offset, offset + 2 + length));
    }

    offset += 2 + length;

    // Once Start Of Scan (SOS 0xDA) is reached, the rest is the compressed image data
    if (marker === 0xda) {
      parts.push(buf.slice(offset));
      break;
    }
  }

  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// PNG Inspection & Stripping
// ---------------------------------------------------------------------------

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPng(buf: Buffer): boolean {
  return buf.length >= 8 && buf.slice(0, 8).equals(PNG_HEADER);
}

function parsePngMetadata(buf: Buffer): { hasGps: boolean; metadataBytes: number; software?: string } {
  let offset = 8;
  let hasGps = false;
  let metadataBytes = 0;
  let software: string | undefined;

  const METADATA_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const chunkType = buf.toString('ascii', offset + 4, offset + 8);

    if (METADATA_CHUNKS.has(chunkType)) {
      metadataBytes += 12 + length;
      if (chunkType === 'eXIf') {
        hasGps = true;
      }
      if (chunkType === 'tEXt' || chunkType === 'iTXt') {
        const textPayload = buf.toString('utf-8', offset + 8, Math.min(offset + 8 + length, buf.length));
        if (textPayload.includes('GPS') || textPayload.includes('Location')) {
          hasGps = true;
        }
        if (textPayload.toLowerCase().includes('software')) {
          software = textPayload.split('\0')[1] || software;
        }
      }
    }

    offset += 12 + length;
    if (chunkType === 'IEND') break;
  }

  return { hasGps, metadataBytes, software };
}

function stripPng(buf: Buffer): Buffer {
  const parts: Buffer[] = [buf.slice(0, 8)]; // Header
  let offset = 8;

  // Metadata chunks to omit:
  // eXIf: embedded EXIF
  // tEXt, zTXt, iTXt: text comments, XML, author, GPS
  // tIME: last modification timestamp
  const STRIP_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const chunkType = buf.toString('ascii', offset + 4, offset + 8);
    const totalChunkLength = 12 + length;

    if (offset + totalChunkLength > buf.length) {
      parts.push(buf.slice(offset));
      break;
    }

    if (!STRIP_CHUNKS.has(chunkType)) {
      parts.push(buf.slice(offset, offset + totalChunkLength));
    }

    offset += totalChunkLength;
    if (chunkType === 'IEND') break;
  }

  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// WebP Inspection & Stripping
// ---------------------------------------------------------------------------

function isWebP(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.slice(0, 4).toString('ascii') === 'RIFF' &&
    buf.slice(8, 12).toString('ascii') === 'WEBP'
  );
}

function parseWebPMetadata(buf: Buffer): { hasGps: boolean; metadataBytes: number } {
  let offset = 12;
  let hasGps = false;
  let metadataBytes = 0;

  while (offset + 8 <= buf.length) {
    const chunkHeader = buf.slice(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const paddedSize = chunkSize + (chunkSize % 2);

    if (chunkHeader === 'EXIF' || chunkHeader === 'XMP ') {
      metadataBytes += 8 + paddedSize;
      hasGps = true;
    }

    offset += 8 + paddedSize;
  }

  return { hasGps, metadataBytes };
}

function stripWebP(buf: Buffer): Buffer {
  if (buf.length < 12) return buf;

  const parts: Buffer[] = [];
  let offset = 12;

  while (offset + 8 <= buf.length) {
    const chunkHeader = buf.slice(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const paddedSize = chunkSize + (chunkSize % 2);

    if (offset + 8 + paddedSize > buf.length) {
      parts.push(buf.slice(offset));
      break;
    }

    // Strip EXIF and XMP chunks
    if (chunkHeader !== 'EXIF' && chunkHeader !== 'XMP ') {
      parts.push(buf.slice(offset, offset + 8 + paddedSize));
    }

    offset += 8 + paddedSize;
  }

  const payload = Buffer.concat(parts);
  const newSize = payload.length + 4; // 'WEBP' is 4 bytes

  const newHeader = Buffer.alloc(12);
  newHeader.write('RIFF', 0, 4, 'ascii');
  newHeader.writeUInt32LE(newSize, 4);
  newHeader.write('WEBP', 8, 4, 'ascii');

  return Buffer.concat([newHeader, payload]);
}

// ---------------------------------------------------------------------------
// Public API Functions
// ---------------------------------------------------------------------------

/**
 * Inspects an image buffer for privacy hazards (GPS coordinates, device model, software info).
 */
export function inspectImagePrivacy(buffer: Buffer, mimeType?: string): ImagePrivacyReport {
  if (isJpeg(buffer)) {
    const info = parseJpegMetadata(buffer);
    const hasPrivacyRisks = info.hasGps || Boolean(info.deviceMake || info.deviceModel || info.dateTaken);
    return {
      isSupportedFormat: true,
      hasPrivacyRisks,
      hasGps: info.hasGps,
      deviceMake: info.deviceMake,
      deviceModel: info.deviceModel,
      software: info.software,
      dateTaken: info.dateTaken,
      metadataBytesEstimate: info.metadataBytes,
      detectedFormat: 'jpeg',
    };
  }

  if (isPng(buffer)) {
    const info = parsePngMetadata(buffer);
    const hasPrivacyRisks = info.hasGps || info.metadataBytes > 0;
    return {
      isSupportedFormat: true,
      hasPrivacyRisks,
      hasGps: info.hasGps,
      software: info.software,
      metadataBytesEstimate: info.metadataBytes,
      detectedFormat: 'png',
    };
  }

  if (isWebP(buffer)) {
    const info = parseWebPMetadata(buffer);
    return {
      isSupportedFormat: true,
      hasPrivacyRisks: info.metadataBytes > 0,
      hasGps: info.hasGps,
      metadataBytesEstimate: info.metadataBytes,
      detectedFormat: 'webp',
    };
  }

  return {
    isSupportedFormat: false,
    hasPrivacyRisks: false,
    hasGps: false,
    metadataBytesEstimate: 0,
    detectedFormat: 'unknown',
  };
}

/**
 * Strips all EXIF, GPS, camera identifiers, and tracking tags from the buffer.
 * Returns the sanitized buffer and byte savings.
 */
export function stripImageMetadata(buffer: Buffer, mimeType?: string): StripResult {
  if (isJpeg(buffer)) {
    const cleanBuffer = stripJpeg(buffer);
    const strippedBytes = Math.max(0, buffer.length - cleanBuffer.length);
    return {
      cleanBuffer,
      strippedBytes,
      detectedFormat: 'jpeg',
      wasModified: strippedBytes > 0,
    };
  }

  if (isPng(buffer)) {
    const cleanBuffer = stripPng(buffer);
    const strippedBytes = Math.max(0, buffer.length - cleanBuffer.length);
    return {
      cleanBuffer,
      strippedBytes,
      detectedFormat: 'png',
      wasModified: strippedBytes > 0,
    };
  }

  if (isWebP(buffer)) {
    const cleanBuffer = stripWebP(buffer);
    const strippedBytes = Math.max(0, buffer.length - cleanBuffer.length);
    return {
      cleanBuffer,
      strippedBytes,
      detectedFormat: 'webp',
      wasModified: strippedBytes > 0,
    };
  }

  return {
    cleanBuffer: buffer,
    strippedBytes: 0,
    detectedFormat: 'unknown',
    wasModified: false,
  };
}
