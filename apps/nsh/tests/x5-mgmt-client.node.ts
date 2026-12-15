import assert from "node:assert/strict";
import test from "node:test";
import {
  createSingleFlightGate,
  createX5MgmtClient,
  formatX5ErrorMessage,
  getSnapshotCrcToken,
  hasVisualSnapshotChanged,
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
  assert.equal(resolveX5HttpTimeoutMs("POST", "/api/mgmt/v1/persons/enroll"), X5_HTTP_LONG_MUTATION_TIMEOUT_MS);
  assert.equal(resolveX5HttpTimeoutMs("POST", "/api/ebc/v1/intent"), X5_HTTP_LONG_MUTATION_TIMEOUT_MS);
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

test("mergeMapSnapshot preserves bitmap on transient RPC miss but clears on true clear", () => {
  const prev: EbcMapSnapshotResponse = {
    ok: true,
    has_map: true,
    unchanged: false,
    crc: 99112233,
    source: "rtabmap_get_map",
    stack_kind: "FAST_1MS",
    active_mode: "LIFELONG_EXPLORE_REIMPL",
    map_nodes_count: 35,
    is_empty_map: false,
    grid: {
      width: 80,
      height: 60,
      resolution_m: 0.05,
      origin_x_m: -2.0,
      origin_y_m: -1.5,
    },
    robot_pose: { x: 0.2, y: 0.1, yaw: 0.0, valid: true },
    image_mime: "image/png",
    image_data_uri: "data:image/png;base64,PREV_FRAME",
    image_bytes: 2048,
  };

  // Transient RPC miss (has_map=false while DB still has nodes and not transitioning)
  const missMerged = mergeMapSnapshot(prev, {
    ok: true,
    has_map: false,
    crc: 0,
    stack_kind: "FAST_1MS",
    active_mode: "LIFELONG_EXPLORE_REIMPL",
    map_nodes_count: 35,
    robot_pose: { x: 0.5, y: 0.3, yaw: 0.5, valid: true },
  });
  assert.equal(missMerged.has_map, true);
  assert.equal(missMerged.stale, true);
  assert.equal(missMerged.image_data_uri, "data:image/png;base64,PREV_FRAME");
  assert.equal(missMerged.grid?.width, 80);
  assert.equal(getSnapshotCrcToken(missMerged), "99112233");
  assert.equal(missMerged.robot_pose?.x, 0.5);

  // True clear 1: transitioning=true
  const transCleared = mergeMapSnapshot(prev, {
    ok: true,
    has_map: false,
    transitioning: true,
    crc: 0,
    stack_kind: "FAST_1MS",
    map_nodes_count: 35,
  });
  assert.equal(transCleared.has_map, false);
  assert.equal(transCleared.image_data_uri, undefined);

  // True clear 2: empty map DB after reset
  const resetCleared = mergeMapSnapshot(prev, {
    ok: true,
    has_map: false,
    crc: 0,
    stack_kind: "FAST_1MS",
    map_nodes_count: 0,
  });
  assert.equal(resetCleared.has_map, false);
  assert.equal(resetCleared.image_data_uri, undefined);

  // True clear 3: stack_kind switch
  const stackCleared = mergeMapSnapshot(prev, {
    ok: true,
    has_map: false,
    crc: 0,
    stack_kind: "HOME_6HZ",
    map_nodes_count: 20,
  });
  assert.equal(stackCleared.has_map, false);

  // True clear 4: stack OFFLINE
  const offlineCleared = mergeMapSnapshot(prev, {
    ok: true,
    has_map: false,
    crc: 0,
    stack_kind: "OFFLINE",
    map_nodes_count: 20,
  });
  assert.equal(offlineCleared.has_map, false);
});

test("hasVisualSnapshotChanged ignores ts_ms/unchanged and detects visual deltas", () => {
  const base: EbcMapSnapshotResponse = {
    ok: true,
    has_map: true,
    unchanged: false,
    crc: 12345,
    ts_ms: 1000,
    source: "rtabmap_get_map",
    stack_kind: "FAST_1MS",
    active_mode: "NAV_LOCALIZE",
    guard_state: "NORMAL",
    slam_intent: "READONLY",
    companion_permitted: true,
    map_nodes_count: 50,
    is_empty_map: false,
    grid: {
      width: 64,
      height: 48,
      resolution_m: 0.05,
      origin_x_m: -1.0,
      origin_y_m: -1.0,
    },
    robot_pose: { x: 1.0, y: 2.0, yaw: 0.5, valid: true },
    places: [{ id: "p1", name: "客厅", x: 1.0, y: 1.0, yaw: 0.0 }],
    image_data_uri: "data:image/png;base64,FRAME1",
    image_bytes: 512,
  };

  assert.equal(
    hasVisualSnapshotChanged(base, { ...base, ts_ms: 2500, unchanged: true }),
    false,
  );
  assert.equal(
    hasVisualSnapshotChanged(base, {
      ...base,
      ts_ms: 2600,
      robot_pose: { x: 1.05, y: 2.0, yaw: 0.5, valid: true },
    }),
    true,
  );
  assert.equal(
    hasVisualSnapshotChanged(base, {
      ...base,
      ts_ms: 2700,
      image_data_uri: "data:image/png;base64,FRAME2",
      crc: 67890,
    }),
    true,
  );
  assert.equal(
    hasVisualSnapshotChanged(base, {
      ...base,
      ts_ms: 2800,
      active_nav_goal: { x: 2.0, y: 3.0, status: "ACTIVE" },
    }),
    true,
  );
});

test("formatX5ErrorMessage extracts nested result.message and result.error for map/mode failures", () => {
  assert.equal(
    formatX5ErrorMessage(
      { ok: false, status: 400, data: { ok: false, result: { ok: false, message: "daemon busy" } } },
      "模式切换失败",
    ),
    "daemon busy",
  );
  assert.equal(
    formatX5ErrorMessage(
      { ok: false, status: 400, data: { ok: false, result: { ok: false, error: "mode_daemon_timeout" } } },
      "模式切换失败",
    ),
    "mode_daemon_timeout",
  );
});

test("nsh.json allows GET/POST/PUT/PATCH/DELETE on port 18095 for X5 mgmt plane", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const cfg = JSON.parse(readFileSync(resolve(import.meta.dirname, "../nsh.json"), "utf8"));
  const rules: Array<{ port?: number; methods?: string[] }> = cfg.capabilities?.network?.http ?? [];
  const x5Rule = rules.find((r) => r.port === 18095);
  assert.ok(x5Rule, "port 18095 rule must exist in nsh.json");
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    assert.ok(x5Rule.methods?.includes(method), `nsh.json port 18095 must allow ${method}`);
  }
});

