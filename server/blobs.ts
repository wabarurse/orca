import { S3Client } from "bun";
import { createHash } from "node:crypto";

export type BlobStore = {
  put: (sha256: string, body: ReadableStream<Uint8Array>, max: number) => Promise<{ ok: true; size: number } | { ok: false; status: number; error: string }>;
  stream: (sha256: string) => ReadableStream<Uint8Array>;
  remove: (sha256: string) => Promise<void>;
};

export type S3Settings = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string };

const key = (sha256: string): string => `blobs/${sha256.slice(0, 2)}/${sha256}`;

export function s3Blobs(settings: S3Settings): BlobStore {
  const client = new S3Client({ ...settings, virtualHostedStyle: false });
  return {
    async put(sha256, body, max) {
      const file = client.file(key(sha256));
      const writer = file.writer({ partSize: 16 * 1024 * 1024, queueSize: 2, retry: 3 });
      const hash = createHash("sha256");
      let size = 0, problem: { status: number; error: string } | null = null;
      try {
        for await (const chunk of body) {
          size += chunk.byteLength;
          if (size > max) { problem = { status: 413, error: `a file may be at most ${max} bytes (PLUGIN_MAX_BYTES)` }; break; }
          hash.update(chunk);
          await writer.write(chunk);
        }
        if (problem === null && hash.digest("hex") !== sha256) problem = { status: 400, error: "content does not match its sha256" };
      } catch (error) {
        problem = { status: 500, error: String(error) };
      }
      if (problem === null) { await writer.end(); return { ok: true, size }; }
      await Promise.resolve(writer.end(new Error(problem.error))).catch(() => undefined);
      await file.delete().catch(() => undefined);
      return { ok: false, ...problem };
    },
    stream: sha256 => client.file(key(sha256)).stream(),
    async remove(sha256) { await client.file(key(sha256)).delete(); },
  };
}
