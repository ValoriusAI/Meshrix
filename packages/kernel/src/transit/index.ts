import { PassThrough, Transform } from "node:stream";
import { createHash } from "node:crypto";
import { digestBytes, throwIfAborted } from "../utils.ts";

export interface StreamObservation {
  readonly bytes: number;
  readonly digest: string;
}

export interface ArtifactRecord {
  readonly id: string;
  readonly owner: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly digest: string;
}

export function createCountingTransform(maxBytes: number): Transform & { observation(): StreamObservation } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError("maxBytes must be a positive integer.");
  let bytes = 0;
  const hash = createHash("sha256");
  const transform = new Transform({
    transform(chunk: unknown, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      bytes += buffer.byteLength;
      if (bytes > maxBytes) {
        callback(Object.assign(new Error("Stream exceeds the configured byte budget."), { code: "transit_budget_exceeded", status: 413 }));
        return;
      }
      hash.update(buffer);
      callback(null, buffer);
    }
  }) as Transform & { observation(): StreamObservation };
  transform.observation = () => Object.freeze({ bytes, digest: hash.copy().digest("hex") });
  return transform;
}

export async function collectOpaqueStream(source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>, options: { readonly maxBytes: number; readonly signal?: AbortSignal } ): Promise<{ readonly bytes: Uint8Array; readonly observation: StreamObservation }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const hash = createHash("sha256");
  const iterable: AsyncIterable<Uint8Array> = Symbol.asyncIterator in Object(source)
    ? source as AsyncIterable<Uint8Array>
    : (async function* streamIterator() {
        const reader = (source as ReadableStream<Uint8Array>).getReader();
        try {
          while (true) {
            const item = await reader.read();
            if (item.done) return;
            yield item.value;
          }
        } finally {
          reader.releaseLock();
        }
      })();
  for await (const chunk of iterable) {
    throwIfAborted(options.signal);
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    size += bytes.byteLength;
    if (size > options.maxBytes) throw Object.assign(new Error("Stream exceeds the configured byte budget."), { code: "transit_budget_exceeded", status: 413 });
    chunks.push(bytes.slice());
    hash.update(bytes);
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return Object.freeze({ bytes: output, observation: Object.freeze({ bytes: size, digest: hash.digest("hex") }) });
}

export class MemoryArtifactStore {
  readonly #records = new Map<string, ArtifactRecord>();
  readonly #nextId = { value: 0 };

  put(input: { readonly owner: string; readonly bytes: Uint8Array; readonly contentType?: string }): ArtifactRecord {
    const id = `artifact_${++this.#nextId.value}`;
    const bytes = input.bytes.slice();
    const record = Object.freeze({ id, owner: input.owner, bytes, contentType: input.contentType ?? "application/octet-stream", digest: digestBytes(bytes) });
    this.#records.set(id, record);
    return record;
  }

  head(id: string, subject: string): Pick<ArtifactRecord, "id" | "owner" | "contentType" | "digest"> & { readonly length: number } {
    const record = this.#authorize(id, subject);
    return Object.freeze({ id: record.id, owner: record.owner, contentType: record.contentType, digest: record.digest, length: record.bytes.byteLength });
  }

  read(id: string, subject: string, range?: { readonly start?: number; readonly end?: number }): Uint8Array {
    const record = this.#authorize(id, subject);
    const start = Math.max(0, Math.floor(range?.start ?? 0));
    const end = Math.min(record.bytes.byteLength, Math.floor(range?.end ?? record.bytes.byteLength));
    if (start > end || start > record.bytes.byteLength) throw Object.assign(new Error("Artifact range is invalid."), { code: "artifact_range_invalid", status: 416 });
    return record.bytes.slice(start, end);
  }

  #authorize(id: string, subject: string): ArtifactRecord {
    const record = this.#records.get(id);
    if (!record) throw Object.assign(new Error("Artifact was not found."), { code: "artifact_not_found", status: 404 });
    if (record.owner !== subject) throw Object.assign(new Error("Artifact access is not authorized."), { code: "artifact_forbidden", status: 403 });
    return record;
  }
}

export function createOpaquePassThrough(): PassThrough {
  return new PassThrough({ objectMode: false });
}

export interface BoundedBytePassThroughOptions {
  readonly maxBytes: number;
  readonly highWaterMarkBytes?: number;
  readonly signal?: AbortSignal;
  readonly computeDigest?: boolean;
}

export interface BoundedBytePassThrough {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  observation(): StreamObservation;
}