test("voiceInstructions switches clause 3 from control_looi_body to petrobot_* when mapBuilding=true", async () => {
  const { voiceInstructions } = await import("../runtime/voice/prompts");
  const x5Prompt = voiceInstructions("zh-CN", false, {
    headPitch: false,
    fillLight: false,
    mapBuilding: true,
  });
  assert.ok(x5Prompt.includes("petrobot_*"));
  assert.ok(x5Prompt.includes("严禁调用已停用的 control_looi_body"));
  assert.ok(!x5Prompt.includes("查电量时调 control_looi_body"));

  const blePrompt = voiceInstructions("zh-CN", false, {
    headPitch: true,
    fillLight: true,
    mapBuilding: false,
  });
  assert.ok(blePrompt.includes("调 control_looi_body"));
});

test("BodyRuntime uses unified x5ClientId in requestX5Http and supports acquireLease helper", async () => {
  const { BodyRuntime } = await import("../runtime/body");
  const origFetch = globalThis.fetch;
  const seenHeaders: Record<string, string>[] = [];
  const seenUrls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrls.push(String(url));
    seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, lease: { active: true, holder_client_id: "phone-custom-1" } }),
    } as unknown as Response;
  }) as typeof globalThis.fetch;
  try {
    const rt = new BodyRuntime({
      vault: { get: () => null, set: () => {}, delete: () => {} } as any,
    });
    await rt.configure({ mode: "x5_ws", x5Host: "192.168.3.44", x5Port: 18095, x5ClientId: "phone-custom-1" });
    const client = createX5MgmtClient((m, p, b) => rt.requestX5Http(m, p, b));
    const res = await client.acquireLease({ forceTakeover: true, ttlSec: 20 });
    assert.equal(res.ok, true);
    assert.equal(seenUrls[0], "http://192.168.3.44:18095/api/mgmt/v1/lease/acquire");
    assert.equal(seenHeaders[0]?.["X-Client-Id"], "phone-custom-1");
    assert.equal(rt.getX5Endpoint()?.clientId, "phone-custom-1");
  } finally {
    globalThis.fetch = origFetch;
  }
});
