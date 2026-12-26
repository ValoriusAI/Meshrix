/**
 * Zero-polling async event wakeup hub with Hibernatable WebSocket support.
 *
 * Bridges event-driven notifications (plan updates, approvals, workflow steps,
 * catalog revisions) to push subscribers and hibernatable WebSockets (Cloudflare
 * Durable Objects `acceptWebSocket` / `getWebSockets` or Node sockets) with
 * zero interval polling loops and bounded per-subscriber backpressure.
 */

export interface WakeupSocketLike {
  readonly readyState?: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

export interface HibernatableWebSocketBackend {
  acceptWebSocket?(socket: WakeupSocketLike, tags?: readonly string[]): void;
  getWebSockets(tag?: string): readonly WakeupSocketLike[];
}

export interface WakeupEventEnvelope {
  readonly type: string;
  readonly topic: string;
  readonly sequence: number;
  readonly ts: number;
  readonly payload: unknown;
}

export interface AsyncEventWakeupHubOptions {
  readonly backend?: HibernatableWebSocketBackend;
  readonly maxBufferedBytes?: number;
  readonly maxSubscribersPerTopic?: number;
  readonly maxQueuedEventsPerSubscriber?: number;
  readonly now?: () => number;
}

export interface WakeupSubscriberHandle {
  readonly id: string;
  readonly topics: readonly string[];
  readonly events: AsyncIterable<WakeupEventEnvelope>;
  close(): void;
}

export interface AsyncEventWakeupHubStats {
  readonly activeAsyncSubscribers: number;
  readonly trackedTopics: number;
  readonly trackedSockets: number;
  readonly publishedEvents: number;
  readonly droppedSlowSubscribers: number;
  readonly hibernatableBackend: boolean;
}

export interface AsyncEventWakeupHub {
  registerWebSocket(socket: WakeupSocketLike, topics: readonly string[]): void;
  unregisterWebSocket(socket: WakeupSocketLike): void;
  subscribe(topics: readonly string[], options?: { readonly signal?: AbortSignal }): WakeupSubscriberHandle;
  publish(topic: string, type: string, payload?: unknown): {
    readonly sequence: number;
    readonly deliveredAsync: number;
    readonly deliveredSockets: number;
  };
  stats(): AsyncEventWakeupHubStats;
  close(): void;
}

interface AsyncSubscriber {
  readonly id: string;
  readonly topics: readonly string[];
  readonly queue: WakeupEventEnvelope[];
  readonly waiters: Array<(result: IteratorResult<WakeupEventEnvelope>) => void>;
  closed: boolean;
}

function normalizeTopics(topics: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const raw of topics) {
    const trimmed = String(raw || "").trim();
    if (trimmed) unique.add(trimmed);
  }
  return Object.freeze([...unique].sort());
}

