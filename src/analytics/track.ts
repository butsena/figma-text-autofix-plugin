import { ANALYTICS_CONFIG, isAnalyticsConfigured } from "../config/analytics-config";
import {
  armAnalyticsDeliveryFlush,
  classifyAnalyticsDeliveryResponse,
  enqueueAnalyticsDelivery,
  flushAnalyticsDeliveryQueue,
  loadAnalyticsDeliveryQueue,
  notePermanentAnalyticsReject,
  resetAnalyticsDeliveryQueueForTests,
} from "./delivery-queue";
import { createAnalyticsEventId } from "./event-id";
import {
  buildAnalyticsEnvelope,
  serializeAnalyticsEnvelope,
  type AnalyticsEventName,
  type AnalyticsPayloadByEvent,
} from "./schema";

export type AnalyticsFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; bodyText?: string }>;

let sessionId: string | null = null;

/** Новый session_id на каждый запуск плагина. Без clientStorage. */
export function beginAnalyticsSession(): string {
  sessionId = createSessionId();
  return sessionId;
}

export function getAnalyticsSessionId(): string | null {
  return sessionId;
}

/** Для тестов. */
export function resetAnalyticsSessionForTests(): void {
  sessionId = null;
  resetAnalyticsDeliveryQueueForTests();
}

function createSessionId(): string {
  const rand =
    typeof crypto !== "undefined" && "getRandomValues" in crypto
      ? Array.from(crypto.getRandomValues(new Uint8Array(8)))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("")
      : Math.random().toString(16).slice(2) + Date.now().toString(16);
  return `sess_${rand}`.slice(0, 40);
}

function eventIdFromPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const value = (payload as { event_id?: unknown }).event_id;
  return typeof value === "string" ? value : undefined;
}

/**
 * Fire-and-forget. Не await-ить из продуктового кода.
 * Временные сбои уходят в очередь повторов (T-182); UI и правки не ждут.
 */
export function trackAnalytics<E extends AnalyticsEventName>(
  event: E,
  payload: AnalyticsPayloadByEvent[E],
  deps: { fetchImpl?: AnalyticsFetch } = {},
): void {
  try {
    if (!isAnalyticsConfigured()) return;
    const sid = sessionId ?? beginAnalyticsSession();
    const eventId = eventIdFromPayload(payload) ?? createAnalyticsEventId();
    const built = buildAnalyticsEnvelope({
      event,
      payload,
      sessionId: sid,
      pluginVersion: ANALYTICS_CONFIG.pluginVersion,
      trafficMode: ANALYTICS_CONFIG.trafficMode,
      eventId,
    });
    if (!built.ok) return;
    const body = serializeAnalyticsEnvelope(built.envelope);
    if (!body) return;

    const fetchImpl = deps.fetchImpl ?? defaultFetch;
    void deliverAnalyticsBody(body, eventId, fetchImpl);
  } catch {
    // аналитика никогда не должна ронять плагин
  }
}

/** Подхватить очередь после открытия плагина. Не блокирует UI. */
export function resumeAnalyticsDelivery(deps: { fetchImpl?: AnalyticsFetch } = {}): void {
  try {
    if (!isAnalyticsConfigured()) return;
    const fetchImpl = deps.fetchImpl ?? defaultFetch;
    void loadAnalyticsDeliveryQueue().then(() => {
      scheduleFlush(fetchImpl, 0);
    });
  } catch {
    // ignore
  }
}

async function deliverAnalyticsBody(
  body: string,
  eventId: string,
  fetchImpl: AnalyticsFetch,
): Promise<void> {
  try {
    const response = await postWithTimeout(
      fetchImpl,
      ANALYTICS_CONFIG.endpointUrl,
      body,
      ANALYTICS_CONFIG.timeoutMs,
    );
    const outcome = classifyAnalyticsDeliveryResponse(response.status, response.bodyText);
    if (outcome.kind === "success" || outcome.kind === "duplicate") return;
    if (outcome.kind === "permanent") {
      await notePermanentAnalyticsReject();
      return;
    }
    await enqueueAnalyticsDelivery(eventId, body);
    scheduleFlush(fetchImpl, 250);
  } catch {
    await enqueueAnalyticsDelivery(eventId, body);
    scheduleFlush(fetchImpl, 250);
  }
}

function scheduleFlush(fetchImpl: AnalyticsFetch, delayMs: number): void {
  armAnalyticsDeliveryFlush(() => {
    void flushAnalyticsDeliveryQueue({
      endpointUrl: ANALYTICS_CONFIG.endpointUrl,
      timeoutMs: ANALYTICS_CONFIG.timeoutMs,
      post: (url, body, timeoutMs) => postWithTimeout(fetchImpl, url, body, timeoutMs),
    });
  }, delayMs);
}

async function postWithTimeout(
  fetchImpl: AnalyticsFetch,
  url: string,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; bodyText?: string }> {
  return await Promise.race([
    fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body,
    }).then((res) => ({ status: res.status, bodyText: res.bodyText })),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("analytics-timeout")), timeoutMs);
    }),
  ]);
}

const defaultFetch: AnalyticsFetch = async (url, init) => {
  const res = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
  });
  let bodyText: string | undefined;
  try {
    bodyText = await res.text();
  } catch {
    bodyText = undefined;
  }
  return { ok: res.ok, status: res.status, bodyText };
};
