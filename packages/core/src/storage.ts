import { mkdir, writeFile, link, unlink, readFile, stat, rm } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config';

/**
 * Object storage behind an interface. Keys are deterministic (tenant/invoice/version),
 * and putIfAbsent never overwrites, so two workers rendering the same version cannot
 * produce two different files.
 */
export interface Storage {
  /** Returns 'created' or 'exists' (another writer got there first). */
  putIfAbsent(key: string, body: Buffer, contentType: string): Promise<'created' | 'exists'>;
  get(key: string): Promise<Buffer | null>;
  exists(key: string): Promise<boolean>;
  /** Delete every object under a prefix (tenant purge). */
  deletePrefix(prefix: string): Promise<number>;
}

export function pdfKey(businessId: string, invoiceId: string, version: number) {
  return `${businessId}/${invoiceId}/v${version}.pdf`;
}

export class LocalDiskStorage implements Storage {
  constructor(private root: string) {}
  private path(key: string) {
    if (key.includes('..')) throw new Error('invalid key');
    return resolve(this.root, key);
  }
  async putIfAbsent(key: string, body: Buffer): Promise<'created' | 'exists'> {
    const target = this.path(key);
    await mkdir(dirname(target), { recursive: true });
    const tmp = join(dirname(target), `.tmp-${randomUUID()}`);
    await writeFile(tmp, body);
    try {
      await link(tmp, target); // atomic create-if-absent: fails with EEXIST if the key is taken
      return 'created';
    } catch (e: any) {
      if (e.code === 'EEXIST') return 'exists';
      throw e;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
  async get(key: string) {
    try {
      return await readFile(this.path(key));
    } catch (e: any) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  async exists(key: string) {
    try {
      await stat(this.path(key));
      return true;
    } catch {
      return false;
    }
  }
  async deletePrefix(prefix: string) {
    if (!prefix || prefix.includes('..') || !prefix.endsWith('/')) throw new Error('invalid prefix');
    await rm(this.path(prefix), { recursive: true, force: true });
    return 1;
  }
}

/**
 * S3 / Cloudflare R2 adapter. Uses conditional writes (If-None-Match: *) for create-if-absent.
 * Loaded lazily so the AWS SDK is only required when STORAGE_DRIVER=s3.
 */
export class S3Storage implements Storage {
  private clientPromise: Promise<any>;
  constructor(private bucket: string, region: string, endpoint?: string) {
    this.clientPromise = import('@aws-sdk/client-s3').then(
      (m) => new m.S3Client({ region, ...(endpoint ? { endpoint, forcePathStyle: true } : {}) }),
    );
  }
  async putIfAbsent(key: string, body: Buffer, contentType: string): Promise<'created' | 'exists'> {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await this.clientPromise;
    try {
      await client.send(
        new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, IfNoneMatch: '*' }),
      );
      return 'created';
    } catch (e: any) {
      if (e?.$metadata?.httpStatusCode === 412 || e?.name === 'PreconditionFailed') return 'exists';
      throw e;
    }
  }
  async get(key: string) {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await this.clientPromise;
    try {
      const r = await client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return Buffer.from(await r.Body.transformToByteArray());
    } catch (e: any) {
      if (e?.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }
  async exists(key: string) {
    return (await this.get(key)) !== null;
  }
  async deletePrefix(prefix: string) {
    const { ListObjectsV2Command, DeleteObjectsCommand } = await import('@aws-sdk/client-s3');
    const client = await this.clientPromise;
    let deleted = 0;
    for (let token: string | undefined; ; ) {
      const page = await client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      const keys = (page.Contents ?? []).map((o: any) => ({ Key: o.Key }));
      if (keys.length) await client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys } }));
      deleted += keys.length;
      if (!page.IsTruncated) return deleted;
      token = page.NextContinuationToken;
    }
  }
}

let storage: Storage | null = null;
export function getStorage(): Storage {
  if (!storage) {
    storage =
      config.storageDriver === 's3'
        ? new S3Storage(config.s3Bucket, config.s3Region, config.s3Endpoint || undefined)
        : new LocalDiskStorage(resolve(config.storageDir));
  }
  return storage;
}
