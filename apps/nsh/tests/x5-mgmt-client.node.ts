import assert from "node:assert/strict";
import test from "node:test";
import {
  createSingleFlightGate,
  createX5MgmtClient,
  formatX5ErrorMessage,
  getSnapshotCrcToken,
  isAsyncStackTransitionStarted,
  mergeMapSnapshot,
  resolveX5HttpTimeoutMs,
  X5_HTTP_DEFAULT_TIMEOUT_MS,
  X5_HTTP_LONG_MUTATION_TIMEOUT_MS,
  type X5HttpResult,
} from "../runtime/x5-mgmt-client";
import type { EbcMapSnapshotResponse } from "../plugins/petrobot-x5/contracts";

test("mergeMapSnapshot preserves PNG/grid on unchanged:true while updating live pose/mode/goal", () => {
  const prev: EbcMapSnapshotResponse = {
    ok: true,
    has_map: true,
    unchanged: false,
    crc: 3387478179,
    stack_kind: "FAST_1MS",
    active_mode: "COMPANION_INTERACT",
    companion_permitted: true,
    map_nodes_count: 42,
    is_empty_map: false,
    grid: {
      width: 64,
      height: 48,
      resolution_m: 0.05,
      origin_x_m: -1.5,
      origin_y_m: -1.2,
    },
    robot_pose: { x: 0.1, y: 0.2, yaw: 0.0, valid: true },
    active_nav_goal: null,
    image_mime: "image/png",
    image_data_uri: "data:image/png;base64,AAAA",
    image_bytes: 123,
  };

  const next: EbcMapSnapshotResponse = {
    ok: true,
    has_map: true,
    unchanged: true,
    crc: 3387478179,
    stack_kind: "FAST_1MS",
    active_mode: "NAV_LOCALIZE",
    companion_permitted: false,
    map_nodes_count: 43,
    is_empty_map: false,
    robot_pose: { x: 0.45, y: -0.12, yaw: 1.57, valid: true },
    active_nav_goal: { x: 1.0, y: 0.5, status: "ACTIVE", label: "客厅" },
    image_data_uri: undefined,
  };

  const merged = mergeMapSnapshot(prev, next);
  assert.equal(merged.image_data_uri, "data:image/png;base64,AAAA");
  assert.equal(merged.grid?.origin_x_m, -1.5);
  assert.equal(merged.active_mode, "NAV_LOCALIZE");
  assert.equal(merged.companion_permitted, false);
  assert.equal(merged.robot_pose?.x, 0.45);
  assert.equal(merged.active_nav_goal?.label, "客厅");
  assert.equal(getSnapshotCrcToken(merged), "3387478179");
});

test("createX5MgmtClient routes stack/nav/map/policy/estop to Robot SSOT endpoints", async () => {
  const calls: Array<{ method: string; path: string; payload?: Record<string, unknown> }> = [];
  const client = createX5MgmtClient(async <T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<X5HttpResult<T>> => {
    calls.push({ method, path, payload });
    return { ok: true, status: 200, data: { ok: true } as unknown as T };
  });

  await client.getStack();
  await client.selectStack("FAST_1MS");
  await client.navGoto({ x: 1.2, y: -0.4 });
  await client.navGoto({ place_name: "客厅" });
  await client.navCancel("user_cancel");
  await client.getMapSnapshot({ sinceCrc: "3387478179", maxDim: 512 });
  await client.triggerEstop();

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      "GET /api/mgmt/v1/stack",
      "POST /api/mgmt/v1/stack/select",
      "POST /api/mgmt/v1/nav/goto",
      "POST /api/mgmt/v1/nav/goto",
      "POST /api/mgmt/v1/nav/cancel",
      "GET /api/mgmt/v1/map/snapshot?format=json&max_dim=512&since_crc=3387478179",
      "POST /api/ebc/v1/estop",
    ],
  );
  assert.deepEqual(calls[1].payload, { stack_kind: "FAST_1MS" });
  assert.deepEqual(calls[2].payload, { x: 1.2, y: -0.4 });
  assert.deepEqual(calls[3].payload, { place_name: "客厅" });
  assert.deepEqual(calls[4].payload, { reason: "user_cancel" });
});

