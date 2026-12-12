import fs from 'fs';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env';

let cachedClient: S3Client | null = null;

export function isR2Configured(): boolean {
  return Boolean(
    env.R2_ACCOUNT_ID &&
      env.R2_ACCESS_KEY_ID &&
      env.R2_SECRET_ACCESS_KEY &&
      env.R2_BUCKET_NAME &&
      !env.R2_ACCOUNT_ID.includes('your_'),
  );
}

function getR2Client(): S3Client | null {
  if (!isR2Configured()) return null;
  if (cachedClient) return cachedClient;

  cachedClient = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID!,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
    },
  });
  return cachedClient;
}

export function isPrivateR2Key(objectKey: string): boolean {
  const clean = objectKey.replace(/^\/+/, '');
  return clean.startsWith('candidate-documents/') || clean.startsWith('applicant-copies/');
}

export function toProtectedPrivateUrl(
  urlOrPath?: string | null,
  defaultFolder: 'candidate-documents' | 'applicant-copies' = 'candidate-documents',
): string | null {
  if (!urlOrPath) return null;
  const s = String(urlOrPath).trim();
  if (!s) return null;
  if (/^\/api\/uploads\/(?:candidate-documents|applicant-copies)\/[^/?#]+$/i.test(s)) {
    return s;
  }
  const key = extractR2KeyFromUrl(s);
  if (key) {
    const cleanKey = key.replace(/^\/+/, '');
    if (cleanKey.startsWith('candidate-documents/') || cleanKey.startsWith('applicant-copies/')) {
      return `/api/uploads/${cleanKey}`;
    }
    const base = cleanKey.split('/').pop();
    return base ? `/api/uploads/${defaultFolder}/${base}` : s;
  }
  if (/^\/uploads\/(candidate-documents|applicant-copies)\//i.test(s)) {
    return `/api${s.split('?')[0]}`;
  }
  return s;
}

export function getR2PublicUrl(objectKey: string): string | null {
  if (!isR2Configured() || !env.R2_BUCKET_NAME) return null;
  const cleanKey = objectKey.replace(/^\/+/, '');
  if (isPrivateR2Key(cleanKey)) {
    return `/api/uploads/${cleanKey}`;
  }
  if (env.R2_PUBLIC_DOMAIN) {
    return `${env.R2_PUBLIC_DOMAIN.replace(/\/+$/, '')}/${cleanKey}`;
  }
  return `https://${env.R2_BUCKET_NAME}.${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${cleanKey}`;
}

export function extractR2KeyFromUrl(urlOrPath?: string | null): string | null {
  if (!urlOrPath) return null;
  const raw = String(urlOrPath).trim().split('?')[0].split('#')[0];
  if (!raw) return null;

  if (env.R2_PUBLIC_DOMAIN) {
    const base = env.R2_PUBLIC_DOMAIN.replace(/\/+$/, '');
    if (raw.startsWith(base + '/')) {
      return raw.slice(base.length + 1);
    }
  }

  const r2DomainMatch = raw.match(/https?:\/\/[^/]+\.(?:r2\.dev|r2\.cloudflarestorage\.com)\/(.+)/i);
  if (r2DomainMatch?.[1]) {
    return r2DomainMatch[1].replace(/^\/+/, '');
  }

  const uploadsMatch = raw.match(/\/(?:api\/)?uploads\/(.+)/i);
  if (uploadsMatch?.[1]) {
    return uploadsMatch[1].replace(/^\/+/, '');
  }

  return null;
}

export async function uploadBufferToR2IfConfigured(
  buffer: Buffer,
  objectKey: string,
  contentType: string,
): Promise<string | null> {
  const client = getR2Client();
  if (!client || !env.R2_BUCKET_NAME) return null;

  const cleanKey = objectKey.replace(/^\/+/, '');
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: cleanKey,
        Body: buffer,
        ContentType: contentType || 'application/octet-stream',
      }),
    );
    return getR2PublicUrl(cleanKey);
  } catch (err: any) {
    console.warn('[r2Storage] Upload failed:', err?.message);
    return null;
  }
}

