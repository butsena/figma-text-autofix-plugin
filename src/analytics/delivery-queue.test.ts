import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANALYTICS_DELIVERY_MAX_AGE_MS,
  ANALYTICS_DELIVERY_MAX_ATTEMPTS,
  backoffMsForAttempt,
  classifyAnalyticsDeliveryResponse,
  enqueueAnalyticsDelivery,
  flushAnalyticsDeliveryQueue,
  getAnalyticsDeliveryQueueSnapshotForTests,
  pruneDeliveryQueue,
  resetAnalyticsDeliveryQueueForTests,
} from "./delivery-queue";

describe("classifyAnalyticsDeliveryResponse", () => {
  it("различает успех, duplicate, temporary и permanent", () => {
    expect(classifyAnalyticsDeliveryResponse(200, '{"ok":true}')).toEqual({ kind: "success" });
    expect(classifyAnalyticsDeliveryResponse(200, '{"ok":true,"duplicate":true}')).toEqual({
      kind: "duplicate",
    });
    expect(
      classifyAnalyticsDeliveryResponse(503, '{"ok":false,"error":"temporary","stage":"lock_wait","wait_ms":12}'),
    ).toEqual({ kind: "temporary", stage: "lock_wait", wait_ms: 12 });
    expect(classifyAnalyticsDeliveryResponse(409, '{"ok":false,"error":"event_id_conflict"}')).toEqual({
      kind: "permanent",
      error: "event_id_conflict",
    });
    expect(classifyAnalyticsDeliveryResponse(400, '{"ok":false,"error":"payload.has_text_layers"}')).toEqual({
      kind: "permanent",
      error: "payload.has_text_layers",
    });
  });
});

describe("analytics delivery queue", () => {
  beforeEach(() => {
    resetAnalyticsDeliveryQueueForTests();
  });

  it("повторяет temporary с тем же телом и удаляет после успеха", async () => {
    const now = Date.now();
    const body = JSON.stringify({
      schema_version: 1,
      event_id: "evt_retry_body_0001",
      client_time: "2026-12-15T10:00:00.000Z",
      session_id: "sess_retry01",
      traffic_mode: "test",
      event: "plugin_open",
      payload: { has_text_layers: true, event_id: "evt_retry_body_0001" },
    });
    await enqueueAnalyticsDelivery("evt_retry_body_0001", body, now);
    const post = vi
      .fn()
      .mockResolvedValueOnce({ status: 503, bodyText: '{"ok":false,"error":"temporary","stage":"lock_wait"}' })
      .mockResolvedValueOnce({ status: 200, bodyText: '{"ok":true,"duplicate":true}' });

    await flushAnalyticsDeliveryQueue({
      endpointUrl: "https://example.test/exec",
      timeoutMs: 50,
      post,
      now,
    });
    expect(getAnalyticsDeliveryQueueSnapshotForTests().items).toHaveLength(1);
    expect(getAnalyticsDeliveryQueueSnapshotForTests().items[0].body).toBe(body);

    await flushAnalyticsDeliveryQueue({
      endpointUrl: "https://example.test/exec",
      timeoutMs: 50,
      post,
      now: now + backoffMsForAttempt(1) + 1,
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0][1]).toBe(body);
    expect(post.mock.calls[1][1]).toBe(body);
    expect(getAnalyticsDeliveryQueueSnapshotForTests().items).toHaveLength(0);
  });

  it("постоянный отказ не остаётся в очереди и учитывается отдельно", async () => {
    const now = Date.now();
    await enqueueAnalyticsDelivery("evt_perm_00000001", "{}", now);
    await flushAnalyticsDeliveryQueue({
      endpointUrl: "https://example.test/exec",
      timeoutMs: 50,
      post: async () => ({ status: 400, bodyText: '{"ok":false,"error":"payload.has_text_layers"}' }),
      now,
    });
    const snap = getAnalyticsDeliveryQueueSnapshotForTests();
    expect(snap.items).toHaveLength(0);
    expect(snap.permanent_rejects).toBe(1);
  });

  it("обрезает просроченные и лишние попытки", () => {
    const now = Date.now();
    const pruned = pruneDeliveryQueue(
      {
        permanent_rejects: 0,
        items: [
          {
            event_id: "evt_old_0000000001",
            body: "{}",
            enqueued_at: now - ANALYTICS_DELIVERY_MAX_AGE_MS - 1,
            attempts: 0,
            next_attempt_at: 0,
          },
          {
            event_id: "evt_max_0000000001",
            body: "{}",
            enqueued_at: now,
            attempts: ANALYTICS_DELIVERY_MAX_ATTEMPTS,
            next_attempt_at: now,
          },
        ],
      },
      now,
    );
    expect(pruned.items).toHaveLength(0);
  });

  it("не смешивает тела разных режимов при повторной постановке того же ID", async () => {
    const now = Date.now();
    const testBody = JSON.stringify({ traffic_mode: "test", event_id: "evt_mode_00000001" });
    const prodBody = JSON.stringify({ traffic_mode: "production", event_id: "evt_mode_00000001" });
    await enqueueAnalyticsDelivery("evt_mode_00000001", testBody, now);
    await enqueueAnalyticsDelivery("evt_mode_00000001", prodBody, now + 1_000);
    const snap = getAnalyticsDeliveryQueueSnapshotForTests();
    expect(snap.items).toHaveLength(1);
    expect(snap.items[0].body).toBe(prodBody);
    expect(snap.items[0].enqueued_at).toBe(now);
  });
});