export function createAsyncEventWakeupHub(
  options: AsyncEventWakeupHubOptions = {}
): AsyncEventWakeupHub {
  const backend = options.backend;
  const maxBufferedBytes = Math.max(1024, Math.floor(options.maxBufferedBytes ?? 64 * 1024));
  const maxSubscribersPerTopic = Math.max(1, Math.floor(options.maxSubscribersPerTopic ?? 256));
  const maxQueuedEventsPerSubscriber = Math.max(1, Math.floor(options.maxQueuedEventsPerSubscriber ?? 64));
  const now = options.now ?? Date.now;

  const asyncSubscribersByTopic = new Map<string, Set<AsyncSubscriber>>();
  const localSocketsByTopic = new Map<string, Set<WakeupSocketLike>>();
  const localSocketTopics = new Map<WakeupSocketLike, readonly string[]>();
  const allAsyncSubscribers = new Set<AsyncSubscriber>();
  let nextSubscriberId = 1;
  let sequence = 0;
  let publishedEvents = 0;
  let droppedSlowSubscribers = 0;
  let closed = false;

  function removeAsyncSubscriber(subscriber: AsyncSubscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    allAsyncSubscribers.delete(subscriber);
    for (const topic of subscriber.topics) {
      const bucket = asyncSubscribersByTopic.get(topic);
      if (!bucket) continue;
      bucket.delete(subscriber);
      if (bucket.size === 0) asyncSubscribersByTopic.delete(topic);
    }
    for (const waiter of subscriber.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
    subscriber.queue.length = 0;
  }

  function unregisterWebSocket(socket: WakeupSocketLike): void {
    const topics = localSocketTopics.get(socket);
    if (!topics) return;
    localSocketTopics.delete(socket);
    for (const topic of topics) {
      const bucket = localSocketsByTopic.get(topic);
      if (!bucket) continue;
      bucket.delete(socket);
      if (bucket.size === 0) localSocketsByTopic.delete(topic);
    }
  }

  function registerWebSocket(socket: WakeupSocketLike, rawTopics: readonly string[]): void {
    if (closed) {
      socket.close?.(1001, "hub_closed");
      return;
    }
    const topics = normalizeTopics(rawTopics);
    if (topics.length === 0) {
      throw new RangeError("registerWebSocket requires at least one non-empty topic.");
    }
    if (backend?.acceptWebSocket) {
      backend.acceptWebSocket(socket, topics);
      return;
    }
    unregisterWebSocket(socket);
    for (const topic of topics) {
      let bucket = localSocketsByTopic.get(topic);
      if (!bucket) {
        bucket = new Set<WakeupSocketLike>();
        localSocketsByTopic.set(topic, bucket);
      }
      if (bucket.size >= maxSubscribersPerTopic) {
        throw Object.assign(new Error("Topic wakeup subscriber capacity exceeded."), {
          code: "wakeup_topic_capacity_exceeded",
          status: 429
        });
      }
      bucket.add(socket);
    }
    localSocketTopics.set(socket, topics);
  }

  function subscribe(
    rawTopics: readonly string[],
    subscribeOptions: { readonly signal?: AbortSignal } = {}
  ): WakeupSubscriberHandle {
    const topics = normalizeTopics(rawTopics);
    if (topics.length === 0) {
      throw new RangeError("subscribe requires at least one non-empty topic.");
    }
    if (closed) {
      throw Object.assign(new Error("Event wakeup hub is closed."), {
        code: "wakeup_hub_closed",
        status: 503
      });
    }
    for (const topic of topics) {
      if ((asyncSubscribersByTopic.get(topic)?.size ?? 0) >= maxSubscribersPerTopic) {
        throw Object.assign(new Error("Topic wakeup subscriber capacity exceeded."), {
          code: "wakeup_topic_capacity_exceeded",
          status: 429
        });
      }
    }
    const subscriber: AsyncSubscriber = {
      id: `wsub_${nextSubscriberId++}`,
      topics,
      queue: [],
      waiters: [],
      closed: false
    };
    allAsyncSubscribers.add(subscriber);
    for (const topic of topics) {
      let bucket = asyncSubscribersByTopic.get(topic);
      if (!bucket) {
        bucket = new Set<AsyncSubscriber>();
        asyncSubscribersByTopic.set(topic, bucket);
      }
      bucket.add(subscriber);
    }

    const onAbort = (): void => removeAsyncSubscriber(subscriber);
    if (subscribeOptions.signal) {
      if (subscribeOptions.signal.aborted) {
        removeAsyncSubscriber(subscriber);
      } else {
        subscribeOptions.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const close = (): void => {
      if (subscribeOptions.signal) {
        subscribeOptions.signal.removeEventListener("abort", onAbort);
      }
      removeAsyncSubscriber(subscriber);
    };

    const events: AsyncIterable<WakeupEventEnvelope> = {
      [Symbol.asyncIterator]: (): AsyncIterator<WakeupEventEnvelope> => ({
        next(): Promise<IteratorResult<WakeupEventEnvelope>> {
          if (subscriber.queue.length > 0) {
            return Promise.resolve({ done: false, value: subscriber.queue.shift()! });
          }
          if (subscriber.closed) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise((resolve) => subscriber.waiters.push(resolve));
        },
        async return(): Promise<IteratorResult<WakeupEventEnvelope>> {
          close();
          return { done: true, value: undefined };
        }
      })
    };

    return Object.freeze({
      id: subscriber.id,
      topics,
      events,
      close
    });
  }

  function deliverSocket(socket: WakeupSocketLike, serialized: string): boolean {
    if (socket.readyState !== undefined && socket.readyState !== 1) {
      unregisterWebSocket(socket);
      return false;
    }
    if (socket.bufferedAmount !== undefined && socket.bufferedAmount > maxBufferedBytes) {
      droppedSlowSubscribers += 1;
      unregisterWebSocket(socket);
      try {
        socket.close?.(1008, "backpressure_exceeded");
      } catch {
        // Socket may already be closed.
      }
      return false;
    }
    try {
      socket.send(serialized);
      return true;
    } catch {
      unregisterWebSocket(socket);
      return false;
    }
  }

  function publish(
    topic: string,
    type: string,
    payload: unknown = null
  ): {
    readonly sequence: number;
    readonly deliveredAsync: number;
    readonly deliveredSockets: number;
  } {
    const normalizedTopic = String(topic || "").trim();
    if (!normalizedTopic || closed) {
      return Object.freeze({ sequence, deliveredAsync: 0, deliveredSockets: 0 });
    }
    sequence += 1;
    publishedEvents += 1;
    const envelope: WakeupEventEnvelope = Object.freeze({
      type: String(type || "event"),
      topic: normalizedTopic,
      sequence,
      ts: now(),
      payload
    });

    let deliveredAsync = 0;
    const asyncTargets = asyncSubscribersByTopic.get(normalizedTopic);
    if (asyncTargets) {
      for (const subscriber of [...asyncTargets]) {
        if (subscriber.closed) continue;
        const waiter = subscriber.waiters.shift();
        if (waiter) {
          waiter({ done: false, value: envelope });
          deliveredAsync += 1;
          continue;
        }
        if (subscriber.queue.length >= maxQueuedEventsPerSubscriber) {
          droppedSlowSubscribers += 1;
          removeAsyncSubscriber(subscriber);
          continue;
        }
        subscriber.queue.push(envelope);
        deliveredAsync += 1;
      }
    }

    let deliveredSockets = 0;
    const sockets = backend
      ? backend.getWebSockets(normalizedTopic)
      : [...(localSocketsByTopic.get(normalizedTopic) ?? [])];
    if (sockets.length > 0) {
      const serialized = JSON.stringify(envelope);
      for (const socket of sockets) {
        if (deliverSocket(socket, serialized)) {
          deliveredSockets += 1;
        }
      }
    }

    return Object.freeze({
      sequence,
      deliveredAsync,
      deliveredSockets
    });
  }

  function stats(): AsyncEventWakeupHubStats {
    return Object.freeze({
      activeAsyncSubscribers: allAsyncSubscribers.size,
      trackedTopics: new Set([
        ...asyncSubscribersByTopic.keys(),
        ...localSocketsByTopic.keys()
      ]).size,
      trackedSockets: backend ? backend.getWebSockets().length : localSocketTopics.size,
      publishedEvents,
      droppedSlowSubscribers,
      hibernatableBackend: Boolean(backend)
    });
  }

  function close(): void {
    closed = true;
    for (const subscriber of [...allAsyncSubscribers]) {
      removeAsyncSubscriber(subscriber);
    }
    for (const socket of [...localSocketTopics.keys()]) {
      unregisterWebSocket(socket);
      try {
        socket.close?.(1001, "hub_closed");
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  return Object.freeze({
    registerWebSocket,
    unregisterWebSocket,
    subscribe,
    publish,
    stats,
    close
  });
}
