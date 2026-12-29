export const MAX_FEEDBACK_SCREENSHOTS = 4;
export const MAX_FEEDBACK_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_FEEDBACK_TOTAL_BYTES = 10 * 1024 * 1024;
const COMPRESS_TRIGGER_BYTES = 1.5 * 1024 * 1024;
const COMPRESS_MAX_EDGE = 1920;

const SUPPORTED_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

export interface LocalFeedbackScreenshot {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  dataBase64: string;
  previewUrl: string;
}

export function formatFeedbackBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function mimeToExt(mime: string): string {
  const low = mime.toLowerCase();
  if (low === 'image/jpeg' || low === 'image/jpg') return 'jpg';
  if (low === 'image/webp') return 'webp';
  if (low === 'image/gif') return 'gif';
  return 'png';
}

function normalizeMime(file: File): string {
  const raw = (file.type || '').trim().toLowerCase();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (SUPPORTED_MIMES.has(raw)) return raw;
  const lowName = (file.name || '').toLowerCase();
  if (lowName.endsWith('.jpg') || lowName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowName.endsWith('.webp')) return 'image/webp';
  if (lowName.endsWith('.gif')) return 'image/gif';
  if (lowName.endsWith('.png')) return 'image/png';
  return raw;
}

function estimateBase64Bytes(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

async function compressImageIfNeeded(
  file: File,
  mimeType: string,
): Promise<{ mimeType: string; dataBase64: string; sizeBytes: number } | null> {
  if (mimeType === 'image/gif') return null;
  if (
    typeof document === 'undefined' ||
    typeof createImageBitmap !== 'function' ||
    file.size <= COMPRESS_TRIGGER_BYTES
  ) {
    return null;
  }
  try {
    const bitmap = await createImageBitmap(file);
    let canvas: HTMLCanvasElement | null = null;
    try {
      const { width, height } = bitmap;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null;
      }
      const scale = Math.min(1, COMPRESS_MAX_EDGE / Math.max(width, height, 1));
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));
      canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);

      let dataUrl = canvas.toDataURL('image/webp', 0.86);
      let outMime = 'image/webp';
      if (!dataUrl.startsWith('data:image/webp')) {
        dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        outMime = 'image/jpeg';
      }
      const comma = dataUrl.indexOf(',');
      if (comma < 0) return null;
      const dataBase64 = dataUrl.slice(comma + 1);
      const sizeBytes = estimateBase64Bytes(dataBase64);
      if (sizeBytes > 0 && sizeBytes < file.size) {
        return { mimeType: outMime, dataBase64, sizeBytes };
      }
      return null;
    } finally {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      bitmap.close?.();
    }
  } catch {
    return null;
  }
}

