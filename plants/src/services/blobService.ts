/**
 * S3-backed blob storage for synced photos.
 *
 * Blobs are immutable and live outside the version scheme: changing a photo
 * means uploading a new blob and pointing the entity at it, so the version on
 * the referencing entity is the only thing that has to move. That keeps binary
 * data out of DynamoDB items (400 KB each) and out of check-in payloads.
 *
 * Clients never hold AWS credentials — the API hands out presigned URLs scoped
 * to one key under the caller's own prefix.
 */
import { randomUUID } from 'crypto';
import { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { loadSyncConfig } from '../config/sync';

export class BlobStorageDisabledError extends Error {
  constructor() {
    super('Blob storage is not configured');
    this.name = 'BlobStorageDisabledError';
  }
}

export class BlobNotFoundError extends Error {
  constructor() {
    super('Blob not found');
    this.name = 'BlobNotFoundError';
  }
}

export const ALLOWED_BLOB_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];

/** Server-generated, so two offline devices can never mint the same blob id. */
const BLOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let client: S3Client | null = null;

function s3(): S3Client {
  if (!client) {
    client = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
  }
  return client;
}

/** Test seam — the SDK client is cached across calls. */
export function resetBlobClient(): void {
  client = null;
}

/**
 * Keys are derived from the authenticated user id, never from client input, so
 * one user's presigned URL cannot address another user's prefix.
 */
function blobKey(userId: string, blobId: string): string {
  return `users/${userId}/blobs/${blobId}`;
}

export function isValidBlobId(blobId: string): boolean {
  return BLOB_ID_PATTERN.test(blobId);
}

export interface UploadSlot {
  blobId: string;
  url: string;
  /** Headers the client must send on the PUT for the signature to match. */
  requiredHeaders: Record<string, string>;
  expiresAt: string;
  maxBytes: number;
}

/**
 * `contentLength` is signed into the URL: the upload is rejected by S3 if the
 * client sends a different size, which is what keeps the declared cap real.
 */
export async function createUploadSlot(
  userId: string,
  contentType: string,
  contentLength: number,
): Promise<UploadSlot> {
  const config = loadSyncConfig();
  if (!config.blobBucket) throw new BlobStorageDisabledError();

  const blobId = randomUUID();
  const command = new PutObjectCommand({
    Bucket: config.blobBucket,
    Key: blobKey(userId, blobId),
    ContentType: contentType,
    ContentLength: contentLength,
    Metadata: { userid: userId },
  });

  const url = await getSignedUrl(s3(), command, { expiresIn: config.blobUrlTtlSeconds });

  return {
    blobId,
    url,
    requiredHeaders: {
      'Content-Type': contentType,
      'Content-Length': String(contentLength),
    },
    expiresAt: new Date(Date.now() + config.blobUrlTtlSeconds * 1000).toISOString(),
    maxBytes: config.maxBlobBytes,
  };
}

export interface DownloadUrl {
  blobId: string;
  url: string;
  expiresAt: string;
  contentType?: string;
  contentLength?: number;
}

export async function createDownloadUrl(userId: string, blobId: string): Promise<DownloadUrl> {
  const config = loadSyncConfig();
  if (!config.blobBucket) throw new BlobStorageDisabledError();

  const key = blobKey(userId, blobId);

  let head;
  try {
    head = await s3().send(new HeadObjectCommand({ Bucket: config.blobBucket, Key: key }));
  } catch (err) {
    const name = (err as { name?: string; $metadata?: { httpStatusCode?: number } }).name;
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (name === 'NotFound' || name === 'NoSuchKey' || status === 404) {
      throw new BlobNotFoundError();
    }
    throw err;
  }

  const url = await getSignedUrl(
    s3(),
    new GetObjectCommand({ Bucket: config.blobBucket, Key: key }),
    { expiresIn: config.blobUrlTtlSeconds },
  );

  return {
    blobId,
    url,
    expiresAt: new Date(Date.now() + config.blobUrlTtlSeconds * 1000).toISOString(),
    contentType: head.ContentType,
    contentLength: head.ContentLength,
  };
}
