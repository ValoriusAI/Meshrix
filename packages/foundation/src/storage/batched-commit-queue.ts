/**
 * Bounded async batching queue for transactional ledger and storage commits.
 *
 * Coalesces concurrent writes arriving within a microtask / bounded flush window
 * into a single atomic `commitBatch(items)` call (SQLite `BEGIN IMMEDIATE`,
 * Cloudflare D1 `batch()`, or Durable Object `transactionSync()`), preventing
 * per-write commit stalls while preserving per-item receipts and backpressure.
 */

export interface BatchedCommitQueueOptions<TItem, TResult> {
  readonly commitBatch: (items: readonly TItem[]) => Promise<readonly TResult[]> | readonly TResult[];
  readonly maxBatchSize?: number;
  readonly maxPendingItems?: number;
  readonly flushDelayMs?: number;
}

export interface BatchedCommitQueueStats {
  readonly pending: number;
  readonly inFlightBatches: number;
  readonly batchesCommitted: number;
  readonly itemsCommitted: number;
  readonly maxObservedBatchSize: number;
  readonly rejectedBackpressure: number;
  readonly closed: boolean;
}

export interface BatchedCommitQueue<TItem, TResult> {
  enqueue(item: TItem, options?: { readonly signal?: AbortSignal }): Promise<TResult>;
  batch(items: readonly TItem[], options?: { readonly signal?: AbortSignal }): Promise<readonly TResult[]>;
  flush(): Promise<void>;
  close(): Promise<void>;
  stats(): BatchedCommitQueueStats;
}

interface PendingEntry<TItem, TResult> {
  readonly item: TItem;
  readonly resolve: (value: TResult) => void;
  readonly reject: (reason?: unknown) => void;
  readonly signal?: AbortSignal;
  abortListener?: () => void;
  settled: boolean;
}

function queueError(code: string, message: string, status: number): Error & { code: string; status: number } {
  return Object.assign(new Error(message), { code, status });
}

function positiveInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`Expected a safe integer between 1 and ${max}.`);
  }
  return value;
}

function nonNegativeInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new RangeError(`Expected a safe integer between 0 and ${max}.`);
  }
  return value;
}

