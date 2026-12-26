import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  UpstreamAdmissionController,
  createBoundedBytePassThrough,
  forwardRawPayloadStream
} from "@meshrix/kernel";
import { createModernUpstreamAdapter } from "../../../packages/protocols/mcp/modern-upstream/index.ts";
import { createUpstreamMcpSessionManager } from "../../../packages/protocols/mcp/upstream-mcp-session-manager.ts";
import { createBatchedCommitQueue } from "@meshrix/foundation/storage/batched-commit-queue";
import { createAsyncEventWakeupHub } from "@meshrix/server-runtime/state/event-wakeup-hub";

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

describe("high-performance async gateway forwarding", () => {
  it("streams raw MCP/HTTP payloads pass-through with zero JSON parse/stringify and enforces byte budget + backpressure", async () => {
      const chunkCount = 16;
      const chunkSize = 4096;
      const rawChunks = Array.from({ length: chunkCount }, (_, index) => {
        const buf = new Uint8Array(chunkSize);
        buf.fill((index + 1) & 0xff);
        return buf;
      });
      const expected = new Uint8Array(chunkCount * chunkSize);
      rawChunks.forEach((chunk, index) => expected.set(chunk, index * chunkSize));

      let producedChunks = 0;
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (producedChunks >= rawChunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(rawChunks[producedChunks]!);
          producedChunks += 1;
        }
      });

      const parseSpy = vi.spyOn(JSON, "parse");
      const stringifySpy = vi.spyOn(JSON, "stringify");
      try {
        const forwarded = forwardRawPayloadStream({
          payload: source,
          maxBytes: chunkCount * chunkSize,
          highWaterMarkBytes: chunkSize * 2
        });

        const reader = forwarded.stream.getReader();
        const firstChunk = await reader.read();
        const producedAfterFirstRead = producedChunks;

        const receivedChunks: Uint8Array[] = firstChunk.value ? [firstChunk.value] : [];
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          receivedChunks.push(next.value);
        }
        reader.releaseLock();

        const observation = await forwarded.completion;

        expect(firstChunk.done).toBe(false);
        // Backpressure ensures a slow consumer does not eagerly pull all 16 chunks into RAM.
        expect(producedAfterFirstRead).toBeLessThan(chunkCount);
        expect(observation.bytes).toBe(expected.byteLength);
        expect(observation.digest).toBe(sha256Hex(expected));

        const reassembled = new Uint8Array(expected.byteLength);
        let offset = 0;
        for (const chunk of receivedChunks) {
          reassembled.set(chunk, offset);
          offset += chunk.byteLength;
        }
        expect(reassembled).toEqual(expected);

        // ModernUpstreamAdapter.forwardRawPassThrough streams raw Uint8Array/ReadableStream directly.
        let receivedRawBody: Uint8Array | ReadableStream<Uint8Array> | null = null;
        const adapter = createModernUpstreamAdapter({
          transport: {
            async send() {
              throw new Error("send() must not be called on raw pass-through");
            },
            async sendRaw(input) {
              receivedRawBody = input.body;
              const forwardedBody =
                input.body instanceof Uint8Array
                  ? input.body
                  : await readAllBytes(input.body);
              return {
                status: 200,
                headers: { "content-type": "application/json" },
                body: forwardedBody
              };
            }
          }
        });

        // Sentinel payload (even non-canonical whitespace / opaque bytes) must pass through untouched
        // without JSON.parse or JSON.stringify touching it.
        const rawJsonText = '{  "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "echo", "sentinel": "raw-passthrough-0x99" }  }';
        const rawJsonPayload = new TextEncoder().encode(rawJsonText);
        const passthrough = createBoundedBytePassThrough({ maxBytes: 1024 });
        const writer = passthrough.writable.getWriter();
        void writer.write(rawJsonPayload).then(() => writer.close());

        parseSpy.mockClear();
        stringifySpy.mockClear();
        const rawResponse = await adapter.forwardRawPassThrough({
          body: passthrough.readable,
          method: "tools/call",
          protocolVersion: "2026-07-28",
          name: "echo"
        });
        const payloadParseCalls = parseSpy.mock.calls.filter(([arg]) =>
          typeof arg === "string" && arg.includes("raw-passthrough-0x99")
        );
        const payloadStringifyCalls = stringifySpy.mock.calls.filter(([arg]) =>
          typeof arg === "object" && arg !== null && JSON.stringify(arg)?.includes?.("raw-passthrough-0x99")
        );

        expect(rawResponse.status).toBe(200);
        expect(receivedRawBody).toBe(passthrough.readable);
        expect(rawResponse.body).toEqual(rawJsonPayload);
        expect(payloadParseCalls).toHaveLength(0);
        expect(payloadStringifyCalls).toHaveLength(0);

        // Oversized payload fails closed with 413 transit_budget_exceeded.
        const oversized = forwardRawPayloadStream({
          payload: new Uint8Array(512),
          maxBytes: 128
        });
        await expect(oversized.completion).rejects.toMatchObject({
          code: "transit_budget_exceeded",
          status: 413
        });
      } finally {
        parseSpy.mockRestore();
        stringifySpy.mockRestore();
      }
  });

  it("prevents head-of-line blocking and bounds global concurrency/memory under burst multi-agent traffic", async () => {
    const admission = new UpstreamAdmissionController({
      maxInFlight: 2,
      queueSize: 8,
      maxTotalInFlight: 4,
      maxTotalQueued: 10
    });

    const releaseSlow: Array<() => void> = [];
    const slowTasks = Array.from({ length: 4 }, (_, index) =>
      admission.run("upstream-slow", () => new Promise<string>((resolve) => {
        releaseSlow.push(() => resolve(`slow-${index}`));
      }))
    );

    // Wait one tick so 2 slow tasks are active and 2 are queued in "upstream-slow".
    await new Promise((resolve) => setTimeout(resolve, 5));

    // A burst of 20 fast tasks on healthy upstreams (in bounded waves of 4) completes immediately without waiting on upstream-slow!
    const fastStartedAt = Date.now();
    const fastResults: string[] = [];
    for (let wave = 0; wave < 5; wave += 1) {
      const waveOut = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          admission.run(index % 2 === 0 ? "upstream-fast-a" : "upstream-fast-b", async () => `fast-${wave}-${index}`)
        )
      );
      fastResults.push(...waveOut);
    }
    expect(fastResults).toHaveLength(20);
    expect(Date.now() - fastStartedAt).toBeLessThan(200);

    // Saturating global queue (maxTotalInFlight=4, maxTotalQueued=10: 2 active + 2 queued on upstream-slow)
    // Adding 2 active + 8 queued on upstream-slow-b fills totalActive=4, totalQueued=10; the next rejects immediately with 429.
    const extraSlow = Array.from({ length: 10 }, () =>
      admission.run("upstream-slow-b", () => new Promise<string>((resolve) => {
        releaseSlow.push(() => resolve("slow-b"));
      }))
    );
    await expect(
      admission.run("upstream-slow-c", async () => "should-reject")
    ).rejects.toMatchObject({ code: "admission_queue_full", status: 429 });

    // Drain all blocked slow tasks cleanly.
    while (releaseSlow.length > 0) {
      releaseSlow.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await Promise.all(slowTasks);
    await Promise.all(extraSlow);

    const stats = admission.stats();
    expect(stats.totalActive).toBe(0);
    expect(stats.totalQueued).toBe(0);
    admission.close();
  });

  it("does not head-of-line block healthy MCP upstreams when another session is slow to close", async () => {
    let releaseSlowClose: (() => void) | null = null;
    const manager = createUpstreamMcpSessionManager({
      maxSessions: 2,
      reservedEphemeralSessions: 1,
      fetchTransport: async (url: string, init: { method?: string; body?: string; signal?: AbortSignal }) => {
        if (init.method === "DELETE" && url.includes("slow-close")) {
          await new Promise<void>((resolve) => {
            releaseSlowClose = resolve;
            init.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { response: new Response(null, { status: 200 }) };
        }
        const parsed = init.body ? (JSON.parse(init.body) as { id?: number; method?: string; params?: { protocolVersion?: string } }) : {};
        if (parsed.method === "notifications/initialized") {
          return { response: new Response(null, { status: 202, headers: { "mcp-session-id": `sid-${new URL(url).hostname}` } }) };
        }
        if (parsed.method === "initialize") {
          return {
            response: new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                result: {
                  protocolVersion: parsed.params?.protocolVersion || "2025-11-25",
                  capabilities: { tools: {} },
                  serverInfo: { name: "test-upstream", version: "1.0.0" }
                }
              }),
              { status: 200, headers: { "content-type": "application/json", "mcp-session-id": `sid-${new URL(url).hostname}` } }
            )
          };
        }
        return {
          response: new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { content: [{ type: "text", text: `ok:${url}` }] }
            }),
            { status: 200, headers: { "content-type": "application/json", "mcp-session-id": `sid-${new URL(url).hostname}` } }
          )
        };
      }
    });

    try {
      const slowCfg = { transport: "http", url: "https://slow-close.example.test/mcp", scope: "svc:slow" };
      const fastCfg = { transport: "http", url: "https://fast.example.test/mcp", scope: "svc:fast" };
      const thirdCfg = { transport: "http", url: "https://third.example.test/mcp", scope: "svc:third" };

      await manager.callTool(slowCfg, { name: "ping", arguments: {} });
      await manager.callTool(fastCfg, { name: "ping", arguments: {} });

      // Retire slow session; DELETE stays pending until releaseSlowClose fires.
      void manager.retireScope("svc:slow");
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Fast upstream remains immediately responsive while slow-close DELETE is still pending.
      const fastCall = await manager.callTool(fastCfg, { name: "ping", arguments: {} });
      expect(fastCall.result.content[0].text).toBe("ok:https://fast.example.test/mcp");

      // And a third upstream waiting for capacity does not block fastCfg concurrently!
      const thirdPromise = manager.callTool(thirdCfg, { name: "ping", arguments: {} });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const secondFastCall = await manager.callTool(fastCfg, { name: "ping", arguments: {} });
      expect(secondFastCall.result.content[0].text).toBe("ok:https://fast.example.test/mcp");

      releaseSlowClose?.();
      const thirdCall = await thirdPromise;
      expect(thirdCall.result.content[0].text).toBe("ok:https://third.example.test/mcp");
    } finally {
      releaseSlowClose?.();
      await manager.close();
    }
  });

  it("coalesces concurrent async ledger writes into atomic batches with backpressure", async () => {
    const batchSizes: number[] = [];
    const queue = createBatchedCommitQueue<string, string>({
      maxBatchSize: 16,
      maxPendingItems: 64,
      flushDelayMs: 0,
      async commitBatch(items) {
        batchSizes.push(items.length);
        await new Promise((resolve) => setTimeout(resolve, 2));
        return items.map((item, index) => `committed:${item}:${index}`);
      }
    });

    const burst = Array.from({ length: 48 }, (_, index) => queue.enqueue(`event-${index}`));
    const results = await Promise.all(burst);
    expect(results).toHaveLength(48);
    expect(results[0]).toBe("committed:event-0:0");
    expect(batchSizes.every((size) => size <= 16)).toBe(true);
    // 48 concurrent writes coalesced into <= 4 atomic transactions instead of 48 individual commits.
    expect(batchSizes.length).toBeLessThanOrEqual(4);

    // Also test explicit batch() helper and backpressure rejection.
    const batchResults = await queue.batch(["a", "b", "c"]);
    expect(batchResults).toEqual(["committed:a:0", "committed:b:1", "committed:c:2"]);

    const tightQueue = createBatchedCommitQueue<number, number>({
      maxBatchSize: 2,
      maxPendingItems: 2,
      flushDelayMs: 50,
      async commitBatch(items) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return items;
      }
    });
    const p1 = tightQueue.enqueue(1);
    const p2 = tightQueue.enqueue(2);
    // Next enqueue while in-flight fills pending to 2, then 5th exceeds maxPendingItems.
    const p3 = tightQueue.enqueue(3);
    const p4 = tightQueue.enqueue(4);
    await expect(tightQueue.enqueue(5)).rejects.toMatchObject({
      code: "batched_commit_backpressure",
      status: 429
    });
    await Promise.all([p1, p2, p3, p4]);
    await tightQueue.close();
    await queue.close();
  });

  it("delivers zero-polling hibernatable WebSocket and async subscriber wakeups with slow-socket eviction", async () => {
    const hibernatedSockets = new Map<string, Set<{ send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; bufferedAmount: number }>>();
    const backend = {
      acceptWebSocket(socket: any, tags: readonly string[] = []) {
        for (const tag of tags) {
          let set = hibernatedSockets.get(tag);
          if (!set) {
            set = new Set();
            hibernatedSockets.set(tag, set);
          }
          set.add(socket);
        }
      },
      getWebSockets(tag?: string) {
        if (!tag) {
          const all = new Set<any>();
          for (const set of hibernatedSockets.values()) {
            for (const ws of set) all.add(ws);
          }
          return [...all];
        }
        return [...(hibernatedSockets.get(tag) ?? [])];
      }
    };

    const hub = createAsyncEventWakeupHub({ backend, maxBufferedBytes: 1024 });
    const healthySocket = { send: vi.fn(), close: vi.fn(), bufferedAmount: 0 };
    const congestedSocket = { send: vi.fn(), close: vi.fn(), bufferedAmount: 65_536 };

    hub.registerWebSocket(healthySocket, ["plan:alpha"]);
    hub.registerWebSocket(congestedSocket, ["plan:alpha"]);

    const asyncSub = hub.subscribe(["plan:alpha"]);
    const iterator = asyncSub.events[Symbol.asyncIterator]();
    const nextEventPromise = iterator.next();

    const pub = hub.publish("plan:alpha", "plan.checkpoint.verified", { epoch: 3 });
    expect(pub.deliveredAsync).toBe(1);
    expect(pub.deliveredSockets).toBe(1);
    expect(healthySocket.send).toHaveBeenCalledTimes(1);
    expect(congestedSocket.send).not.toHaveBeenCalled();
    expect(congestedSocket.close).toHaveBeenCalledWith(1008, "backpressure_exceeded");

    const received = await nextEventPromise;
    expect(received.done).toBe(false);
    expect(received.value).toMatchObject({
      type: "plan.checkpoint.verified",
      topic: "plan:alpha",
      payload: { epoch: 3 }
    });
    expect(hub.stats().droppedSlowSubscribers).toBe(1);
    expect(hub.stats().hibernatableBackend).toBe(true);

    asyncSub.close();
    hub.close();
  });
});
