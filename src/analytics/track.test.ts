import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAnalyticsDeliveryQueueSnapshotForTests,
} from "./delivery-queue";
import {
  beginAnalyticsSession,
  getAnalyticsSessionId,
  resetAnalyticsSessionForTests,
  resumeAnalyticsDelivery,
  trackAnalytics,
} from "./track";

vi.mock("../config/analytics-config", () => ({
  ANALYTICS_CONFIG: {
    pluginVersion: "0.18.0-test", trafficMode: "test",
    endpointUrl: "https://script.google.com/macros/s/fake/exec",
    enabled: true,
    timeoutMs: 50,
  },
  isAnalyticsConfigured: () => true,
}));

describe("trackAnalytics", () => {
  beforeEach(() => {
    resetAnalyticsSessionForTests();
  });

  afterEach(() => {
    resetAnalyticsSessionForTests();
  });

  it("каждый beginAnalyticsSession даёт новый session_id", () => {
    const a = beginAnalyticsSession();
    const b = beginAnalyticsSession();
    expect(a).not.toBe(b);
    expect(a.startsWith("sess_")).toBe(true);
    expect(getAnalyticsSessionId()).toBe(b);
  });

  it("шлёт POST с event_id и не пробрасывает ошибку fetch", async () => {
    const calls: unknown[] = [];
    const fetchImpl = vi.fn(async (url: string, init: { body: string }) => {
      calls.push({ url, body: JSON.parse(init.body) });
      throw new Error("network down");
    });

    beginAnalyticsSession();
    expect(() =>
      trackAnalytics("plugin_open", { has_text_layers: false }, { fetchImpl }),
    ).not.toThrow();

    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(calls[0]).toMatchObject({
      url: "https://script.google.com/macros/s/fake/exec",
      body: {
        schema_version: 1,
        traffic_mode: "test",
        event: "plugin_open",
        payload: { has_text_layers: false },
      },
    });
    const body = (calls[0] as { body: Record<string, unknown> }).body;
    expect(typeof body.event_id).toBe("string");
    expect(String(body.event_id)).toMatch(/^evt_[A-Za-z0-9_-]{12,60}$/);
    expect(JSON.stringify(body)).not.toMatch(/network down|stack|nodeName/);
    await vi.waitFor(() =>
      expect(getAnalyticsDeliveryQueueSnapshotForTests().items.length).toBe(1),
    );
    expect(getAnalyticsDeliveryQueueSnapshotForTests().items[0].event_id).toBe(body.event_id);
  });

  it("таймаут не отклоняет вызывающий код и ставит повтор", async () => {
    const fetchImpl = vi.fn(
      () =>
        new Promise<{ ok: boolean; status: number }>((resolve) => {
          setTimeout(() => resolve({ ok: true, status: 200 }), 200);
        }),
    );
    beginAnalyticsSession();
    trackAnalytics("scan_complete", {
      checked_layers: 1,
      found_fixes: 0,
      confirm_fixes: 0,
      choice_fixes: 0,
      duration_ms: 10,
    }, { fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(getAnalyticsDeliveryQueueSnapshotForTests().items.length).toBe(1),
    );
  });

  it("temporary ответ сохраняет исходное тело для повтора", async () => {
    const fetchImpl = vi.fn(async (_url: string, init: { body: string }) => ({
      ok: false,
      status: 503,
      bodyText: '{"ok":false,"error":"temporary","stage":"lock_wait","wait_ms":5}',
    }));
    beginAnalyticsSession();
    trackAnalytics("plugin_open", { has_text_layers: true }, { fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(getAnalyticsDeliveryQueueSnapshotForTests().items.length).toBe(1),
    );
    const queued = getAnalyticsDeliveryQueueSnapshotForTests().items[0];
    const firstBody = fetchImpl.mock.calls[0][1].body;
    expect(queued.body).toBe(firstBody);
    expect(JSON.parse(queued.body).client_time).toBe(JSON.parse(firstBody).client_time);
    expect(JSON.parse(queued.body).session_id).toBe(JSON.parse(firstBody).session_id);
    expect(JSON.parse(queued.body).traffic_mode).toBe("test");
  });

  it("постоянный отказ не ставит в очередь", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      bodyText: '{"ok":false,"error":"payload.has_text_layers"}',
    }));
    beginAnalyticsSession();
    trackAnalytics("plugin_open", { has_text_layers: true }, { fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(getAnalyticsDeliveryQueueSnapshotForTests().items).toHaveLength(0);
    expect(getAnalyticsDeliveryQueueSnapshotForTests().permanent_rejects).toBe(1);
  });

  it("resume не блокирует и поднимает очередь", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      bodyText: '{"ok":true,"duplicate":true}',
    }));
    beginAnalyticsSession();
    trackAnalytics("plugin_open", { has_text_layers: true }, {
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    await vi.waitFor(() =>
      expect(getAnalyticsDeliveryQueueSnapshotForTests().items.length).toBe(1),
    );
    resumeAnalyticsDelivery({ fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(getAnalyticsDeliveryQueueSnapshotForTests().items.length).toBe(0),
    );
  });
});

describe("trackAnalytics disabled", () => {
  it("не ходит в сеть без endpoint", async () => {
    vi.resetModules();
    vi.doMock("../config/analytics-config", () => ({
      ANALYTICS_CONFIG: {
        pluginVersion: "0.18.0-test", trafficMode: "test",
        endpointUrl: "",
        enabled: true,
        timeoutMs: 50,
      },
      isAnalyticsConfigured: () => false,
    }));
    const mod = await import("./track");
    mod.resetAnalyticsSessionForTests();
    const fetchImpl = vi.fn();
    mod.beginAnalyticsSession();
    mod.trackAnalytics("plugin_open", { has_text_layers: true }, { fetchImpl });
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