/**
 * Uploads a local file to Cloudflare R2 if configured.
 * Returns the public CDN URL on success, or null when R2 is not configured.
 */
export async function uploadFileToR2IfConfigured(
  localFilePath: string,
  objectKey: string,
  contentType: string,
): Promise<string | null> {
  if (!isR2Configured()) return null;
  try {
    const body = fs.readFileSync(localFilePath);
    return await uploadBufferToR2IfConfigured(body, objectKey, contentType);
  } catch (err: any) {
    console.warn('[r2Storage] Local read/upload failed, keeping local disk copy:', err?.message);
    return null;
  }
}

/**
 * Uploads a local file to Cloudflare R2 and removes the local temp file once uploaded.
 * Keeps local disk file if R2 is not configured or upload fails.
 */
export async function uploadAndRemoveLocalIfR2(
  localFilePath: string,
  objectKey: string,
  contentType: string,
): Promise<string | null> {
  const uploadedUrl = await uploadFileToR2IfConfigured(localFilePath, objectKey, contentType);
  if (uploadedUrl) {
    try {
      if (fs.existsSync(localFilePath)) {
        fs.unlinkSync(localFilePath);
      }
    } catch (unlinkErr: any) {
      console.warn('[r2Storage] Failed to remove local temp file:', unlinkErr?.message);
    }
  }
  return uploadedUrl;
}

export async function deleteFileFromR2IfConfigured(objectKey: string): Promise<boolean> {
  const client = getR2Client();
  if (!client || !env.R2_BUCKET_NAME || !objectKey) return false;

  try {
    await client.send(
      new DeleteObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: objectKey.replace(/^\/+/, ''),
      }),
    );
    return true;
  } catch (err: any) {
    console.warn('[r2Storage] Delete failed:', err?.message);
    return false;
  }
}

export async function getR2ObjectBuffer(objectKey: string): Promise<Buffer | null> {
  const client = getR2Client();
  if (!client || !env.R2_BUCKET_NAME || !objectKey) return null;

  try {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: objectKey.replace(/^\/+/, ''),
      }),
    );
    if (!response.Body) return null;
    const bytes = await response.Body.transformToByteArray();
    return Buffer.from(bytes);
  } catch {
    return null;
  }
}

export async function getSignedR2DownloadUrl(
  objectKey: string,
  expiresInSeconds = 300,
): Promise<string | null> {
  const client = getR2Client();
  if (!client || !env.R2_BUCKET_NAME) return null;

  try {
    const command = new GetObjectCommand({
      Bucket: env.R2_BUCKET_NAME,
      Key: objectKey.replace(/^\/+/, ''),
    });
    return await getSignedUrl(client, command, { expiresIn: expiresInSeconds });
  } catch (err: any) {
    console.warn('[r2Storage] Signed URL generation failed:', err?.message);
    return null;
  }
}

export async function resolveSignedR2UrlIfNeeded(
  urlOrPath?: string | null,
  expiresInSeconds = 300,
): Promise<string | null> {
  const key = extractR2KeyFromUrl(urlOrPath);
  if (!key) return null;
  return await getSignedR2DownloadUrl(key, expiresInSeconds);
}

export async function ensureR2ObjectAtKey(sourceKey: string, targetKey: string): Promise<boolean> {
  const client = getR2Client();
  if (!client || !env.R2_BUCKET_NAME) return false;
  const cleanSource = sourceKey.replace(/^\/+/, '');
  const cleanTarget = targetKey.replace(/^\/+/, '');
  if (!cleanSource || !cleanTarget || cleanSource === cleanTarget) return true;

  try {
    await client.send(new HeadObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: cleanTarget }));
    return true;
  } catch {
    // Target does not exist yet; try copying from sourceKey
  }

  try {
    await client.send(
      new CopyObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        CopySource: `${env.R2_BUCKET_NAME}/${encodeURIComponent(cleanSource).replace(/%2F/g, '/')}`,
        Key: cleanTarget,
      }),
    );
    return true;
  } catch (err: any) {
    console.warn('[r2Storage] CopyObject failed:', err?.message);
    return false;
  }
}
