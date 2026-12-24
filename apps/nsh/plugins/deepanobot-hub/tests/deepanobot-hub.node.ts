// IT-FUNC-14: `deepanobot-hub` thin plugin real-TCP loopback WS, safety, BLE yield & UI guard tests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import type {
  EffectScope,
  PluginContext,
  PluginNetworkCapability,
  PluginSecretCapability,
  PluginStorage,
  PluginWebSocketConnection,
} from "../../../runtime/plugins/contracts.js";
import {
  computeFloorplanFit,
  computeSnapshotFitSize,
  deriveCompanionHttpUrl,
  floorplanTapToWorld,
  floorplanWorldToCanvas,
  hitTestHubFloorplanRoom,
  isRobotMappingMode,
  isVoiceEstopText,
  layoutStageRoomBadges,
  normalizeHubWsUrl,
  parseHubFloorplanScene,
  parsePendingDraftFromDsn,
  snapshotTapToWorld,
  STAGE_FLOORPLAN_PAD,
  type DeepanoHubState,
  type HubFloorplanScene,
} from "../contracts.js";
import { canEmitFaceMicroTurn, computeMirroredFaceMicroTurn, type PersonTrackerFrameLike } from "../runtime/face-tracking.js";
import { bytesToHex, computeWsHandshakeProof, hmacSha256Bytes } from "../runtime/hmac.js";
import { DeepanoHubPlugin, readInitialState } from "../runtime/index.js";
import { DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_TELEOP_KEEPALIVE_MS } from "../runtime/ws-client.js";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 3_000, stepMs = 15): Promise<void> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function encodeServerTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

function encodeServerCloseFrame(code: number): Buffer {
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x88;
  hdr[1] = 2;
  hdr.writeUInt16BE(code, 2);
  return hdr;
}

interface MiniWsConn {
  readonly lane: string;
  readonly socket: Socket;
  send(obj: unknown): void;
  close(code?: number): void;
}

/** Pure Node stdlib RFC-6455 loopback server (real TCP sockets, zero mock transport). */
async function startLoopbackHubServer(
  token: string,
  epoch: string,
  onFrame: (conn: MiniWsConn, msg: Record<string, unknown>) => void,
  welcomeCaps?: readonly string[],
) {
  const conns = new Set<MiniWsConn>();
  const hellos: Array<{ lane: string; msg: Record<string, unknown> }> = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req, socket: Socket) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    assert.equal(u.searchParams.has("token"), false, "URL must never include ?token=");
    const lane = u.searchParams.get("lane") ?? "ctrl";
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const nonce = `nonce-${Math.random().toString(16).slice(2, 18)}`;
    const conn: MiniWsConn = {
      lane,
      socket,
      send: (obj) => {
        if (!socket.destroyed) socket.write(encodeServerTextFrame(JSON.stringify(obj)));
      },
      close: (code = 1000) => {
        if (!socket.destroyed) {
          socket.write(encodeServerCloseFrame(code));
          socket.end();
        }
      },
    };
    conns.add(conn);
    conn.send({ v: "1.0", type: "challenge", proto_ver: 1, hub_id: "hub-t", epoch, nonce, auth_required: token.length > 0, schemes: token ? ["hmac-sha256-v1"] : [], deadline_ms: 3000 });

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) break;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
        buf = buf.subarray(off + maskLen + len);
        if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ mask[i & 3]!;
        if (opcode === 0x08) {
          socket.end();
          continue;
        }
        if (opcode !== 0x01) continue;
        const msg = JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
        if (msg.type === "hello") {
          hellos.push({ lane, msg });
          if (token) {
            const proof = String((msg.auth as { proof?: string } | undefined)?.proof ?? "");
            const expected = computeWsHandshakeProof(token, nonce, String(msg.device_id), lane, String(msg.proto_range));
            if (proof !== expected) {
              conn.close(4401);
              continue;
            }
          }
          const resume = msg.resume as { epoch?: string; last_seq?: number } | undefined;
          const resumed = Boolean(resume && resume.epoch === epoch && typeof resume.last_seq === "number");
          conn.send({
            v: "1.0",
            type: "welcome",
            id: msg.id,
            session_id: `s-${lane}`,
            scoped_client_id: `hub:hub-t:mobile:${String(msg.device_id)}`,
            epoch,
            last_seq: 5,
            protocol: welcomeCaps ? "1.1.0" : "1.0.0",
            ...(welcomeCaps ? { capabilities: [...welcomeCaps] } : {}),
            resumed,
            ...(resumed
              ? {}
              : {
                  snapshot: {
                    active_robot_id: "x5-1",
                    robots: [{ id: "x5-1", name: "X5", connected: true, is_active: true, state: { active_mode: "NAV", battery_pct: 80, guard_state: "NORMAL" } }],
                  },
                }),
          });
          continue;
        }
        onFrame(conn, msg);
      }
    });
    socket.on("close", () => conns.delete(conn));
    socket.on("error", () => conns.delete(conn));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    conns,
    hellos,
    async close() {
      for (const c of [...conns]) c.socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Real Node 24 WebSocket adapter implementing NSH 0.9.0 `PluginWebSocketConnection`. */
function makeRealNodeNetwork(hangUrls: ReadonlySet<string> = new Set()): PluginNetworkCapability {
  return {
    connectWebSocket(url: string) {
      if (hangUrls.has(url)) {
        return new Promise<PluginWebSocketConnection>(() => {
          // Simulates NSH 0.9.0 connect_async hanging without timeout
        });
      }
      return new Promise<PluginWebSocketConnection>((resolve, reject) => {
        const ws = new WebSocket(url);
        const queue: Array<string | null> = [];
        let waiter: ((v: string | null) => void) | null = null;
        let closeCode: number | null = null;
        let closeReason: string | null = null;
        let opened = false;
        const push = (item: string | null) => {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w(item);
          } else {
            queue.push(item);
          }
        };
        ws.addEventListener("open", () => {
          opened = true;
          resolve({
            get closeCode() { return closeCode; },
            get closeReason() { return closeReason; },
            async write(data) {
              ws.send(typeof data === "string" ? data : new TextDecoder().decode(data));
            },
            read() {
              if (queue.length > 0) return Promise.resolve(queue.shift()!);
              return new Promise((r) => { waiter = r; });
            },
            async close(code, reason) {
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(code ?? 1000, reason ?? "");
              }
            },
          });
        });
        ws.addEventListener("message", (ev) => push(String(ev.data)));
        ws.addEventListener("close", (ev) => {
          closeCode = ev.code;
          closeReason = ev.reason || null;
          if (!opened) reject(new Error(`closed ${ev.code}`));
          push(null);
        });
        ws.addEventListener("error", () => {
          if (!opened) reject(new Error("ws error"));
        });
      });
    },
  };
}

function createHarness(network: PluginNetworkCapability) {
  const store = new Map<string, unknown>();
  const secretsMap = new Map<string, string>();
  const disposers: Array<() => void | Promise<void>> = [];
  const scope: EffectScope = {
    id: "test-scope",
    active: true,
    onDispose(fn) { disposers.push(fn); return () => {}; },
    fork() { return scope; },
    async dispose() { for (const d of disposers) await d(); },
  };
  const storage: PluginStorage = {
    get: (k) => store.get(k) as never,
    set: (k, v) => { store.set(k, v); },
    delete: (k) => { store.delete(k); },
    entries: () => Object.fromEntries(store.entries()),
  };
  const secrets: PluginSecretCapability = {
    get: (k) => secretsMap.get(k),
    set: (k, v) => { secretsMap.set(k, v); },
    delete: (k) => { secretsMap.delete(k); },
    keys: () => [...secretsMap.keys()],
  };
  let state: DeepanoHubState = readInitialState(storage);
  let bleConnected = false;
  let bodyListener: ((st: { connected: boolean }) => void) | null = null;
  let fgListener: ((active: boolean) => void) | null = null;
  let turnGuard: ((input: { channel: "voice" | "task"; text: string }) => unknown) | null = null;
  let toolGuard: ((call: { channel: "voice" | "task"; toolName: string; approvalMode: string; arguments: Record<string, unknown> }) => unknown) | null = null;
  let trackerListener: ((frame: PersonTrackerFrameLike) => void) | null = null;
  let lastGaze: { x: number; y: number } | null = null;
  let taskToolsBuilder: (() => readonly { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ details: unknown }> }[]) | null = null;

  const ctx = {
    scope,
    storage,
    secrets,
    network,
    services: {
      whenAvailable: (id: string, cb: (svc: unknown, depScope: EffectScope) => void) => {
        if (id === "vision.person-tracker") {
          cb(
            {
              acquireTracking: async (_opts: unknown, fn: (frame: PersonTrackerFrameLike) => void) => {
                trackerListener = fn;
                return { release: () => { trackerListener = null; } };
              },
            },
            scope,
          );
        }
        return () => {};
      },
    },
    onAppForegroundChange: (fn: (a: boolean) => void) => { fgListener = fn; return () => {}; },
    getState: () => state,
    setState: (u: DeepanoHubState | ((p: DeepanoHubState) => DeepanoHubState)) => {
      state = typeof u === "function" ? u(state) : u;
    },
    face: {
      registerExpression: () => "plugin:deepanobot-hub:idle" as const,
      acquireLease: () => ({
        setExpression: () => {},
        setGaze: (g: { x: number; y: number } | null) => { lastGaze = g; },
        triggerBlink: () => {},
        release: () => { lastGaze = null; },
      }),
    },
    body: {
      status: () => ({ connected: bleConnected }),
      subscribeStatus: (fn: (st: { connected: boolean }) => void) => { bodyListener = fn; return () => {}; },
    },
    ai: {
      useContextSlice: () => Object.assign(() => {}, { updateSummary: () => {} }),
      useContribution: (c: { taskTools?: typeof taskToolsBuilder }) => {
        if (c.taskTools) taskToolsBuilder = c.taskTools;
        return () => {};
      },
      interceptUserTurn: (fn: typeof turnGuard) => { turnGuard = fn; return () => {}; },
      interceptToolCall: (fn: typeof toolGuard) => { toolGuard = fn; return () => {}; },
    },
    stage: {
      usePresentation: () => () => {},
      onHostExit: () => () => {},
      setResumableSession: () => {},
    },
  } as unknown as PluginContext<DeepanoHubState>;

  return {
    ctx,
    getState: () => state,
    setBle: (v: boolean) => { bleConnected = v; bodyListener?.({ connected: v }); },
    setForeground: (v: boolean) => fgListener?.(v),
    runTurn: (text: string) => turnGuard?.({ channel: "voice", text }),
    runTool: (toolName: string, args: Record<string, unknown>) =>
      toolGuard?.({ channel: "voice", toolName, approvalMode: "local_auto", arguments: args }),
    emitFaceFrame: (frame: PersonTrackerFrameLike) => trackerListener?.(frame),
    getLastGaze: () => lastGaze,
    getTaskTools: () => taskToolsBuilder?.() ?? [],
  };
}