/**
 * Web-standard zero-parse streaming pass-through with pull-driven byte backpressure.
 * Forwards raw `Uint8Array` chunks without buffering the whole payload or parsing JSON,
 * enforcing `maxBytes` and `AbortSignal` incrementally on every chunk.
 */
export function createBoundedBytePassThrough(
  options: BoundedBytePassThroughOptions
): BoundedBytePassThrough {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1) {
    throw new TypeError("maxBytes must be a positive integer.");
  }
  const highWaterMark =
    options.highWaterMarkBytes === undefined
      ? Math.min(64 * 1024, options.maxBytes)
      : options.highWaterMarkBytes;
  if (!Number.isSafeInteger(highWaterMark) || highWaterMark < 1) {
    throw new TypeError("highWaterMarkBytes must be a positive integer.");
  }
  const computeDigest = options.computeDigest !== false;
  let bytes = 0;
  const hash = computeDigest ? createHash("sha256") : null;

  const transform = new TransformStream<Uint8Array, Uint8Array>(
    {
      transform(chunk, controller) {
        if (options.signal?.aborted) {
          controller.error(
            options.signal.reason instanceof Error
              ? options.signal.reason
              : Object.assign(new Error("Stream pass-through was aborted."), {
                  name: "AbortError",
                  code: "operation_cancelled"
                })
          );
          return;
        }
        const view =
          chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(chunk as ArrayBufferLike);
        bytes += view.byteLength;
        if (bytes > options.maxBytes) {
          controller.error(
            Object.assign(new Error("Stream exceeds the configured byte budget."), {
              code: "transit_budget_exceeded",
              status: 413
            })
          );
          return;
        }
        if (hash) hash.update(view);
        controller.enqueue(view);
      }
    },
    new ByteLengthQueuingStrategy({ highWaterMark }),
    new ByteLengthQueuingStrategy({ highWaterMark })
  );

  return Object.freeze({
    readable: transform.readable,
    writable: transform.writable,
    observation(): StreamObservation {
      return Object.freeze({
        bytes,
        digest: hash ? hash.copy().digest("hex") : ""
      });
    }
  });
}

export interface ForwardRawPayloadInput {
  readonly payload: Uint8Array | ReadableStream<Uint8Array>;
  readonly maxBytes: number;
  readonly highWaterMarkBytes?: number;
  readonly signal?: AbortSignal;
  readonly computeDigest?: boolean;
}

export interface ForwardRawPayloadResult {
  readonly stream: ReadableStream<Uint8Array>;
  readonly completion: Promise<StreamObservation>;
  readonly observation: () => StreamObservation;
}

/**
 * Wraps a raw `Uint8Array` buffer or `ReadableStream<Uint8Array>` in a bounded,
 * backpressure-aware pass-through stream without JSON parsing or re-serialization.
 */
export function forwardRawPayloadStream(
  input: ForwardRawPayloadInput
): ForwardRawPayloadResult {
  const passThrough = createBoundedBytePassThrough({
    maxBytes: input.maxBytes,
    highWaterMarkBytes: input.highWaterMarkBytes,
    signal: input.signal,
    computeDigest: input.computeDigest
  });

  if (input.payload instanceof Uint8Array) {
    const buffer = input.payload;
    if (buffer.byteLength > input.maxBytes) {
      const error = Object.assign(new Error("Stream exceeds the configured byte budget."), {
        code: "transit_budget_exceeded",
        status: 413
      });
      void passThrough.writable.abort(error).catch(() => undefined);
      return Object.freeze({
        stream: passThrough.readable,
        completion: Promise.reject(error),
        observation: passThrough.observation
      });
    }
    const writer = passThrough.writable.getWriter();
    const completion = (async (): Promise<StreamObservation> => {
      try {
        throwIfAborted(input.signal);
        if (buffer.byteLength > 0) {
          await writer.write(buffer);
        }
        await writer.close();
        return passThrough.observation();
      } catch (error) {
        await writer.abort(error).catch(() => undefined);
        throw error;
      } finally {
        writer.releaseLock();
      }
    })();
    return Object.freeze({
      stream: passThrough.readable,
      completion,
      observation: passThrough.observation
    });
  }

  const completion = input.payload
    .pipeTo(passThrough.writable, input.signal ? { signal: input.signal } : undefined)
    .then(() => passThrough.observation());

  return Object.freeze({
    stream: passThrough.readable,
    completion,
    observation: passThrough.observation
  });
}
