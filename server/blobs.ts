import { S3Client } from "bun";
import { createHash } from "node:crypto";
import { fail, ok, type Result } from "../src/config/result";

export type Refusal = { status: number; error: string };
export type Uploaded = { object: string; size: number };

export type BlobStore = {
  put: (sha256: string, body: ReadableStream<Uint8Array>, max: number) => Promise<Result<Uploaded, Refusal>>;
  stream: (object: string) => ReadableStream<Uint8Array>;
  remove: (object: string) => Promise<void>;
};

export type S3Settings = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string };

const stagingKey = (sha256: string): string => `blobs/${sha256.slice(0, 2)}/${sha256}.${crypto.randomUUID()}`;

export function s3Blobs(settings: S3Settings): BlobStore {
  const client = new S3Client({ ...settings, virtualHostedStyle: false });
  return {
    async put(sha256, body, max) {
      const object = stagingKey(sha256), file = client.file(object);
      const writer = file.writer({ partSize: 16 * 1024 * 1024, queueSize: 2, retry: 3 });
      const hash = createHash("sha256");
      let size = 0, refusal: Refusal | null = null;
      try {
        for await (const chunk of body) {
          size += chunk.byteLength;
          if (size > max) { refusal = { status: 413, error: `a file may be at most ${max} bytes (PLUGIN_MAX_BYTES)` }; break; }
          hash.update(chunk);
          await writer.write(chunk);
        }
        if (refusal === null && hash.digest("hex") !== sha256) refusal = { status: 400, error: "content does not match its sha256" };
      } catch (error) {
        refusal = { status: 500, error: String(error) };
      }
      if (refusal === null) { await writer.end(); return ok({ object, size }); }
      await Promise.resolve(writer.end(new Error(refusal.error))).catch(() => undefined);
      await file.delete().catch(() => undefined);
      return fail(refusal);
    },
    stream: object => client.file(object).stream(),
    async remove(object) { await client.file(object).delete(); },
  };
}
