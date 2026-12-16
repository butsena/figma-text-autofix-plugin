/**
 * Очередь повторной доставки аналитики (T-182).
 * Не хранит тексты макетов — только уже сериализованный безопасный envelope.
 *
 * Короткие RMW по состоянию сериализованы (withQueueLock). Сетевой POST
 * выполняется вне блокировки; исход применяется к свежему состоянию по event_id.
 */

export const ANALYTICS_DELIVERY_QUEUE_KEY = "text-autofix:analytics-delivery-queue-v1";
export const ANALYTICS_DELIVERY_MAX_ITEMS = 40;
export const ANALYTICS_DELIVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const ANALYTICS_DELIVERY_MAX_ATTEMPTS = 6;

export type AnalyticsDeliveryOutcome =
  | { kind: "success" }
  | { kind: "duplicate" }
  | { kind: "temporary"; stage?: string; wait_ms?: number }
  | { kind: "permanent"; error: string }
  | { kind: "network" };

export type AnalyticsDeliveryItem = {
  event_id: string;
  /** Точное тело POST: тот же ID, client_time, session_id, traffic_mode. */
  body: string;
  enqueued_at: number;
  attempts: number;
  next_attempt_at: number;
};

export type AnalyticsDeliveryQueueState = {
  items: AnalyticsDeliveryItem[];
  /** Постоянные отказы с прошлого запуска; только счётчик, без тел. */
  permanent_rejects: number;
};

type StorageLike = {
  getAsync(key: string): Promise<unknown>;
  setAsync(key: string, value: unknown): Promise<void>;
};

let memoryQueue: AnalyticsDeliveryQueueState = { items: [], permanent_rejects: 0 };
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
/** Цепочка сериализации коротких RMW по очереди. */
let queueGate: Promise<void> = Promise.resolve();

function withQueueLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueGate.then(fn, fn);
  queueGate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function resetAnalyticsDeliveryQueueForTests(): void {
  memoryQueue = { items: [], permanent_rejects: 0 };
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  flushing = false;
  queueGate = Promise.resolve();
}

export function getAnalyticsDeliveryQueueSnapshotForTests(): AnalyticsDeliveryQueueState {
  return {
    items: memoryQueue.items.map((item) => ({ ...item })),
    permanent_rejects: memoryQueue.permanent_rejects,
  };
}

export function classifyAnalyticsDeliveryResponse(
  status: number,
  bodyText: string | undefined,
): AnalyticsDeliveryOutcome {
  let parsed: unknown = null;
  if (typeof bodyText === "string" && bodyText) {
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
  }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;

  if (status === 200 && record?.ok === true) {
    return record.duplicate === true ? { kind: "duplicate" } : { kind: "success" };
  }
  if (status === 409 || record?.error === "event_id_conflict") {
    return { kind: "permanent", error: "event_id_conflict" };
  }
  if (status === 503 || record?.error === "temporary") {
    return {
      kind: "temporary",
      stage: typeof record?.stage === "string" ? record.stage : undefined,
      wait_ms: typeof record?.wait_ms === "number" ? record.wait_ms : undefined,
    };
  }
  if (status >= 400 && status < 500) {
    return {
      kind: "permanent",
      error: typeof record?.error === "string" ? record.error : `http_${status}`,
    };
  }
  if (status >= 500) {
    return { kind: "temporary", stage: "server" };
  }
  return { kind: "network" };
}

export function backoffMsForAttempt(attempts: number): number {
  const step = Math.max(0, Math.min(attempts, 8));
  return Math.min(30_000, 1000 * 2 ** step);
}

export function pruneDeliveryQueue(
  state: AnalyticsDeliveryQueueState,
  now: number,
): AnalyticsDeliveryQueueState {
  const items = state.items
    .filter((item) => now - item.enqueued_at <= ANALYTICS_DELIVERY_MAX_AGE_MS)
    .filter((item) => item.attempts < ANALYTICS_DELIVERY_MAX_ATTEMPTS)
    .slice(-ANALYTICS_DELIVERY_MAX_ITEMS);
  return { items, permanent_rejects: state.permanent_rejects };
}

function getClientStorage(): StorageLike | null {
  try {
    if (typeof figma === "undefined" || !figma.clientStorage) return null;
    return figma.clientStorage;
  } catch {
    return null;
  }
}

async function persistQueueUnlocked(state: AnalyticsDeliveryQueueState): Promise<void> {
  memoryQueue = {
    items: state.items.map((item) => ({ ...item })),
    permanent_rejects: state.permanent_rejects,
  };
  const storage = getClientStorage();
  if (!storage) return;
  try {
    await storage.setAsync(ANALYTICS_DELIVERY_QUEUE_KEY, memoryQueue);
  } catch {
    // Очередь не должна ронять плагин.
  }
}

/** Чтение под withQueueLock: storage + memory без гонок RMW. */
async function readQueueUnlocked(now = Date.now()): Promise<AnalyticsDeliveryQueueState> {
  const storage = getClientStorage();
  if (!storage) {
    return pruneDeliveryQueue(
      {
        items: memoryQueue.items.map((item) => ({ ...item })),
        permanent_rejects: memoryQueue.permanent_rejects,
      },
      now,
    );
  }
  try {
    const raw = await storage.getAsync(ANALYTICS_DELIVERY_QUEUE_KEY);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { items: [], permanent_rejects: 0 };
    }
    const record = raw as Record<string, unknown>;
    const items = Array.isArray(record.items)
      ? record.items.filter(isDeliveryItem).map((item) => ({ ...item }))
      : [];
    const permanent_rejects =
      typeof record.permanent_rejects === "number" && Number.isFinite(record.permanent_rejects)
        ? Math.max(0, Math.floor(record.permanent_rejects))
        : 0;
    return pruneDeliveryQueue({ items, permanent_rejects }, now);
  } catch {
    return { items: [], permanent_rejects: 0 };
  }
}