test("formatX5ErrorMessage prioritizes Robot message then reason_code", () => {
  assert.equal(
    formatX5ErrorMessage(
      { ok: false, status: 400, data: { message: "地图为空，请先建图", reason_code: "EMPTY_MAP" } },
      "导航失败",
    ),
    "地图为空，请先建图",
  );
  assert.equal(
    formatX5ErrorMessage(
      { ok: false, status: 409, data: { reason_code: "CONTROL_LEASE_HELD" } },
      "操作失败",
    ),
    "操作失败 (CONTROL_LEASE_HELD)",
  );
});

test("BodyRuntime.requestX5Http cancels response body on HTTP 304 to prevent net.rs slot leaks", async () => {
  const { BodyRuntime } = await import("../runtime/body");
  const origFetch = globalThis.fetch;
  let cancelCalls = 0;
  globalThis.fetch = (async () =>
    ({
      ok: false,
      status: 304,
      body: {
        cancel: async () => {
          cancelCalls += 1;
        },
      },
      text: async () => "",
    }) as unknown as Response) as typeof globalThis.fetch;
  try {
    const rt = new BodyRuntime({ initialConfig: { mode: "x5_ws", x5Host: "127.0.0.1", x5Port: 18095 } });
    const res = await rt.requestX5Http("GET", "/api/mgmt/v1/map/snapshot");
    assert.equal(res.ok, true);
    assert.equal(res.status, 304);
    assert.equal(cancelCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("resolveX5HttpTimeoutMs gives 25s to slow stack/mode/nav mutations and 8s to polling", () => {
  assert.equal(resolveX5HttpTimeoutMs("POST", "/api/mgmt/v1/map/mode"), X5_HTTP_LONG_MUTATION_TIMEOUT_MS);
  assert.equal(resolveX5HttpTimeoutMs("POST", "/api/mgmt/v1/map/reset"), X5_HTTP_LONG_MUTATION_TIMEOUT_MS);
  assert.equal(resolveX5HttpTimeoutMs("POST", "/api/mgmt/v1/stack/select"), X5_HTTP_LONG_MUTATION_TIMEOUT_MS);
  assert.equal(resolveX5HttpTimeoutMs("POST", "/api/mgmt/v1/nav/goto"), X5_HTTP_LONG_MUTATION_TIMEOUT_MS);
  assert.equal(resolveX5HttpTimeoutMs("GET", "/api/mgmt/v1/map/snapshot?max_dim=512"), X5_HTTP_DEFAULT_TIMEOUT_MS);
  assert.equal(resolveX5HttpTimeoutMs("GET", "/api/mgmt/v1/stack"), X5_HTTP_DEFAULT_TIMEOUT_MS);
  assert.equal(resolveX5HttpTimeoutMs("POST", "/api/ebc/v1/estop"), X5_HTTP_DEFAULT_TIMEOUT_MS);
});

test("isAsyncStackTransitionStarted detects top-level and nested reset_result starting flags", () => {
  assert.equal(isAsyncStackTransitionStarted({ ok: true, starting: true }), true);
  assert.equal(
    isAsyncStackTransitionStarted({ ok: true, reset_result: { ok: true, starting: true } }),
    true,
  );
  assert.equal(isAsyncStackTransitionStarted({ ok: true, starting: false }), false);
  assert.equal(isAsyncStackTransitionStarted(null), false);
});

test("createSingleFlightGate synchronously suppresses rapid double-taps until in-flight finishes", async () => {
  const gate = createSingleFlightGate();
  let calls = 0;
  let release!: () => void;
  const blocker = new Promise<void>((resolve) => {
    release = resolve;
  });

  const first = gate.run(async () => {
    calls += 1;
    await blocker;
    return "first";
  });
  assert.equal(gate.isActive(), true);

  // Rapid second & third taps while first is in-flight must be synchronously dropped.
  const second = await gate.run(async () => {
    calls += 1;
    return "second";
  });
  const third = await gate.run(async () => {
    calls += 1;
    return "third";
  });
  assert.equal(second.ran, false);
  assert.equal(third.ran, false);
  assert.equal(calls, 1);

  release();
  const firstRes = await first;
  assert.equal(firstRes.ran, true);
  assert.equal(firstRes.value, "first");
  assert.equal(gate.isActive(), false);

  // Subsequent tap after completion succeeds cleanly.
  const fourth = await gate.run(async () => {
    calls += 1;
    return "fourth";
  });
  assert.equal(fourth.ran, true);
  assert.equal(fourth.value, "fourth");
  assert.equal(calls, 2);
});