export async function processFeedbackImageFiles(
  files: ReadonlyArray<File>,
  existing: ReadonlyArray<LocalFeedbackScreenshot>,
): Promise<{
  added: LocalFeedbackScreenshot[];
  errors: string[];
}> {
  const added: LocalFeedbackScreenshot[] = [];
  const errors: string[] = [];
  let runningCount = existing.length;
  let runningBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);

  for (const file of files) {
    if (runningCount >= MAX_FEEDBACK_SCREENSHOTS) {
      errors.push(`最多支持附带 ${MAX_FEEDBACK_SCREENSHOTS} 张截图，超出部分已忽略`);
      break;
    }
    const mimeType = normalizeMime(file);
    if (!SUPPORTED_MIMES.has(mimeType)) {
      errors.push(`「${file.name || '图片'}」格式不受支持（仅支持 PNG / JPEG / WebP / GIF）`);
      continue;
    }

    let finalMime = mimeType;
    let dataBase64 = '';
    let sizeBytes = 0;

    try {
      const compressed = await compressImageIfNeeded(file, mimeType);
      if (compressed) {
        finalMime = compressed.mimeType;
        dataBase64 = compressed.dataBase64;
        sizeBytes = compressed.sizeBytes;
      } else {
        const buf = await file.arrayBuffer();
        const u8 = new Uint8Array(buf);
        sizeBytes = u8.byteLength;
        dataBase64 = bytesToBase64(u8);
      }
    } catch {
      errors.push(`「${file.name || '图片'}」读取失败，可能文件已损坏或尚未从云端下载`);
      continue;
    }

    if (sizeBytes <= 0) {
      errors.push(`「${file.name || '图片'}」内容为空`);
      continue;
    }
    if (sizeBytes > MAX_FEEDBACK_IMAGE_BYTES) {
      errors.push(`「${file.name || '图片'}」压缩后仍超过单张 4 MB 上限`);
      continue;
    }
    if (runningBytes + sizeBytes > MAX_FEEDBACK_TOTAL_BYTES) {
      errors.push('所有截图总大小超出 10 MB 上限，请移除部分截图后再添加');
      continue;
    }

    const ext = mimeToExt(finalMime);
    const rawBase = (file.name || '').replace(/\.[^.]+$/, '').trim();
    const safeName = rawBase
      ? `${rawBase}.${ext}`
      : `screenshot-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.${ext}`;

    added.push({
      id: `shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: safeName,
      mimeType: finalMime,
      sizeBytes,
      dataBase64,
      previewUrl: `data:${finalMime};base64,${dataBase64}`,
    });
    runningCount++;
    runningBytes += sizeBytes;
  }

  return { added, errors };
}

export function canCaptureDisplayScreenshot(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices !== 'undefined' &&
    typeof navigator.mediaDevices.getDisplayMedia === 'function' &&
    typeof document !== 'undefined'
  );
}

/**
 * Captures a single frame of the current browser tab / selected window via getDisplayMedia,
 * immediately stopping all media tracks afterward so the sharing banner vanishes instantly.
 * Returns `null` silently if the user cancels the browser picker.
 */
export async function captureDisplayScreenshot(opts?: {
  existingBytes?: number;
  onBeforeGrab?: () => void;
  onAfterGrab?: () => void;
}): Promise<LocalFeedbackScreenshot | null> {
  if (!canCaptureDisplayScreenshot()) {
    throw new Error('当前浏览器不支持网页一键截屏，请直接粘贴或上传系统截图');
  }

  let stream: MediaStream | null = null;
  let video: HTMLVideoElement | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    const constraints: MediaStreamConstraints & { preferCurrentTab?: boolean } = {
      video: {
        displaySurface: 'browser',
      } as MediaTrackConstraints,
      audio: false,
      preferCurrentTab: true,
    };
    stream = await navigator.mediaDevices.getDisplayMedia(constraints);
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      throw new Error('未获取到有效画面帧');
    }

    opts?.onBeforeGrab?.();
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      } else {
        setTimeout(resolve, 60);
      }
    });

    video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    const activeVideo = video;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanupHandlers = () => {
        activeVideo.onloadedmetadata = null;
        activeVideo.onerror = null;
      };
      const finishReady = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        cleanupHandlers();
        try {
          const playRes = activeVideo.play?.();
          if (playRes && typeof playRes.then === 'function') {
            void playRes.then(
              () => resolve(),
              () => resolve(),
            );
          } else {
            resolve();
          }
        } catch {
          resolve();
        }
      };
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupHandlers();
        reject(new Error('截屏画面加载超时'));
      }, 5000);
      activeVideo.onloadedmetadata = finishReady;
      activeVideo.onerror = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        cleanupHandlers();
        reject(new Error('截屏视频流读取失败'));
      };
      try {
        activeVideo.srcObject = stream;
      } catch (assignErr) {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          cleanupHandlers();
          reject(assignErr);
        }
        return;
      }
      if (activeVideo.readyState >= 1) {
        finishReady();
      }
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 120));

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) {
      throw new Error('未能捕获有效屏幕画面（画面尺寸为空），请重试或改用粘贴截图');
    }
    const scale = Math.min(1, COMPRESS_MAX_EDGE / Math.max(vw, vh, 1));
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vw * scale));
    canvas.height = Math.max(1, Math.round(vh * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('无法初始化画布上下文');
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    let dataUrl = canvas.toDataURL('image/webp', 0.86);
    let mimeType = 'image/webp';
    if (!dataUrl.startsWith('data:image/webp')) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.85);
      mimeType = 'image/jpeg';
    }
    let comma = dataUrl.indexOf(',');
    let dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
    let sizeBytes = estimateBase64Bytes(dataBase64);
    if (sizeBytes > MAX_FEEDBACK_IMAGE_BYTES) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.68);
      mimeType = 'image/jpeg';
      comma = dataUrl.indexOf(',');
      dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
      sizeBytes = estimateBase64Bytes(dataBase64);
    }
    if (!dataBase64 || sizeBytes <= 0) {
      throw new Error('截取画面为空，请重试或改用粘贴截图');
    }
    if (sizeBytes > MAX_FEEDBACK_IMAGE_BYTES) {
      throw new Error('截取画面体积超出单张 4 MB 上限，请改用区域截图后粘贴');
    }
    if ((opts?.existingBytes ?? 0) + sizeBytes > MAX_FEEDBACK_TOTAL_BYTES) {
      throw new Error('加入该截屏后将超出 10 MB 总大小上限，请先移除已有截图');
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    return {
      id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: `screen-capture-${stamp}.${mimeToExt(mimeType)}`,
      mimeType,
      sizeBytes,
      dataBase64,
      previewUrl: dataUrl,
    };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'AbortError' || name === 'NotAllowedError') {
      return null;
    }
    throw err;
  } finally {
    if (video) {
      video.onloadedmetadata = null;
      video.onerror = null;
      try {
        video.pause();
      } catch {
        // ignore
      }
      try {
        video.srcObject = null;
      } catch {
        // ignore
      }
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    opts?.onAfterGrab?.();
  }
}