export function createBatchedCommitQueue<TItem, TResult>(
  options: BatchedCommitQueueOptions<TItem, TResult>
): BatchedCommitQueue<TItem, TResult> {
  if (typeof options?.commitBatch !== "function") {
    throw new TypeError("createBatchedCommitQueue requires a commitBatch function.");
  }
  const maxBatchSize = positiveInt(options.maxBatchSize, 64, 16_384);
  const maxPendingItems = positiveInt(options.maxPendingItems, Math.max(maxBatchSize * 8, 512), 262_144);
  const flushDelayMs = nonNegativeInt(options.flushDelayMs, 0, 5_000);

  const pending: PendingEntry<TItem, TResult>[] = [];
  let flushScheduled = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let drainPromise: Promise<void> | null = null;
  let inFlightBatches = 0;
  let batchesCommitted = 0;
  let itemsCommitted = 0;
  let maxObservedBatchSize = 0;
  let rejectedBackpressure = 0;
  let closed = false;

  function detachAbort(entry: PendingEntry<TItem, TResult>): void {
    if (entry.abortListener) {
      entry.signal?.removeEventListener("abort", entry.abortListener);
      entry.abortListener = undefined;
    }
  }

  function clearScheduledTimer(): void {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function scheduleFlush(): void {
    if (flushScheduled) return;
    flushScheduled = true;
    if (flushDelayMs === 0 || pending.length >= maxBatchSize) {
      queueMicrotask(() => {
        flushScheduled = false;
        clearScheduledTimer();
        void triggerDrain();
      });
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushScheduled = false;
      void triggerDrain();
    }, flushDelayMs);
    flushTimer.unref?.();
  }

  async function runDrainLoop(): Promise<void> {
    while (pending.length > 0) {
      const batchEntries: PendingEntry<TItem, TResult>[] = [];
      while (pending.length > 0 && batchEntries.length < maxBatchSize) {
        const next = pending.shift()!;
        detachAbort(next);
        if (next.settled) continue;
        if (next.signal?.aborted) {
          next.settled = true;
          next.reject(
            next.signal.reason instanceof Error
              ? next.signal.reason
              : queueError("operation_cancelled", "Batched commit was aborted before flush.", 499)
          );
          continue;
        }
        batchEntries.push(next);
      }
      if (batchEntries.length === 0) continue;

      inFlightBatches += 1;
      try {
        const results = await options.commitBatch(batchEntries.map((entry) => entry.item));
        if (!Array.isArray(results) || results.length !== batchEntries.length) {
          throw queueError(
            "batched_commit_length_mismatch",
            "commitBatch must return one result per committed item.",
            500
          );
        }
        batchesCommitted += 1;
        itemsCommitted += batchEntries.length;
        if (batchEntries.length > maxObservedBatchSize) {
          maxObservedBatchSize = batchEntries.length;
        }
        for (let index = 0; index < batchEntries.length; index += 1) {
          const entry = batchEntries[index]!;
          if (!entry.settled) {
            entry.settled = true;
            entry.resolve(results[index]!);
          }
        }
      } catch (error) {
        for (const entry of batchEntries) {
          if (!entry.settled) {
            entry.settled = true;
            entry.reject(error);
          }
        }
      } finally {
        inFlightBatches -= 1;
      }
    }
  }

  function triggerDrain(): Promise<void> {
    if (!drainPromise) {
      drainPromise = runDrainLoop().finally(() => {
        drainPromise = null;
        if (pending.length > 0 && !flushScheduled) {
          scheduleFlush();
        }
      });
    }
    return drainPromise;
  }

  function enqueue(item: TItem, enqueueOptions: { readonly signal?: AbortSignal } = {}): Promise<TResult> {
    if (closed) {
      return Promise.reject(queueError("batched_commit_queue_closed", "Batched commit queue is closed.", 503));
    }
    if (enqueueOptions.signal?.aborted) {
      return Promise.reject(
        enqueueOptions.signal.reason instanceof Error
          ? enqueueOptions.signal.reason
          : queueError("operation_cancelled", "Batched commit was aborted.", 499)
      );
    }
    if (pending.length >= maxPendingItems) {
      rejectedBackpressure += 1;
      return Promise.reject(
        queueError("batched_commit_backpressure", "Batched commit queue backpressure limit exceeded.", 429)
      );
    }
    return new Promise<TResult>((resolve, reject) => {
      const entry: PendingEntry<TItem, TResult> = {
        item,
        resolve,
        reject,
        signal: enqueueOptions.signal,
        settled: false
      };
      if (enqueueOptions.signal) {
        const onAbort = (): void => {
          if (entry.settled) return;
          entry.settled = true;
          detachAbort(entry);
          const idx = pending.indexOf(entry);
          if (idx >= 0) pending.splice(idx, 1);
          reject(
            enqueueOptions.signal?.reason instanceof Error
              ? enqueueOptions.signal.reason
              : queueError("operation_cancelled", "Batched commit was aborted.", 499)
          );
        };
        entry.abortListener = onAbort;
        enqueueOptions.signal.addEventListener("abort", onAbort, { once: true });
      }
      pending.push(entry);
      if (pending.length >= maxBatchSize) {
        clearScheduledTimer();
        flushScheduled = false;
        void triggerDrain();
      } else {
        scheduleFlush();
      }
    });
  }

  async function batch(items: readonly TItem[], batchOptions: { readonly signal?: AbortSignal } = {}): Promise<readonly TResult[]> {
    if (items.length === 0) return Object.freeze([]);
    if (closed) {
      throw queueError("batched_commit_queue_closed", "Batched commit queue is closed.", 503);
    }
    if (pending.length + items.length > maxPendingItems) {
      rejectedBackpressure += items.length;
      throw queueError("batched_commit_backpressure", "Batched commit queue backpressure limit exceeded.", 429);
    }
    return Promise.all(items.map((item) => enqueue(item, batchOptions)));
  }

  async function flush(): Promise<void> {
    clearScheduledTimer();
    flushScheduled = false;
    while (pending.length > 0 || drainPromise !== null) {
      await triggerDrain();
    }
  }

  async function close(): Promise<void> {
    closed = true;
    await flush();
  }

  function stats(): BatchedCommitQueueStats {
    return Object.freeze({
      pending: pending.length,
      inFlightBatches,
      batchesCommitted,
      itemsCommitted,
      maxObservedBatchSize,
      rejectedBackpressure,
      closed
    });
  }

  return Object.freeze({
    enqueue,
    batch,
    flush,
    close,
    stats
  });
}
