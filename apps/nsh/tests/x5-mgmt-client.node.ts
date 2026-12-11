import assert from "node:assert/strict";
import test from "node:test";
import {
  createX5MgmtClient,
  formatX5ErrorMessage,
  getSnapshotCrcToken,
  mergeMapSnapshot,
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