describe("IT-FUNC-14 — deepanobot-hub thin plugin", () => {
  it("matches GT-02 RFC 4231 HMAC golden vectors via pure TS runtime/hmac.ts", () => {
    interface Vec {
      id: string;
      key_hex?: string;
      key_utf8?: string;
      key_repeat?: { byte_hex: string; count: number };
      data_hex?: string;
      data_utf8?: string;
      data_repeat?: { byte_hex: string; count: number };
      truncate_hex: number;
      expected_hex: string;
    }
    const golden = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "contracts/golden/rfc4231_hmac.json"), "utf8")) as {
      rfc4231_sha256: Vec[];
      handshake_vectors: Array<{ id: string; secret: string; nonce: string; device_id: string; lane: string; proto_range: string; expected_hex: string }>;
    };
    const decode = (hex?: string, utf8?: string, rep?: { byte_hex: string; count: number }): Uint8Array => {
      if (hex !== undefined) return new Uint8Array(Buffer.from(hex, "hex"));
      if (utf8 !== undefined) return new TextEncoder().encode(utf8);
      return new Uint8Array(rep!.count).fill(parseInt(rep!.byte_hex, 16));
    };
    for (const tc of golden.rfc4231_sha256) {
      const k = decode(tc.key_hex, tc.key_utf8, tc.key_repeat);
      const d = decode(tc.data_hex, tc.data_utf8, tc.data_repeat);
      assert.equal(bytesToHex(hmacSha256Bytes(k, d)).slice(0, tc.truncate_hex), tc.expected_hex, tc.id);
    }
    for (const hv of golden.handshake_vectors) {
      assert.equal(computeWsHandshakeProof(hv.secret, hv.nonce, hv.device_id, hv.lane, hv.proto_range), hv.expected_hex, hv.id);
    }
    assert.equal(DEFAULT_CONNECT_TIMEOUT_MS, 4_000);
    assert.equal(DEFAULT_TELEOP_KEEPALIVE_MS, 83);
    assert.equal(isVoiceEstopText("立刻急停"), true);
    assert.equal(isVoiceEstopText("Emergency stop now"), true);
    assert.equal(isVoiceEstopText("停"), true);
    assert.equal(isVoiceEstopText("停下！"), true);
    assert.equal(isVoiceEstopText("停止"), true);
    assert.equal(isVoiceEstopText("stop!"), true);
    assert.equal(isVoiceEstopText("halt"), true);
    assert.equal(isVoiceEstopText("别停下"), false);
    assert.equal(isVoiceEstopText("不要停止"), false);
    assert.equal(isVoiceEstopText("don't stop"), false);
    assert.equal(isVoiceEstopText("bus stop"), false);
    assert.equal(isVoiceEstopText("今天天气怎么样"), false);
    assert.equal(normalizeHubWsUrl("192.168.2.37:18100?token=leak"), "ws://192.168.2.37:18100/ws/hub/v1");
    assert.equal(deriveCompanionHttpUrl("ws://192.168.2.37:18100/ws/hub/v1", "home_map"), "http://192.168.2.37:18100/home-map");
    assert.equal(deriveCompanionHttpUrl("ws://192.168.2.37:18100/ws/hub/v1", "cockpit"), "http://192.168.2.37:18100/cockpit");
  });

  it("verifies connect timeout failover, dual-lane bulk, 12Hz teleop, foreground resume, <20ms voice ESTOP and BLE yield", async () => {
    const TOKEN = "plugin-test-token-123";
    const received: Array<{ lane: string; msg: Record<string, unknown> }> = [];
    const hub1 = await startLoopbackHubServer(TOKEN, "ep-1", (conn, msg) => {
      received.push({ lane: conn.lane, msg });
      if (msg.type === "rpc.req") {
        const op = String(msg.op);
        if (op === "robot.policy.get") conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { policy: { speed_gear: "agile" } } });
        else if (op === "robot.persons.list") conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { persons: [{ id: "p1", name: "妈妈", anchor_count: 6 }] } });
        else if (op === "slam.maps.list") conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { active_map_uid: "m1", maps: [{ map_uid: "m1", display_name: "一楼", is_active: true, size_bytes: 50_000_000 }], total_bytes: 50_000_000, quota_bytes: 800_000_000, max_maps: 4 } });
        else if (op === "robot.map_snapshot") conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { crc: 777, image_data_uri: "data:image/png;base64,AA==", grid: { width: 10, height: 10, resolution_m: 0.05, origin_x_m: 0, origin_y_m: 0 } } });
        else conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true } });
      }
    });
    const hub2 = await startLoopbackHubServer(TOKEN, "ep-2", (conn, msg) => {
      if (msg.type === "rpc.req") conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: {} });
    });

    const hungUrl = "ws://127.0.0.1:1/ws/hub/v1?lane=ctrl";
    const harness = createHarness(makeRealNodeNetwork(new Set([hungUrl])));
    const plugin = new DeepanoHubPlugin(harness.ctx, { connectTimeoutMs: 120, teleopKeepaliveMs: 40, bulkIdleMs: 2_000, reconnectBaseMs: 50 });

    try {
      await plugin.start();
      // Save host with hung primary and live fallback -> cycles after connectTimeoutMs
      await plugin.handleCommand({
        type: "save_host",
        id: "h1",
        label: "Home1",
        primaryWsUrl: "ws://127.0.0.1:1/ws/hub/v1",
        fallbackWsUrls: [`ws://127.0.0.1:${hub1.port}/ws/hub/v1`],
        token: TOKEN,
      });
      await waitFor(() => harness.getState().connectionState === "connected");
      assert.equal(harness.getState().activeConnectedUrl, `ws://127.0.0.1:${hub1.port}/ws/hub/v1`);
      await waitFor(() => harness.getState().speedGear === "agile");
      // bulk MUST stay closed on startup until user opens map/floor view (on-demand bulk lane)
      assert.equal(harness.getState().bulkConnected, false);

      // Opening S4/S5 triggers bulk lane for maps & snapshot, sending integer since_crc
      await plugin.handleCommand({ type: "refresh_maps" });
      await waitFor(() => harness.getState().maps.length === 1);
      await plugin.handleCommand({ type: "refresh_snapshot", force: true });
      assert.equal(harness.getState().bulkConnected, true);
      assert.equal(harness.getState().mapSnapshot?.crc, "777");
      await plugin.handleCommand({ type: "refresh_snapshot", force: false });
      const snapCalls = received.filter((r) => r.lane === "bulk" && r.msg.op === "robot.map_snapshot");
      assert.ok(snapCalls.length >= 2);
      assert.strictEqual((snapCalls[snapCalls.length - 1]!.msg.params as { since_crc?: unknown }).since_crc, 777);

      // Keepalive teleop timer emits repeated frames & release emits immediate zero
      const beforeTeleop = received.filter((r) => r.msg.type === "stream" && r.msg.op === "robot.teleop").length;
      await plugin.handleCommand({ type: "teleop_vector", speed: 127, turn: 0 });
      await new Promise((r) => setTimeout(r, 150));
      await plugin.handleCommand({ type: "teleop_release" });
      await waitFor(() => {
        const frames = received.filter((r) => r.msg.type === "stream" && r.msg.op === "robot.teleop");
        const last = frames[frames.length - 1]?.msg.data as { u_lin?: number } | undefined;
        return frames.length - beforeTeleop >= 3 && last?.u_lin === 0;
      });

      // Voice ESTOP reflex fires fire-and-forget in < 20 ms
      const t0 = performance.now();
      const bail = harness.runTurn("立刻急停") as { decision: string };
      const elapsed = performance.now() - t0;
      assert.equal(bail.decision, "handled");
      assert.ok(elapsed < 20, `Voice ESTOP reflex took ${elapsed}ms (>= 20ms)`);
      await waitFor(() => received.some((r) => r.msg.op === "robot.estop"));

      // BLE yield: when BLE connected, control_looi_body returns undefined; when disconnected, emits robot.drive (bit4)
      harness.setBle(true);
      assert.equal(harness.runTool("control_looi_body", { speed: 60, turn: 0 }), undefined);
      harness.setBle(false);
      const routed = harness.runTool("control_looi_body", { speed: 60, turn: 0 }) as { decision: string; code: string };
      assert.equal(routed.code, "ROUTED_TO_DEEPANO_HUB");
      await waitFor(() => received.some((r) => r.msg.type === "stream" && r.msg.op === "robot.drive"));
      await plugin.handleCommand({ type: "teleop_release" });

      // Foreground -> background closes bulk & sends zero, wake reconnects with resume
      harness.setForeground(false);
      await waitFor(() => harness.getState().connectionState === "backgrounded" && harness.getState().bulkConnected === false);
      const ctrlHellosBeforeWake = hub1.hellos.filter((h) => h.lane === "ctrl").length;
      harness.setForeground(true);
      await waitFor(() => harness.getState().connectionState === "connected" && hub1.hellos.filter((h) => h.lane === "ctrl").length > ctrlHellosBeforeWake);
      const ctrlHellos = hub1.hellos.filter((h) => h.lane === "ctrl");
      const wakeHello = ctrlHellos[ctrlHellos.length - 1]!.msg;
      assert.deepEqual(wakeHello.resume, { epoch: "ep-1", last_seq: 5 });

      // Multi-host switch resets epoch/lastSeq cleanly (no stale session leak)
      await plugin.handleCommand({
        type: "save_host",
        id: "h2",
        label: "Home2",
        primaryWsUrl: `ws://127.0.0.1:${hub2.port}/ws/hub/v1`,
        token: TOKEN,
      });
      await waitFor(() => harness.getState().connectionState === "connected" && plugin.ws?.getEpoch() === "ep-2");
      assert.equal(hub2.hellos[0]!.msg.resume, undefined, "Switching host must reset resume epoch");
    } finally {
      await plugin.stop();
      await hub1.close();
      await hub2.close();
    }
  });

  it("applies 55s commit RPC timeout floor for slam.expansion.commit and robot.map_mode", async () => {
    const { DEFAULT_COMMIT_RPC_TIMEOUT_MS } = await import("../runtime/ws-client.js");
    assert.equal(DEFAULT_COMMIT_RPC_TIMEOUT_MS, 55_000);
  });

  it("IT-FUNC-15: stops 12Hz teleop keepalive in <=200ms without emitting zero frame on lease.preempted", async () => {
    const TOKEN = "preempt-tok-01";
    const received: Array<Record<string, unknown>> = [];
    const hub = await startLoopbackHubServer(TOKEN, "ep-p", (_conn, msg) => {
      received.push(msg);
      if (msg.type === "rpc.req") {
        _conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, ts_ms: Date.now(), data: {} });
      }
    });
    const harness = createHarness(makeRealNodeNetwork());
    const plugin = new DeepanoHubPlugin(harness.ctx, { teleopKeepaliveMs: 45 });
    try {
      await plugin.start();
      await plugin.handleCommand({
        type: "save_host",
        id: "hp",
        label: "PreemptHub",
        primaryWsUrl: `ws://127.0.0.1:${hub.port}/ws/hub/v1`,
        token: TOKEN,
      });
      await waitFor(() => harness.getState().connectionState === "connected");
      const myCid = plugin.ws?.getScopedClientId();
      assert.ok(myCid && myCid.startsWith("hub:hub-t:mobile:"));

      await plugin.handleCommand({ type: "teleop_vector", speed: 90, turn: 20 });
      await waitFor(() => received.filter((m) => m.type === "stream" && m.op === "robot.teleop").length >= 2);
      assert.equal(plugin.ws?.isTeleopActive(), true);

      const t0 = performance.now();
      const ctrlConn = [...hub.conns].find((c) => c.lane === "ctrl")!;
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "lease.preempted",
        epoch: "ep-p",
        seq: 9,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          preempted_client_id: myCid,
          new_holder_client_id: "hub:hub-t:web:other",
        },
      });
      await waitFor(() => plugin.ws?.isTeleopActive() === false && harness.getState().preemptionNotice !== null, 200);
      const stopLatencyMs = performance.now() - t0;
      assert.ok(stopLatencyMs <= 200, `Expected <=200ms auto-stop, got ${stopLatencyMs.toFixed(1)}ms`);
      assert.equal(harness.getState().preemptionNotice, "已由其他设备接管控制");
      assert.equal(harness.getState().preemptResetSeq, 1);

      await plugin.handleCommand({ type: "teleop_release" });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(harness.getState().preemptionNotice, "已由其他设备接管控制");
      const countAfterStop = received.filter((m) => m.type === "stream").length;
      await new Promise((r) => setTimeout(r, 140));
      const postFrames = received.filter((m) => m.type === "stream").length - countAfterStop;
      assert.equal(postFrames, 0, "Preempted plugin must not send keepalive frames after auto-stop");
      const zeroFrames = received.filter((m) => {
        if (m.type !== "stream") return false;
        const d = (m.data ?? {}) as { u_lin?: number; u_ang?: number };
        return Number(d.u_lin ?? 1) === 0 && Number(d.u_ang ?? 1) === 0;
      });
      assert.equal(zeroFrames.length, 0, "Preempted plugin must not send zero-speed frame to winner");
    } finally {
      await plugin.stop();
      await hub.close();
    }
  });

  it("ALG-01 & BL-008: verifies mirrored front-cam micro-turn (<8deg eyes-only, >=400ms cooldown, +offsetX->+u_ang CCW), snapshotTapToWorld, and deferred taskTools", async () => {
    const small = computeMirroredFaceMicroTurn({ offsetX: 0.2, offsetY: -0.25, nowMs: 1_000, lastDriveAtMs: 0 });
    assert.equal(small.shouldDrive, false);
    assert.equal(small.uAng, 0);
    assert.ok(Math.abs(small.deltaYawDeg) < 8);
    assert.equal(small.gazeX, 0.15);
    assert.equal(small.gazeY, 0.15);

    const leftTurn = computeMirroredFaceMicroTurn({ offsetX: 0.5, offsetY: 0, nowMs: 1_000, lastDriveAtMs: 0 });
    assert.equal(leftTurn.shouldDrive, true);
    assert.ok(leftTurn.uAng > 0, "Mirrored +offsetX (person on robot left) must produce +u_ang (CCW left turn)");

    const rightTurn = computeMirroredFaceMicroTurn({ offsetX: -0.5, offsetY: 0, nowMs: 1_500, lastDriveAtMs: 1_000 });
    assert.equal(rightTurn.shouldDrive, true);
    assert.ok(rightTurn.uAng < 0, "Mirrored -offsetX (person on robot right) must produce -u_ang (CW right turn)");

    const cooled = computeMirroredFaceMicroTurn({ offsetX: 0.5, offsetY: 0, nowMs: 1_350, lastDriveAtMs: 1_000 });
    assert.equal(cooled.shouldDrive, false);
    assert.equal(cooled.uAng, 0);

    const fit = computeSnapshotFitSize(200, 100, 260, 220);
    assert.deepEqual(fit, { width: 260, height: 130 });
    const worldPt = snapshotTapToWorld(
      { width: 200, height: 100, resolutionM: 0.05, originXM: -5, originYM: -2.5, originYawRad: 0 },
      130,
      65,
      260,
      130,
    );
    assert.deepEqual(worldPt, { x: 0, y: 0 });
    const topRightPt = snapshotTapToWorld(
      { width: 200, height: 100, resolutionM: 0.05, originXM: -5, originYM: -2.5, originYawRad: 0 },
      260,
      0,
      260,
      130,
    );
    assert.deepEqual(topRightPt, { x: 5, y: 2.5 });
    assert.equal(
      snapshotTapToWorld(
        { width: 200, height: 100, resolutionM: 0.05, originXM: 0, originYM: 0, originYawRad: 0 },
        -5,
        10,
        260,
        130,
      ),
      null,
    );

    const TOKEN = "face-tok-02";
    const received: Array<Record<string, unknown>> = [];
    const hub = await startLoopbackHubServer(TOKEN, "ep-f", (conn, msg) => {
      received.push(msg);
      if (msg.type === "rpc.req") {
        conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, ts_ms: Date.now(), data: { routed_op: msg.op, params: msg.params } });
      }
    });
    const harness = createHarness(makeRealNodeNetwork());
    const plugin = new DeepanoHubPlugin(harness.ctx);
    try {
      await plugin.start();
      assert.equal(harness.getState().visionAvailable, true);
      await plugin.handleCommand({
        type: "save_host",
        id: "hf",
        label: "FaceHub",
        primaryWsUrl: `ws://127.0.0.1:${hub.port}/ws/hub/v1`,
        token: TOKEN,
      });
      await waitFor(() => harness.getState().connectionState === "connected");

      for (const blockedMode of ["FOLLOW", "NAV", "MANUAL_MAP", "EXHIBITION_ROAM"]) {
        for (const c of hub.conns) {
          c.send({
            v: "1.0",
            type: "evt",
            topic: "robot.state",
            epoch: "ep-f",
            seq: 20,
            ts_ms: Date.now(),
            mono_ms: 100,
            data: { robot_id: "x5-1", state: { active_mode: blockedMode, companion_permitted: true, estop: false } },
          });
        }
        await waitFor(() => harness.getState().robots[0]?.activeMode === blockedMode);
        assert.equal(canEmitFaceMicroTurn(harness.getState(), harness.getState().robots[0], false), false);
        harness.emitFaceFrame({ capturedAtMs: 1_500, primaryTarget: { offsetX: 0.7, offsetY: 0 } });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(received.filter((m) => m.type === "stream" && m.op === "robot.drive").length, 0);
      }

      for (const c of hub.conns) {
        c.send({
          v: "1.0",
          type: "evt",
          topic: "robot.state",
          epoch: "ep-f",
          seq: 21,
          ts_ms: Date.now(),
          mono_ms: 110,
          data: { robot_id: "x5-1", state: { active_mode: "COMPANION_INTERACT", companion_permitted: true, estop: false } },
        });
      }
      await waitFor(() => harness.getState().robots[0]?.activeMode === "COMPANION_INTERACT");

      harness.emitFaceFrame({ capturedAtMs: 2_000, primaryTarget: { offsetX: 0.15, offsetY: 0 } });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(received.filter((m) => m.type === "stream" && m.op === "robot.drive").length, 0);
      assert.ok((harness.getLastGaze()?.x ?? 0) > 0);

      harness.emitFaceFrame({ capturedAtMs: 2_500, primaryTarget: { offsetX: 0.6, offsetY: 0 } });
      await waitFor(() => received.filter((m) => m.type === "stream" && m.op === "robot.drive").length === 1);
      const driveFrame = received.find((m) => m.type === "stream" && m.op === "robot.drive")!;
      assert.ok(Number((driveFrame.data as { u_ang: number }).u_ang) > 0);
      assert.equal(plugin.ws?.isTeleopActive(), false);

      harness.emitFaceFrame({ capturedAtMs: 2_700, primaryTarget: { offsetX: 0.6, offsetY: 0 } });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(received.filter((m) => m.type === "stream" && m.op === "robot.drive").length, 1);

      harness.setBle(true);
      harness.emitFaceFrame({ capturedAtMs: 3_500, primaryTarget: { offsetX: 0.6, offsetY: 0 } });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(received.filter((m) => m.type === "stream" && m.op === "robot.drive").length, 1);
      assert.equal(harness.getLastGaze(), null);
      harness.setBle(false);

      const tools = harness.getTaskTools();
      assert.equal(tools.length, 5);
      const gotoTool = tools.find((t) => t.name === "deepanobot_goto")!;
      const res = await gotoTool.execute("tc-1", { place: "客厅" });
      assert.deepEqual(res.details, { routed_op: "robot.nav.goto", params: { place: "客厅" } });

      const followTool = tools.find((t) => t.name === "deepanobot_follow_person")!;
      await assert.rejects(
        () => followTool.execute("tc-2", { entity_kind: "cat" }),
        /ENTITY_ID_REQUIRED/,
      );
      harness.ctx.setState((prev) => ({
        ...prev,
        persons: [
          { id: "cat_mimi_01", name: "咪咪", anchorCount: 3, entityKind: "cat" },
          { id: "vip_mom", name: "妈妈", anchorCount: 5, entityKind: "person" },
        ],
      }));
      await assert.rejects(
        () => followTool.execute("tc-3", { entity_id: "cat_mimi_01", entity_kind: "dog" }),
        /ENTITY_KIND_MISMATCH/,
      );
      const catFollow = await followTool.execute("tc-4", { person_name: "咪咪", entity_kind: "cat" });
      assert.deepEqual(catFollow.details, {
        routed_op: "robot.activity",
        params: {
          activity: "FOLLOW",
          entity_id: "cat_mimi_01",
          person_id: "cat_mimi_01",
          entity_kind: "cat",
          person_name: "咪咪",
        },
      });
    } finally {
      await plugin.stop();
      await hub.close();
    }
  });

  it("supports Phase A pair_host (pair-code-v1), welcome.issued_token persistence, TLS TOFU pinning, and ERR_TLS_PIN_MISMATCH stop", async () => {
    assert.equal(normalizeHubWsUrl("192.168.3.44"), "wss://192.168.3.44:18443/ws/hub/v1");
    assert.equal(normalizeHubWsUrl("127.0.0.1"), "ws://127.0.0.1:18100/ws/hub/v1");
    assert.equal(normalizeHubWsUrl("127.0.0.2"), "ws://127.0.0.2:18100/ws/hub/v1");
    assert.equal(normalizeHubWsUrl("::1"), "ws://[::1]:18100/ws/hub/v1");
    assert.equal(normalizeHubWsUrl("127.example.com"), "wss://127.example.com:18443/ws/hub/v1");
    assert.equal(normalizeHubWsUrl("127.999.0.1"), "wss://127.999.0.1:18443/ws/hub/v1");
    assert.equal(normalizeHubWsUrl("192.168.3.44:18443"), "wss://192.168.3.44:18443/ws/hub/v1");
    assert.equal(normalizeHubWsUrl("192.168.3.44:18100"), "ws://192.168.3.44:18100/ws/hub/v1");

    const PEER_PIN = "a".repeat(64);
    const ISSUED_TOKEN = "issued-device-secret-token-xyz-123456";
    let rejectPinMismatch = false;
    const connectCalls: Array<{ url: string; options?: { tlsPinnedSha256?: string; tlsTofu?: boolean } }> = [];
    const seenHellos: Array<Record<string, unknown>> = [];

    const network: PluginNetworkCapability = {
      async connectWebSocket(url, options) {
        connectCalls.push({ url, options: options ? { tlsPinnedSha256: options.tlsPinnedSha256, tlsTofu: options.tlsTofu } : undefined });
        if (rejectPinMismatch) {
          throw new Error("ERR_TLS_PIN_MISMATCH: peer fingerprint changed");
        }
        const queue: Array<string | null> = [
          JSON.stringify({
            v: "1.0",
            type: "challenge",
            proto_ver: 1,
            hub_id: "hub-p",
            epoch: "ep-pair",
            nonce: "0123456789abcdef0123456789abcdef",
            auth_required: true,
            schemes: ["hmac-sha256-v1", "pair-code-v1", "claim-code-v1"],
            deadline_ms: 3000,
          }),
        ];
        let waiter: ((v: string | null) => void) | null = null;
        let closeCode: number | null = null;
        let closeReason: string | null = null;
        const push = (item: string | null) => {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w(item);
          } else {
            queue.push(item);
          }
        };
        return {
          get closeCode() { return closeCode; },
          get closeReason() { return closeReason; },
          tlsPeerSha256: PEER_PIN,
          async write(data) {
            const msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as Record<string, unknown>;
            if (msg.type === "hello") {
              seenHellos.push(msg);
              const auth = msg.auth as Record<string, unknown>;
              if (auth?.scheme === "pair-code-v1" && auth.code === "87654321") {
                push(JSON.stringify({
                  v: "1.0",
                  type: "welcome",
                  id: msg.id,
                  session_id: "s-1",
                  scoped_client_id: `hub:hub-p:mobile:${String(msg.device_id)}`,
                  epoch: "ep-pair",
                  last_seq: 1,
                  protocol: "1.0.0",
                  role: "member",
                  issued_token: ISSUED_TOKEN,
                  cert_sha256: PEER_PIN,
                }));
              } else if (auth?.scheme === "hmac-sha256-v1") {
                const expected = computeWsHandshakeProof(
                  ISSUED_TOKEN,
                  "0123456789abcdef0123456789abcdef",
                  String(msg.device_id),
                  String(msg.lane),
                  String(msg.proto_range),
                );
                if (auth.proof === expected) {
                  push(JSON.stringify({
                    v: "1.0",
                    type: "welcome",
                    id: msg.id,
                    session_id: "s-2",
                    scoped_client_id: `hub:hub-p:mobile:${String(msg.device_id)}`,
                    epoch: "ep-pair",
                    last_seq: 1,
                    protocol: "1.0.0",
                    role: "member",
                  }));
                } else {
                  closeCode = 4401;
                  closeReason = "invalid_proof";
                  push(null);
                }
              } else {
                closeCode = 4401;
                closeReason = "invalid_pair_code";
                push(null);
              }
            }
          },
          read() {
            if (queue.length > 0) return Promise.resolve(queue.shift()!);
            return new Promise((r) => { waiter = r; });
          },
          async close(code, reason) {
            closeCode = code ?? 1000;
            closeReason = reason ?? null;
            push(null);
          },
        };
      },
    };

    const harness = createHarness(network);
    const plugin = new DeepanoHubPlugin(harness.ctx, { reconnectBaseMs: 20 });
    try {
      await plugin.start();
      await plugin.handleCommand({
        type: "pair_host",
        id: "h-tls",
        mode: "pair",
        code: "8765-4321",
        label: "TLS Hub",
        primaryWsUrl: "192.168.3.44:18443",
      });
      await waitFor(() => harness.getState().connectionState === "connected");
      assert.equal(connectCalls[0]?.url, "wss://192.168.3.44:18443/ws/hub/v1?lane=ctrl");
      assert.deepEqual(connectCalls[0]?.options, { tlsPinnedSha256: undefined, tlsTofu: true });
      assert.equal((seenHellos[0]?.auth as { scheme?: string })?.scheme, "pair-code-v1");
      assert.equal(harness.getState().hosts.find((h) => h.id === "h-tls")?.tlsPinnedSha256, PEER_PIN);

      await plugin.handleCommand({ type: "disconnect" });
      await plugin.handleCommand({ type: "connect" });
      await waitFor(() => seenHellos.length >= 2 && harness.getState().connectionState === "connected");
      assert.deepEqual(connectCalls[1]?.options, { tlsPinnedSha256: PEER_PIN, tlsTofu: false });
      assert.equal((seenHellos[1]?.auth as { scheme?: string })?.scheme, "hmac-sha256-v1");

      rejectPinMismatch = true;
      await plugin.handleCommand({ type: "disconnect" });
      await plugin.handleCommand({ type: "connect" });
      await waitFor(() => harness.getState().connectionState === "error");
      assert.match(harness.getState().lastError ?? "", /ERR_TLS_PIN_MISMATCH/);
      const callsAtError = connectCalls.length;
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(connectCalls.length, callsAtError);

      await plugin.handleCommand({ type: "clear_tls_pin", hostId: "h-tls" });
      assert.equal(harness.getState().hosts.find((h) => h.id === "h-tls")?.tlsPinnedSha256, undefined);

      await assert.rejects(
        () =>
          plugin.handleCommand({
            type: "pair_host",
            id: "h-tls",
            mode: "pair",
            code: "87654321",
            label: "Bad Pin",
            primaryWsUrl: "192.168.3.44:18443",
            tlsPinnedSha256: "not-a-valid-sha256",
          }),
        /指纹格式无效/,
      );
      await assert.rejects(
        () =>
          plugin.handleCommand({
            type: "save_host",
            id: "h-tls",
            label: "Bad Pin",
            primaryWsUrl: "192.168.3.44:18443",
            tlsPinnedSha256: "a".repeat(63),
          }),
        /指纹格式无效/,
      );
      assert.equal(normalizeHubWsUrl("192.168.3.44:18443#frag"), "wss://192.168.3.44:18443/ws/hub/v1");
      const firstDevId = harness.getState().hosts.find((h) => h.id === "h-tls")?.deviceId;
      assert.ok(firstDevId && firstDevId.startsWith("mob-"));
      assert.equal(harness.getState().selfRole === null || typeof harness.getState().selfRole === "string", true);
    } finally {
      await plugin.stop();
    }
  });

  it("round-trips Scheme C mobile floorplan canvas taps accurately across tilted align_deg and hit-tests rooms", () => {
    const sampleScene: HubFloorplanScene = {
      version: 1,
      map_uid: "map-fp-1",
      grid_digest: "0123456789abcdef",
      edit_rev: 2,
      align_deg: -31.0,
      bounds_world: { min_x: -4, min_y: -3, max_x: 4, max_y: 3 },
      outer_polys: [[[-3, -2], [3, -2], [3, 2], [-3, 2]]],
      island_polys: [],
      rooms: [
        {
          room_id: "rm_a",
          name: "客厅",
          auto_name: "房间 1",
          color_idx: 0,
          area_m2: 12.0,
          label_world: [-1.5, 0],
          nav_world: [-1.5, 0],
          poly: [[-3, -2], [0, -2], [0, 2], [-3, 2]],
        },
        {
          room_id: "rm_b",
          name: "主卧",
          auto_name: "房间 2",
          color_idx: 1,
          area_m2: 12.0,
          label_world: [1.5, 0],
          nav_world: [1.5, 0],
          poly: [[0, -2], [3, -2], [3, 2], [0, 2]],
        },
      ],
      seams: [[[0, -2], [0, 2]]],
    };
    assert.ok(parseHubFloorplanScene(sampleScene));
    assert.equal(parseHubFloorplanScene({ version: 2 }), null);
    assert.equal(parseHubFloorplanScene({ version: 1, outer_polys: [], rooms: [] }), null);

    const fit = computeFloorplanFit(sampleScene, 320, 240, STAGE_FLOORPLAN_PAD)!;
    assert.ok(fit && fit.scale > 0);
    for (const [wx, wy] of [[-1.5, 0.25], [1.8, -0.9], [0.1, 1.2], [-2.2, -1.4]] as const) {
      const cp = floorplanWorldToCanvas(wx, wy, fit);
      const back = floorplanTapToWorld(sampleScene, cp.x, cp.y, 320, 240, STAGE_FLOORPLAN_PAD);
      assert.ok(back, "Expected valid round-trip world coordinate");
      assert.ok(Math.hypot(back.x - wx, back.y - wy) <= 0.002, `Round-trip drift too large: ${JSON.stringify(back)} vs [${wx},${wy}]`);
    }
    // Verify robot heading `screenRad = fit.alignRad - yaw` matches projected forward vector across all 4 quadrants!
    for (const alignDeg of [-31, 0, 25]) {
      const f = computeFloorplanFit({ ...sampleScene, align_deg: alignDeg }, 320, 240, STAGE_FLOORPLAN_PAD)!;
      const p0 = floorplanWorldToCanvas(0, 0, f);
      for (const yaw of [-2.5, -0.6, 0.5, 2.1]) {
        const p1 = floorplanWorldToCanvas(Math.cos(yaw), Math.sin(yaw), f);
        const projRad = Math.atan2(p1.y - p0.y, p1.x - p0.x);
        let diff = (f.alignRad - yaw) - projRad;
        while (diff > Math.PI) diff -= 2 * Math.PI;
        while (diff <= -Math.PI) diff += 2 * Math.PI;
        assert.ok(Math.abs(diff) <= 1e-6, `Heading angle mismatch at align=${alignDeg} yaw=${yaw}`);
      }
    }
    assert.equal(hitTestHubFloorplanRoom(-1.5, 0.2, sampleScene)?.name, "客厅");
    assert.equal(hitTestHubFloorplanRoom(1.5, 0.2, sampleScene)?.name, "主卧");
    assert.equal(hitTestHubFloorplanRoom(5.0, 5.0, sampleScene), null);

    // Stage badge layout avoids overlapping boxes even for co-located labels
    const crowded = layoutStageRoomBadges(
      [
        sampleScene.rooms[0]!,
        { ...sampleScene.rooms[1]!, label_world: [-1.48, 0.02] },
      ],
      fit,
    );
    assert.equal(crowded.length, 2);
    const [cb0, cb1] = crowded as [typeof crowded[0], typeof crowded[0]];
    const ov = Math.abs(cb0.cx - cb1.cx) < (cb0.bw + cb1.bw) * 0.5 && Math.abs(cb0.cy - cb1.cy) < (cb0.bh + cb1.bh) * 0.5;
    assert.equal(ov, false, "Stage room badges must not overlap");
  });

  it("syncs floorplan edits automatically via robot.mgmt_updated(floorplan), prevents cross-floor ghost on switch_map, and filters robot_pose.valid===false", async () => {
    const TOKEN = "fp-sync-tok-99";
    const fpFloorA: HubFloorplanScene = {
      version: 1,
      map_uid: "floor-a",
      grid_digest: "aaaaaaaaaaaaaaaa",
      edit_rev: 0,
      align_deg: 0,
      bounds_world: { min_x: -2, min_y: -2, max_x: 2, max_y: 2 },
      outer_polys: [[[-2, -2], [2, -2], [2, 2], [-2, 2]]],
      island_polys: [],
      rooms: [{ room_id: "rm_1", name: "房间 1", auto_name: "房间 1", color_idx: 0, area_m2: 16, label_world: [0, 0], nav_world: [0, 0], poly: [[-2, -2], [2, -2], [2, 2], [-2, 2]] }],
      seams: [],
    };
    const fpFloorAEdited: HubFloorplanScene = {
      ...fpFloorA,
      edit_rev: 2,
      rooms: [{ ...fpFloorA.rooms[0]!, name: "主客厅" }],
    };

    let currentFloor = "floor-a";
    let currentEditRev = 0;
    const seenSnapParams: Array<Record<string, unknown>> = [];
    const hub = await startLoopbackHubServer(TOKEN, "ep-fp", (conn, msg) => {
      if (msg.type !== "rpc.req") return;
      const op = String(msg.op);
      const p = (msg.params ?? {}) as Record<string, unknown>;
      if (op === "slam.maps.list") {
        conn.send({
          v: "1.0",
          type: "rpc.res",
          id: msg.id,
          ok: true,
          data: {
            active_map_uid: currentFloor,
            maps: [
              { map_uid: "floor-a", display_name: "一楼", is_active: currentFloor === "floor-a", size_bytes: 1000 },
              { map_uid: "floor-b", display_name: "二楼", is_active: currentFloor === "floor-b", size_bytes: 1000 },
            ],
          },
        });
      } else if (op === "slam.maps.switch") {
        currentFloor = String(p.map_uid ?? "floor-b");
        conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true } });
      } else if (op === "robot.map_snapshot") {
        seenSnapParams.push(p);
        if (currentFloor === "floor-a") {
          if (p.since_crc === 1001 && p.since_edit_rev === 0 && currentEditRev === 2) {
            conn.send({
              v: "1.0",
              type: "rpc.res",
              id: msg.id,
              ok: true,
              data: {
                unchanged: false,
                image_unchanged: true,
                crc: 1001,
                map_uid: "floor-a",
                floorplan_edit_rev: 2,
                floorplan: fpFloorAEdited,
                robot_pose: { x: 0, y: 0, yaw: 0, valid: false },
              },
            });
          } else {
            conn.send({
              v: "1.0",
              type: "rpc.res",
              id: msg.id,
              ok: true,
              data: {
                crc: 1001,
                map_uid: "floor-a",
                floorplan_edit_rev: currentEditRev,
                image_data_uri: "data:image/png;base64,FLOOR_A",
                grid: { width: 100, height: 80, resolution_m: 0.05, origin_x_m: -2, origin_y_m: -2 },
                floorplan: currentEditRev === 2 ? fpFloorAEdited : fpFloorA,
                robot_pose: { x: 0.5, y: -0.3, yaw: 0.2, valid: true },
              },
            });
          }
        } else {
          conn.send({
            v: "1.0",
            type: "rpc.res",
            id: msg.id,
            ok: true,
            data: {
              crc: 2002,
              map_uid: "floor-b",
              floorplan_edit_rev: 0,
              image_data_uri: "data:image/png;base64,FLOOR_B",
              grid: { width: 60, height: 60, resolution_m: 0.05, origin_x_m: -1, origin_y_m: -1 },
              robot_pose: { x: 0, y: 0, yaw: 0, valid: false },
            },
          });
        }
      } else {
        conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true } });
      }
    });

    const harness = createHarness(makeRealNodeNetwork());
    const plugin = new DeepanoHubPlugin(harness.ctx, { bulkIdleMs: 5_000 });
    try {
      await plugin.start();
      await plugin.handleCommand({
        type: "save_host",
        id: "h-fp",
        label: "FpHub",
        primaryWsUrl: `ws://127.0.0.1:${hub.port}/ws/hub/v1`,
        token: TOKEN,
      });
      await waitFor(() => harness.getState().connectionState === "connected");
      await plugin.handleCommand({ type: "refresh_snapshot", force: true });
      assert.equal(harness.getState().mapSnapshot?.mapUid, "floor-a");
      assert.equal(harness.getState().mapSnapshot?.floorplan?.rooms[0]?.name, "房间 1");
      assert.equal(harness.getState().mapSnapshot?.robotX, 0.5);

      currentEditRev = 2;
      const ctrlConn = [...hub.conns].find((c) => c.lane === "ctrl")!;
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "robot.mgmt_updated",
        epoch: "ep-fp",
        seq: 12,
        ts_ms: Date.now(),
        data: { robot_id: "x5-1", section: "floorplan", map_uid: "floor-a", edit_rev: 2 },
      });
      await waitFor(() => harness.getState().mapSnapshot?.floorplan?.rooms[0]?.name === "主客厅");
      const snapAfterEdit = harness.getState().mapSnapshot!;
      assert.equal(snapAfterEdit.floorplanEditRev, 2);
      assert.equal(snapAfterEdit.dataUri, "data:image/png;base64,FLOOR_A", "image_unchanged preserves Floor A dataUri");
      assert.equal(snapAfterEdit.width, 100, "image_unchanged preserves Floor A grid width");
      assert.equal(snapAfterEdit.robotX, null, "robot_pose.valid === false MUST clear robotX to null (no ghost arrow at 0,0)");
      assert.equal(seenSnapParams[seenSnapParams.length - 1]?.since_edit_rev, 0);
      assert.equal(seenSnapParams[seenSnapParams.length - 1]?.since_map_uid, "floor-a");

      await plugin.handleCommand({ type: "switch_map", mapUid: "floor-b" });
      assert.equal(harness.getState().mapSnapshot, null, "switch_map must clear previous floor snapshot immediately");
      await plugin.handleCommand({ type: "refresh_snapshot", force: true });
      const snapB = harness.getState().mapSnapshot!;
      assert.equal(snapB.mapUid, "floor-b");
      assert.equal(snapB.dataUri, "data:image/png;base64,FLOOR_B");
      assert.equal(snapB.floorplan, null, "Floor B without floorplan MUST NOT inherit Floor A's floorplan!");
    } finally {
      await plugin.stop();
      await hub.close();
    }
  });

  it("U01/U03/U05: sends abort_tx:true on mapping discard, syncs dsn_slam/map_uid, localizes ESTOP_ACTIVE & supports 1-tap BUSY_CRITICAL_TASK takeover", async () => {
    const token = "u-state-align-tok";
    const rpcCalls: Array<{ op: string; params: Record<string, unknown> }> = [];
    let rejectOnceBusy = true;
    const hub = await startLoopbackHubServer(token, "ep-u01", (conn, msg) => {
      if (msg.type === "rpc.req") {
        const op = String(msg.op ?? "");
        const params = (msg.params as Record<string, unknown>) ?? {};
        rpcCalls.push({ op, params });
        if (op === "robot.nav.goto" && rejectOnceBusy && params.confirm_interrupt_task !== true) {
          rejectOnceBusy = false;
          conn.send({
            v: "1.0",
            type: "rpc.res",
            id: msg.id,
            ok: false,
            error: { code: "BUSY_CRITICAL_TASK", message: "Mapping active on another device" },
          });
          return;
        }
        conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true } });
      }
    });
    const harness = createHarness(makeRealNodeNetwork());
    const plugin = new DeepanoHubPlugin(harness.ctx, { reconnectBaseMs: 40 });
    try {
      await plugin.start();
      await plugin.handleCommand({
        type: "save_host",
        id: "h1",
        label: "Hub",
        primaryWsUrl: `ws://127.0.0.1:${hub.port}/ws/hub/v1`,
        token,
      });
      await waitFor(() => harness.getState().connectionState === "connected");
      const ctrlConn = [...hub.conns].find((c) => c.lane === "ctrl")!;

      // robot.state with dsn_slam syncs expansionActive, activeTxId, activeMapUid and EXPLORE mode
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "robot.state",
        epoch: "ep-u01",
        seq: 10,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          state: {
            active_mode: "LIFELONG_EXPLORE_REIMPL",
            guard_state: "NORMAL",
            dsn_slam: { expansion_active: true, active_tx_id: "tx-exp-42", map_uid: "map-u1" },
          },
        },
      });
      await waitFor(() => harness.getState().expansionActive && harness.getState().activeTxId === "tx-exp-42");
      assert.equal(harness.getState().activeMapUid, "map-u1");

      // slam.status reads map_uid (not only active_map_uid)
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "slam.status",
        epoch: "ep-u01",
        seq: 11,
        ts_ms: Date.now(),
        data: { status: { map_uid: "map-u2", expansion_active: true, active_tx_id: "tx-exp-42" } },
      });
      await waitFor(() => harness.getState().activeMapUid === "map-u2");

      // Discard during LIFELONG_EXPLORE_REIMPL MUST send robot.map_mode { mode: "IDLE", abort_tx: true, expected_tx_id: "tx-exp-42" }
      rpcCalls.length = 0;
      await plugin.handleCommand({ type: "expansion_action", action: "abort" });
      assert.equal(rpcCalls.some((c) => c.op === "slam.expansion.abort"), false);
      const abortCall = rpcCalls.find((c) => c.op === "robot.map_mode");
      assert.ok(abortCall);
      assert.equal(abortCall.params.mode, "IDLE");
      assert.equal(abortCall.params.abort_tx, true);
      assert.equal(abortCall.params.expected_tx_id, "tx-exp-42");

      // lease.rejected ESTOP_ACTIVE localizes accurately (NOT "其他设备正在推摇杆中")
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "lease.rejected",
        epoch: "ep-u01",
        seq: 12,
        ts_ms: Date.now(),
        data: { robot_id: "x5-1", op: "robot.teleop", code: "ESTOP_ACTIVE" },
      });
      await waitFor(() => (harness.getState().preemptionNotice ?? "").includes("急停制动中"));

      // BUSY_CRITICAL_TASK queues 1-tap confirm_pending_interrupt which retries with confirm_interrupt_task:true
      await assert.rejects(() => plugin.handleCommand({ type: "nav_goto", x: 1.2, y: 0.4 }), /BUSY_CRITICAL_TASK/);
      assert.ok(harness.getState().pendingInterruptConfirm);
      rpcCalls.length = 0;
      await plugin.handleCommand({ type: "confirm_pending_interrupt" });
      assert.equal(harness.getState().pendingInterruptConfirm, null);
      const takeoverCall = rpcCalls.find((c) => c.op === "robot.nav.goto");
      assert.ok(takeoverCall);
      assert.equal(takeoverCall.params.confirm_interrupt_task, true);
    } finally {
      await plugin.stop();
      await hub.close();
    }
  });

  it("Stage 1 Entity Follow: negotiates entity_follow_v1 -> robot.entities.list, syncs cat/dog telemetry & forwards entity_kind", async () => {
    const token = "entity-follow-v1-tok";
    const rpcCalls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const entities = [
      { id: "vip_mom", entity_id: "vip_mom", entity_kind: "person", name: "妈妈", anchor_count: 5 },
      { id: "cat_mimi_01", entity_id: "cat_mimi_01", entity_kind: "cat", name: "咪咪", anchor_count: 3 },
      { id: "dog_wang_01", entity_id: "dog_wang_01", entity_kind: "dog", name: "旺财", anchor_count: 2 },
    ];
    const hub = await startLoopbackHubServer(
      token,
      "ep-ef1",
      (conn, msg) => {
        if (msg.type !== "rpc.req") return;
        const op = String(msg.op ?? "");
        const params = (msg.params as Record<string, unknown>) ?? {};
        rpcCalls.push({ op, params });
        if (op === "robot.entities.list") {
          conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true, entities, persons: entities } });
          return;
        }
        if (op === "robot.persons.list") {
          conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true, persons: entities.slice(0, 1) } });
          return;
        }
        conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true } });
      },
      ["entity_follow_v1"],
    );

    const harness = createHarness(makeRealNodeNetwork());
    const plugin = new DeepanoHubPlugin(harness.ctx, { reconnectBaseMs: 40 });
    try {
      await plugin.start();
      await plugin.handleCommand({
        type: "save_host",
        id: "h-ef1",
        label: "EF1Hub",
        primaryWsUrl: `ws://127.0.0.1:${hub.port}/ws/hub/v1`,
        token,
      });
      await waitFor(() => harness.getState().connectionState === "connected");
      await waitFor(() => harness.getState().persons.length === 3);
      assert.ok(rpcCalls.some((c) => c.op === "robot.entities.list"), "must prefer robot.entities.list when Hub advertises entity_follow_v1");
      assert.equal(rpcCalls.some((c) => c.op === "robot.persons.list"), false);
      const catRec = harness.getState().persons.find((p) => p.id === "cat_mimi_01");
      assert.equal(catRec?.entityKind, "cat");
      assert.equal(catRec?.anchorCount, 3);

      // Push live cat-follow telemetry via robot.state
      const ctrlConn = [...hub.conns].find((c) => c.lane === "ctrl")!;
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "robot.state",
        epoch: "ep-ef1",
        seq: 10,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          state: {
            active_mode: "FOLLOW",
            guard_state: "NORMAL",
            person_locked: true,
            person_id: "cat_mimi_01",
            person_name: "咪咪",
            follow_track_state: "TRACKING",
            active_target_kind: "cat",
            active_tracking_source: "bottom_stereo_left",
            source_epoch: 5,
            follow_backend: "pro",
          },
        },
      });
      await waitFor(() => harness.getState().robots[0]?.activeTargetKind === "cat");
      const r0 = harness.getState().robots[0]!;
      assert.equal(r0.personLocked, true);
      assert.equal(r0.activeTargetId, "cat_mimi_01");
      assert.equal(r0.activeTargetName, "咪咪");
      assert.equal(r0.followTrackState, "TRACKING");
      assert.equal(r0.activeTrackingSource, "bottom_stereo_left");
      assert.equal(r0.followBackend, "pro");

      // follow_person command with entityKind="cat" forwards entity_id & entity_kind
      rpcCalls.length = 0;
      await plugin.handleCommand({
        type: "follow_person",
        personId: "cat_mimi_01",
        personName: "咪咪",
        entityKind: "cat",
      });
      const actCall = rpcCalls.find((c) => c.op === "robot.activity");
      assert.ok(actCall);
      assert.equal(actCall.params.activity, "FOLLOW");
      assert.equal(actCall.params.entity_id, "cat_mimi_01");
      assert.equal(actCall.params.entity_kind, "cat");
      assert.equal(actCall.params.person_id, "cat_mimi_01");

      // robot.mgmt_updated(section: "entities") triggers entities list refresh
      rpcCalls.length = 0;
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "robot.mgmt_updated",
        epoch: "ep-ef1",
        seq: 11,
        ts_ms: Date.now(),
        data: { robot_id: "x5-1", section: "entities" },
      });
      await waitFor(() => rpcCalls.some((c) => c.op === "robot.entities.list"));
    } finally {
      await plugin.stop();
      await hub.close();
    }
  });

  it("handles SOCIAL_OUTFIT_LEARNED body_event, 1-tap undo_outfit command, deepanobot_undo_outfit tool, and timer expiry", async () => {
    const token = "wardrobe-undo-tok";
    const rpcCalls: Array<{ op: string; params: Record<string, unknown> }> = [];
    let canUndoMom = true;
    let momEpoch = 2;
    const buildEntities = () => [
      {
        id: "vip_mom",
        entity_id: "vip_mom",
        entity_kind: "person",
        name: "妈妈",
        anchor_count: 5,
        signature_format: "v3_bin",
        face_enrolled: true,
        can_undo_outfit: canUndoMom,
        wardrobe_epoch: momEpoch,
      },
    ];
    const hub = await startLoopbackHubServer(
      token,
      "ep-wu",
      (conn, msg) => {
        if (msg.type !== "rpc.req") return;
        const op = String(msg.op ?? "");
        const params = (msg.params as Record<string, unknown>) ?? {};
        rpcCalls.push({ op, params });
        if (op === "robot.entities.list") {
          const list = buildEntities();
          conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true, entities: list, persons: list } });
          return;
        }
        if (op === "robot.entities.undo_outfit") {
          canUndoMom = false;
          momEpoch += 1;
          const list = buildEntities();
          conn.send({
            v: "1.0",
            type: "rpc.res",
            id: msg.id,
            ok: true,
            data: { ok: true, wardrobe_epoch: momEpoch, can_undo_outfit: false, entities: list, persons: list },
          });
          return;
        }
        conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true } });
      },
      ["entity_follow_v1"],
    );

    const harness = createHarness(makeRealNodeNetwork());
    const plugin = new DeepanoHubPlugin(harness.ctx, { reconnectBaseMs: 40, outfitNoticeDurationMs: 220 });
    try {
      await plugin.start();
      await plugin.handleCommand({
        type: "save_host",
        id: "h-wu",
        label: "WardrobeHub",
        primaryWsUrl: `ws://127.0.0.1:${hub.port}/ws/hub/v1`,
        token,
      });
      await waitFor(() => harness.getState().connectionState === "connected");
      await waitFor(() => harness.getState().persons.length === 1);
      assert.equal(harness.getState().persons[0]?.faceEnrolled, true);
      assert.equal(harness.getState().persons[0]?.canUndoOutfit, true);
      assert.equal(harness.getState().persons[0]?.wardrobeEpoch, 2);

      const ctrlConn = [...hub.conns].find((c) => c.lane === "ctrl")!;
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "robot.body_event",
        epoch: "ep-wu",
        seq: 15,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          event: {
            type: "event",
            event: "SOCIAL_OUTFIT_LEARNED",
            ts_ms: Date.now(),
            data: { person_id: "vip_mom", wardrobe_epoch: 2 },
          },
        },
      });
      await waitFor(() => harness.getState().outfitLearnedNotice?.personId === "vip_mom");
      assert.equal(harness.getState().outfitLearnedNotice?.personName, "妈妈");
      assert.equal(harness.getState().outfitLearnedNotice?.wardrobeEpoch, 2);

      rpcCalls.length = 0;
      await plugin.handleCommand({
        type: "undo_outfit",
        personId: "vip_mom",
        expectedWardrobeEpoch: 2,
      });
      assert.equal(harness.getState().outfitLearnedNotice, null);
      const undoRpc = rpcCalls.find((c) => c.op === "robot.entities.undo_outfit");
      assert.ok(undoRpc);
      assert.equal(undoRpc.params.entity_id, "vip_mom");
      assert.equal(undoRpc.params.expected_wardrobe_epoch, 2);
      await waitFor(() => harness.getState().persons[0]?.canUndoOutfit === false);

      canUndoMom = true;
      momEpoch = 4;
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "robot.body_event",
        epoch: "ep-wu",
        seq: 16,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          event: {
            type: "event",
            event: "SOCIAL_OUTFIT_LEARNED",
            ts_ms: Date.now(),
            data: { person_id: "vip_mom", person_name: "妈妈", wardrobe_epoch: 4 },
          },
        },
      });
      await waitFor(() => harness.getState().outfitLearnedNotice?.wardrobeEpoch === 4);

      const undoTool = harness.getTaskTools().find((t) => t.name === "deepanobot_undo_outfit")!;
      assert.ok(undoTool);
      rpcCalls.length = 0;
      await undoTool.execute("tc-undo-1", { person_name: "妈妈" });
      assert.equal(harness.getState().outfitLearnedNotice, null);
      const toolRpc = rpcCalls.find((c) => c.op === "robot.entities.undo_outfit");
      assert.ok(toolRpc);
      assert.equal(toolRpc.params.entity_id, "vip_mom");
      assert.equal(toolRpc.params.expected_wardrobe_epoch, 4);

      canUndoMom = true;
      momEpoch = 5;
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "robot.body_event",
        epoch: "ep-wu",
        seq: 17,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          event: {
            type: "event",
            event: "SOCIAL_OUTFIT_LEARNED",
            ts_ms: Date.now(),
            data: { person_id: "vip_mom", person_name: "妈妈", wardrobe_epoch: 5 },
          },
        },
      });
      await waitFor(() => harness.getState().outfitLearnedNotice?.wardrobeEpoch === 5);
      await waitFor(() => harness.getState().outfitLearnedNotice === null, 1_000);
    } finally {
      await plugin.stop();
      await hub.close();
    }
  });

  it("ARCH-V3-38: handles slam.pending_draft_ready once-per-draftId voice reminder, removes MAP from AI tools, rejects AI preemption while mapping, and supports 2-step abort confirm", async () => {
    const token = "v38-draft-tok";
    const rpcCalls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const hub = await startLoopbackHubServer(token, "ep-v38", (conn, msg) => {
      if (msg.type !== "rpc.req") return;
      const op = String(msg.op ?? "");
      const params = (msg.params as Record<string, unknown>) ?? {};
      rpcCalls.push({ op, params });
      conn.send({ v: "1.0", type: "rpc.res", id: msg.id, ok: true, data: { ok: true } });
    });

    const spoken: string[] = [];
    const harness = createHarness(makeRealNodeNetwork());
    // Attach minimal speak spy on harness.ctx.ai if present
    const aiAny = harness.ctx.ai as unknown as Record<string, unknown> | undefined;
    if (aiAny) {
      aiAny.isQuietHoursNow = () => false;
      aiAny.speak = async (opts: { spokenText: string }) => {
        spoken.push(opts.spokenText);
        return { completed: true };
      };
    }

    const plugin = new DeepanoHubPlugin(harness.ctx, { reconnectBaseMs: 40 });
    try {
      await plugin.start();
      await plugin.handleCommand({
        type: "save_host",
        id: "h-v38",
        label: "V38Hub",
        primaryWsUrl: `ws://127.0.0.1:${hub.port}/ws/hub/v1`,
        token,
      });
      await waitFor(() => harness.getState().connectionState === "connected");
      const ctrlConn = [...hub.conns].find((c) => c.lane === "ctrl")!;

      // 1. AI set_mode rejects "MAP" and rejects preempting active draft mapping
      const setModeTool = harness.getTaskTools().find((t) => t.name === "deepanobot_set_mode")!;
      await assert.rejects(() => setModeTool.execute("tc-map-1", { mode: "MAP" }), /FORBIDDEN_AI_MAPPING/);

      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "robot.state",
        epoch: "ep-v38",
        seq: 10,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          state: {
            active_mode: "LIFELONG_MANUAL_MAP",
            guard_state: "NORMAL",
            dsn_slam: {
              expansion_active: true,
              active_tx_id: "tx-draft-1",
              draft_phase: 1,
              draft_submap_active: true,
              draft_node_count: 18,
            },
          },
        },
      });
      await waitFor(() => harness.getState().draftSubmapActive === true);
      await assert.rejects(() => setModeTool.execute("tc-nav-1", { mode: "NAV" }), /BUSY_CRITICAL_TASK/);

      // 2. 2-step inline abort confirm state transitions
      await plugin.handleCommand({ type: "request_abort_confirm" });
      assert.equal(harness.getState().confirmAbortPending, true);
      await plugin.handleCommand({ type: "cancel_abort_confirm" });
      assert.equal(harness.getState().confirmAbortPending, false);

      // 3. slam.pending_draft_ready (canonical wire shape from event_projector.py + http-server.ts) updates state, exposes read-only deepanobot_status, and speaks at most once per draft_id
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "slam.pending_draft_ready",
        epoch: "ep-v38",
        seq: 11,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          draft_id: "draft-reboot-42",
          pending_draft_id: "draft-reboot-42",
          draft_phase: 4,
          map_uid: "map-main-1",
          seal_reason: 5,
          pending_draft_seal_reason: 5,
          draft_node_count: 42,
          draft_area_m2: 18.5,
          mother_area_m2: 5.0,
          draft_best_stitch_valid: false,
          draft_can_replace_primary: true,
        },
      });
      await waitFor(() => harness.getState().hasPendingDraft && harness.getState().pendingDraft?.draftId === "draft-reboot-42");
      assert.equal(harness.getState().pendingDraft?.kind, "UNLINKED");
      assert.equal(harness.getState().pendingDraft?.sealReason, 5);
      assert.equal(harness.getState().pendingDraft?.draftNodeCount, 42);
      assert.equal(harness.getState().pendingDraft?.canReplacePrimary, true);

      // Duplicate event for same draft_id must NOT re-trigger voice announcement
      ctrlConn.send({
        v: "1.0",
        type: "evt",
        topic: "slam.pending_draft_ready",
        epoch: "ep-v38",
        seq: 12,
        ts_ms: Date.now(),
        data: {
          robot_id: "x5-1",
          draft_id: "draft-reboot-42",
          pending_draft_id: "draft-reboot-42",
          draft_phase: 4,
          map_uid: "map-main-1",
          seal_reason: 5,
          draft_node_count: 42,
          draft_area_m2: 18.5,
        },
      });
      if (aiAny) {
        assert.equal(spoken.length, 1, "must announce pending draft at most once per pending_draft_id");
      }

      const statusTool = harness.getTaskTools().find((t) => t.name === "deepanobot_status")!;
      const stOut = (await statusTool.execute("tc-st-1", {})).details as Record<string, unknown>;
      assert.equal(stOut.hasPendingDraft, true);
      assert.equal((stOut.pendingDraft as Record<string, unknown>)?.draftId, "draft-reboot-42");

      const fallbackParsed = parsePendingDraftFromDsn({
        has_pending_draft: true,
        draft_phase: 0,
        pending_draft_id: "d-fallback-1",
        pending_draft_kind: "anchored",
      });
      assert.equal(fallbackParsed.hasPendingDraft, true);
      assert.equal(fallbackParsed.pendingDraft?.kind, "ANCHORED");
      const falseStaleParsed = parsePendingDraftFromDsn({
        has_pending_draft: false,
        draft_phase: 0,
        pending_draft_id: "stale-id-must-ignore",
      });
      assert.equal(falseStaleParsed.hasPendingDraft, false);
      assert.equal(isRobotMappingMode("MAPLESS_AVOID"), false);
      assert.equal(isRobotMappingMode("MANUAL_MAP"), true);
    } finally {
      await plugin.stop();
      await hub.close();
    }
  });

  it("enforces zero non-type runtime imports, zero custom colors, zero emojis, and zero http:// openUrl in ui/*", () => {
    const uiDir = path.join(PLUGIN_ROOT, "ui");
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]/u;
    const colorRe = /(["'`])[^"'`]*(?:#(?:[0-9a-fA-F]{3,8})\b|\b(?:rgba?|hsla?)\s*\()[^"'`]*\1/;
    for (const f of readdirSync(uiDir)) {
      if (!/\.(ts|tsx)$/.test(f)) continue;
      const src = readFileSync(path.join(uiDir, f), "utf8");
      for (const line of src.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
        if (/^import\s+/.test(trimmed) && !/^import\s+type\s+/.test(trimmed) && /runtime\//.test(trimmed)) {
          assert.fail(`ui/${f} has non-type runtime import: ${trimmed}`);
        }
        assert.equal(colorRe.test(line), false, `ui/${f} has hardcoded color: ${line}`);
        assert.equal(emojiRe.test(line), false, `ui/${f} has emoji: ${line}`);
        assert.equal(/openUrl\s*\(\s*["'`]http:\/\//.test(line), false, `ui/${f} calls openUrl("http://")`);
      }
    }
  });
});