export async function loadAnalyticsDeliveryQueue(): Promise<AnalyticsDeliveryQueueState> {
  return withQueueLock(async () => {
    const state = await readQueueUnlocked();
    memoryQueue = {
      items: state.items.map((item) => ({ ...item })),
      permanent_rejects: state.permanent_rejects,
    };
    return getAnalyticsDeliveryQueueSnapshotForTests();
  });
}

function isDeliveryItem(value: unknown): value is AnalyticsDeliveryItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.event_id === "string" &&
    typeof item.body === "string" &&
    typeof item.enqueued_at === "number" &&
    typeof item.attempts === "number" &&
    typeof item.next_attempt_at === "number"
  );
}

export async function enqueueAnalyticsDelivery(
  eventId: string,
  body: string,
  now = Date.now(),
): Promise<void> {
  await withQueueLock(async () => {
    const state = await readQueueUnlocked(now);
    const existing = state.items.findIndex((item) => item.event_id === eventId);
    const item: AnalyticsDeliveryItem = {
      event_id: eventId,
      body,
      enqueued_at: existing >= 0 ? state.items[existing].enqueued_at : now,
      attempts: existing >= 0 ? state.items[existing].attempts : 0,
      next_attempt_at: now,
    };
    if (existing >= 0) state.items[existing] = item;
    else state.items.push(item);
    await persistQueueUnlocked(pruneDeliveryQueue(state, now));
  });
}

export async function notePermanentAnalyticsReject(): Promise<void> {
  await withQueueLock(async () => {
    const state = await readQueueUnlocked();
    state.permanent_rejects += 1;
    await persistQueueUnlocked(state);
  });
}

export type DeliveryPoster = (
  url: string,
  body: string,
  timeoutMs: number,
) => Promise<{ status: number; bodyText?: string }>;

function retryDelayMs(outcome: AnalyticsDeliveryOutcome, attempts: number): number {
  const backoff = backoffMsForAttempt(attempts);
  if (outcome.kind === "temporary" && typeof outcome.wait_ms === "number" && outcome.wait_ms > 0) {
    return Math.max(backoff, Math.min(30_000, outcome.wait_ms));
  }
  return backoff;
}

async function applyFlushOutcome(
  eventId: string,
  outcome: AnalyticsDeliveryOutcome,
  now: number,
): Promise<void> {
  await withQueueLock(async () => {
    const state = await readQueueUnlocked(now);
    const index = state.items.findIndex((row) => row.event_id === eventId);
    if (index < 0) {
      if (outcome.kind === "permanent") {
        state.permanent_rejects += 1;
        await persistQueueUnlocked(state);
      }
      return;
    }
    const item = state.items[index];

    if (outcome.kind === "success" || outcome.kind === "duplicate") {
      state.items = state.items.filter((row) => row.event_id !== eventId);
      await persistQueueUnlocked(pruneDeliveryQueue(state, now));
      return;
    }
    if (outcome.kind === "permanent") {
      state.items = state.items.filter((row) => row.event_id !== eventId);
      state.permanent_rejects += 1;
      await persistQueueUnlocked(pruneDeliveryQueue(state, now));
      return;
    }

    const attempts = item.attempts + 1;
    if (attempts >= ANALYTICS_DELIVERY_MAX_ATTEMPTS) {
      state.items = state.items.filter((row) => row.event_id !== eventId);
      await persistQueueUnlocked(pruneDeliveryQueue(state, now));
      return;
    }
    state.items[index] = {
      ...item,
      attempts,
      next_attempt_at: now + retryDelayMs(outcome, attempts),
    };
    await persistQueueUnlocked(pruneDeliveryQueue(state, now));
  });
}

export async function flushAnalyticsDeliveryQueue(deps: {
  endpointUrl: string;
  timeoutMs: number;
  post: DeliveryPoster;
  now?: number;
}): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    const now = deps.now ?? Date.now();
    const due = await withQueueLock(async () => {
      const state = await readQueueUnlocked(now);
      memoryQueue = {
        items: state.items.map((item) => ({ ...item })),
        permanent_rejects: state.permanent_rejects,
      };
      return state.items
        .filter((item) => item.next_attempt_at <= now)
        .map((item) => ({ event_id: item.event_id, body: item.body }));
    });

    for (const item of due) {
      let outcome: AnalyticsDeliveryOutcome;
      try {
        const response = await deps.post(deps.endpointUrl, item.body, deps.timeoutMs);
        outcome = classifyAnalyticsDeliveryResponse(response.status, response.bodyText);
      } catch {
        outcome = { kind: "network" };
      }
      await applyFlushOutcome(item.event_id, outcome, deps.now ?? Date.now());
    }

    const nextAt = await withQueueLock(async () => {
      const state = await readQueueUnlocked(deps.now ?? Date.now());
      memoryQueue = {
        items: state.items.map((item) => ({ ...item })),
        permanent_rejects: state.permanent_rejects,
      };
      return state.items.reduce(
        (min, item) => Math.min(min, item.next_attempt_at),
        Number.POSITIVE_INFINITY,
      );
    });
    if (Number.isFinite(nextAt)) {
      armAnalyticsDeliveryFlush(() => {
        void flushAnalyticsDeliveryQueue(deps);
      }, Math.max(0, nextAt - Date.now()));
    }
  } finally {
    flushing = false;
  }
}

/** Запуск сброса очереди после того, как track передал post/endpoint. */
export function armAnalyticsDeliveryFlush(run: () => void, delayMs: number): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    run();
  }, Math.max(0, delayMs));
}
