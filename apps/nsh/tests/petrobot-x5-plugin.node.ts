import assert from "node:assert/strict";
import test from "node:test";
import type {
  DeviceCameraFacesFrame,
  FaceLease,
  PluginAiCapability,
  PluginBodyCapability,
  PluginContext,
  PluginFaceCapability,
  PluginNetworkCapability,
  PluginProactiveProposal,
  PluginSecretCapability,
  PluginStorage,
  PluginTaskContext,
  PluginTaskTool,
  PluginVisionCapability,
  PluginVoiceTool,
  PluginWebSocketConnection,
  UserTurnBailResult,
} from "../runtime/plugins/contracts.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { BodyRuntime, parseCliffPacket } from "../runtime/body.js";
import type { Vault } from "../runtime/vault.js";
import {
  X5_CLIFF_CLEAR_HEX,
  X5_CLIFF_TRIGGERED_HEX,
  type X5WebSocketEventLike,
  type X5WebSocketLike,
} from "@super-looi/looi-driver";
import {
  DEFAULT_CLIENT_ID,
  DEFAULT_SPEED_PRESET,
  DEFAULT_X5_HOST,
  DEFAULT_X5_PORT,
  type EbcCapabilities,
  type EbcControlLease,
  type EbcPlaceEntry,
  type EbcState,
  type EmbodiedPolicy,
  type PetRobotX5State,
} from "../plugins/petrobot-x5/contracts.js";
import { SUPPORTED_BODY_EVENTS } from "../plugins/petrobot-x5/runtime/events.js";
import {
  PetRobotX5Plugin,
  matchLocalStopCommand,
  petrobotX5Definition,
} from "../plugins/petrobot-x5/runtime/index.js";
import { buildControlLooiBodySchema, createControlLooiBody } from "../runtime/voice/tools/control-looi-body.js";
import { createVoiceToolDefinitions } from "../runtime/voice/tools/definitions.js";
import { buildVoiceAmbientContext } from "../runtime/voice/context-brief.js";
import { voiceInstructions } from "../runtime/voice/prompts.js";
import { createX5WebSocketFactory } from "../runtime/application.js";

class MockPluginWs implements PluginWebSocketConnection {
  public readonly sent: string[] = [];
  public closed = false;
  private readonly queue: Array<string | null> = [];
  private readonly waiters: Array<(value: string | null) => void> = [];

  public async write(data: string | Uint8Array): Promise<void> {
    if (this.closed) throw new Error("MockPluginWs closed");
    this.sent.push(typeof data === "string" ? data : new TextDecoder().decode(data));
  }

  public async read(): Promise<string | Uint8Array | null> {
    if (this.queue.length > 0) return this.queue.shift()!;
    if (this.closed) return null;
    return new Promise<string | null>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!(null);
    }
  }

  public pushJson(obj: Record<string, unknown>): void {
    const raw = JSON.stringify(obj);
    const waiter = this.waiters.shift();
    if (waiter) waiter(raw);
    else this.queue.push(raw);
  }

  public drop(): void {
    void this.close();
  }

  public parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

function createMemoryStorage(): PluginStorage {
  const map = new Map<string, unknown>();
  return {
    get: <T = unknown>(key: string) => map.get(key) as T | undefined,
    set: (key, value) => {
      map.set(key, value);
    },
    delete: (key) => {
      map.delete(key);
    },
    entries: () => Object.fromEntries(map.entries()),
  };
}

function createMemorySecrets(): PluginSecretCapability {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value);
    },
    delete: (key) => {
      map.delete(key);
    },
    keys: () => [...map.keys()],
  };
}

interface TestHarness {
  readonly plugin: PetRobotX5Plugin;
  readonly ctx: PluginContext<PetRobotX5State>;
  readonly getState: () => PetRobotX5State;
  readonly getContextSummary: () => string;
  readonly getTaskTools: () => readonly PluginTaskTool[];
  readonly getVoiceTools: () => readonly PluginVoiceTool[];
  readonly runUserTurnGuard: (text: string, channel?: "voice" | "task") => Promise<UserTurnBailResult>;
  readonly proposals: PluginProactiveProposal[];
  readonly expressions: Array<string | null>;
  readonly gazes: Array<{ x: number; y: number } | null>;
  readonly faceLeaseLayers: string[];
  readonly wsConnectCalls: Array<{ url: string; headers?: Record<string, string> }>;
  readonly wsConnections: MockPluginWs[];
  readonly httpCalls: Array<{ url: string; method: string; body?: unknown; headers?: Record<string, string> }>;
  readonly emitCameraFrame: (frame: DeviceCameraFacesFrame) => Promise<void>;
  readonly advanceTime: (deltaMs: number) => void;
  readonly setLiveState: (next: EbcState) => void;
}

function createHarness(options?: {
  initialState?: EbcState;
  initialCapabilities?: EbcCapabilities;
  initialPolicy?: EmbodiedPolicy | null;
  initialLease?: EbcControlLease | null;
  legacyV2?: boolean;
  clientId?: string;
  body?: Partial<PluginBodyCapability>;
}): TestHarness {
  const def = petrobotX5Definition({ clientId: options?.clientId });
  const storage = createMemoryStorage();
  const secrets = createMemorySecrets();
  const scope = createEffectScope("plugin:petrobot-x5:test", "petrobot-x5");

  let nowMs = 1_700_000_000_000;
  let state: PetRobotX5State = def.initialState(storage);
  let contextSummary = "";
  let taskToolsFactory: ((taskCtx: PluginTaskContext) => readonly PluginTaskTool[]) | null = null;
  let voiceTools: readonly PluginVoiceTool[] = [];
  let userTurnGuard:
    | ((input: { channel: "voice" | "task"; text: string }) => Promise<UserTurnBailResult> | UserTurnBailResult)
    | null = null;
  let visionHandler: ((frame: DeviceCameraFacesFrame) => Promise<void> | void) | null = null;

  const proposals: PluginProactiveProposal[] = [];
  const expressions: Array<string | null> = [];
  const gazes: Array<{ x: number; y: number } | null> = [];
  const faceLeaseLayers: string[] = [];
  const wsConnectCalls: Array<{ url: string; headers?: Record<string, string> }> = [];
  const wsConnections: MockPluginWs[] = [];
  const httpCalls: Array<{ url: string; method: string; body?: unknown; headers?: Record<string, string> }> = [];

  let liveCaps: EbcCapabilities = options?.initialCapabilities ?? {
    protocol: "ebc/1",
    chassis_type: "mecanum",
    can_spin_in_place: true,
    can_strafe: true,
    has_head_gimbal: false,
    world_knowledge: {
      places: ["客厅", "卧室", "厨房"],
      persons: [
        { id: "p_mom", name: "妈妈", anchor_count: 3 },
        { id: "p_alex", name: "Alex", anchor_count: 2 },
      ],
    },
  };

  let liveState: EbcState = options?.initialState ?? {
    protocol: "ebc/1",
    active_mode: "COMPANION_INTERACT",
    guard_state: "NORMAL",
    estop: false,
    human_preempted: false,
    battery_pct: 86,
    blocker: "",
  };

  const legacyV2 = options?.legacyV2 === true;
  let livePolicy: EmbodiedPolicy | null = options?.initialPolicy ?? null;
  let liveLease: EbcControlLease = options?.initialLease ?? {
    active: false,
    holder_client_id: "",
    remaining_sec: 0,
    ttl_sec: 15,
  };
  let livePlaces: EbcPlaceEntry[] = [
    { id: "pl_1", name: "客厅", category: "room", x: 1.0, y: 0.5, yaw: 0 },
    { id: "pl_2", name: "卧室", category: "room", x: 3.2, y: -1.0, yaw: 1.57 },
    { id: "pl_3", name: "厨房", category: "room", x: -0.5, y: 2.0, yaw: 0 },
  ];
  let livePersons = [
    { id: "p_mom", name: "妈妈", anchor_count: 3 },
    { id: "p_alex", name: "Alex", anchor_count: 2 },
  ];

  const network: PluginNetworkCapability = {
    connectWebSocket: async (url, opts) => {
      wsConnectCalls.push({ url, headers: opts?.headers });
      const sock = new MockPluginWs();
      wsConnections.push(sock);
      return sock;
    },
  };

  const face: PluginFaceCapability = {
    registerExpression: (localId) => `plugin:petrobot-x5:${localId}`,
    acquireLease: (layer) => {
      faceLeaseLayers.push(layer);
      const lease: FaceLease = {
        setExpression: (expr) => {
          expressions.push(expr);
        },
        setGaze: (gaze) => {
          gazes.push(gaze);
        },
        triggerBlink: () => {},
        release: () => {},
      };
      return lease;
    },
  };

  const vision: PluginVisionCapability = {
    permissionStatus: () => "granted",
    requestPermission: async () => "granted",
    captureFrame: async () => {
      throw new Error("not used");
    },
    subscribeFrames: (async (_opts: unknown, onFrame: (frame: DeviceCameraFacesFrame) => Promise<void> | void) => {
      visionHandler = onFrame;
      return {
        previewSessionId: "preview-front-1",
        close: () => {
          visionHandler = null;
        },
      };
    }) as PluginVisionCapability["subscribeFrames"],
    cameraHfovDeg: () => 60,
  };

  const ai: PluginAiCapability = {
    decide: async () => ({ status: "completed", answers: {} }),
    useContextSlice: (slice) => {
      contextSummary = slice.summary;
      const fn = (() => {}) as ReturnType<PluginAiCapability["useContextSlice"]>;
      fn.updateSummary = (nextSummary: string) => {
        contextSummary = nextSummary;
      };
      return fn;
    },
    usePersonaOverlay: () => () => {},
    useTurnAssembler: () => () => {},
    interceptUserTurn: (guard) => {
      userTurnGuard = guard;
      return () => {
        userTurnGuard = null;
      };
    },
    interceptToolCall: () => () => {},
    useContribution: (contrib) => {
      taskToolsFactory = contrib.taskTools ?? null;
      voiceTools = contrib.voiceTools ?? [];
      return () => {};
    },
    speak: async () => ({ completed: true }),
    proposeAnnouncement: async (proposal) => {
      proposals.push(proposal);
      return {
        action: "speak_now",
        spoken: true,
        channel: "voice",
        spokenText: proposal.spokenCandidate ?? proposal.title,
        followUpExpected: false,
        reason: "ok",
      };
    },
    listenUntil: async () => {},
    isQuietHoursNow: () => false,
    complete: async () => ({ text: "" }),
    runBackgroundTask: async () => ({ ok: true, output: "" }) as any,
  };

  const ctx: PluginContext<PetRobotX5State> = {
    manifest: def.manifest,
    scope,
    forkScope: (label) => scope.fork(label),
    services: {
      provide: () => () => {},
      get: () => {
        throw new Error("not implemented");
      },
      whenAvailable: () => () => {},
    },
    storage,
    paths: { dataDir: "/tmp/petrobot-x5-data", cacheDir: "/tmp/petrobot-x5-cache" },
    enabled: () => true,
    lifecycle: () => "active",
    ensureStarted: async () => {},
    onAppForegroundChange: () => () => {},
    getState: () => state,
    setState: (updater) => {
      state = typeof updater === "function" ? updater(state) : updater;
    },
    getAuth: () => undefined,
    setAuth: () => {},
    getLastError: () => undefined,
    setLastExecution: () => {},
    setLastError: () => {},
    markFailed: () => {},
    publish: () => {},
    face,
    ...(options?.body ? { body: options.body as PluginBodyCapability } : {}),
    vision,
    secrets,
    network,
    ai,
    telemetry: {
      startSpan: () => ({ end: () => {}, addSubSpan: () => {} }),
      recordMetric: () => {},
    } as any,
  };

  const fetchFn = async (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => {
    const method = init?.method ?? "GET";
    const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
    httpCalls.push({ url, method, body: parsedBody, headers: init?.headers });

    const reqClientId =
      (parsedBody && typeof parsedBody.client_id === "string" ? parsedBody.client_id : "") ||
      init?.headers?.["X-Client-Id"] ||
      "";

    if (url.endsWith("/api/ebc/v1/capabilities")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(liveCaps) };
    }
    if (url.endsWith("/api/ebc/v1/state")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(liveState) };
    }
    if (url.endsWith("/api/ebc/v1/estop")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ accepted: true, estop: true }) };
    }

    if (url.includes("/api/mgmt/v1/")) {
      if (legacyV2) {
        return { ok: false, status: 404, text: async () => JSON.stringify({ error: "Not Found" }) };
      }

      if (url.endsWith("/api/mgmt/v1/policy")) {
        if (method === "GET") {
          if (!livePolicy) {
            return { ok: false, status: 404, text: async () => JSON.stringify({ error: "Not Found" }) };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, policy: livePolicy }) };
        }
        if (method === "PUT" || method === "PATCH") {
          if (!livePolicy) {
            return { ok: false, status: 404, text: async () => JSON.stringify({ error: "Not Found" }) };
          }
          const gear = parsedBody?.speed_gear ?? livePolicy.speed_gear;
          const scale =
            typeof parsedBody?.speed_scale === "number" ? parsedBody.speed_scale : livePolicy.speed_scale;
          const groups = {
            ...livePolicy.mcp_groups,
            ...(parsedBody?.mcp_groups ?? {}),
            read_state: true,
          };
          livePolicy = {
            ...livePolicy,
            speed_gear: gear,
            speed_scale: scale,
            ...(typeof parsedBody?.wake_auto_turn_enabled === "boolean"
              ? { wake_auto_turn_enabled: parsedBody.wake_auto_turn_enabled }
              : {}),
            keepout_enforced: false,
            mcp_groups: groups,
          };
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, policy: livePolicy }) };
        }
      }

      if (url.endsWith("/api/mgmt/v1/lease")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, lease: liveLease }) };
      }
      if (url.endsWith("/api/mgmt/v1/lease/acquire")) {
        const forceTakeover = parsedBody?.force_takeover === true;
        if (liveLease.active && liveLease.holder_client_id !== reqClientId && !forceTakeover) {
          return {
            ok: false,
            status: 409,
            text: async () =>
              JSON.stringify({ ok: false, reason_code: "CONTROL_LEASE_HELD", lease: liveLease }),
          };
        }
        const preempted = liveLease.active && liveLease.holder_client_id !== reqClientId;
        liveLease = {
          active: true,
          holder_client_id: reqClientId,
          remaining_sec: 15,
          ttl_sec: 15,
        };
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ok: true,
              reason_code: preempted ? "LEASE_PREEMPTED" : "LEASE_ACQUIRED",
              lease: liveLease,
            }),
        };
      }
      if (url.endsWith("/api/mgmt/v1/lease/release")) {
        if (liveLease.active && liveLease.holder_client_id !== reqClientId && parsedBody?.force !== true) {
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({ ok: false, lease: liveLease }),
          };
        }
        liveLease = { active: false, holder_client_id: "", remaining_sec: 0, ttl_sec: 15 };
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, lease: liveLease }) };
      }
      if (url.endsWith("/api/mgmt/v1/tasks/cancel")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, accepted: true, reason: parsedBody?.reason ?? "" }),
        };
      }
      if (url.endsWith("/api/mgmt/v1/map/status")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ok: true,
              active_mode: liveState.active_mode,
              guard_state: liveState.guard_state,
              slam_intent: "READONLY",
              map_pose: { x: 1.2, y: -0.4, yaw: 0.3, valid: true },
              db_exists: true,
              db_fingerprint: "fp_abc123",
              keepout_enforced: false,
              places_count: livePlaces.length,
              ai_furniture_count: 1,
            }),
        };
      }
      if (url.endsWith("/api/mgmt/v1/places")) {
        if (method === "GET") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                places: livePlaces,
                ai_furniture: [{ name: "沙发", category: "furniture", x: 1.5, y: 0.2 }],
                keepout_enforced: false,
              }),
          };
        }
        if (method === "POST") {
          const place: EbcPlaceEntry = {
            id: `pl_${livePlaces.length + 1}`,
            name: String(parsedBody?.name ?? ""),
            category: parsedBody?.category ?? "poi",
            x: typeof parsedBody?.x === "number" ? parsedBody.x : 1.2,
            y: typeof parsedBody?.y === "number" ? parsedBody.y : -0.4,
            yaw: typeof parsedBody?.yaw === "number" ? parsedBody.yaw : 0.3,
          };
          livePlaces = [...livePlaces.filter((p) => p.name !== place.name), place];
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, place, places: livePlaces }),
          };
        }
      }
      if (url.includes("/api/mgmt/v1/places/") && method === "DELETE") {
        const name = decodeURIComponent(url.split("/api/mgmt/v1/places/")[1] ?? "");
        const existing = livePlaces.find((p) => p.name === name);
        if (!existing) {
          return {
            ok: false,
            status: 404,
            text: async () => JSON.stringify({ ok: false, deleted: null, places: livePlaces }),
          };
        }
        livePlaces = livePlaces.filter((p) => p.name !== name);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, deleted: existing, places: livePlaces }),
        };
      }
      if (url.endsWith("/api/mgmt/v1/persons")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, persons: livePersons }) };
      }
      if (url.endsWith("/api/mgmt/v1/persons/enroll")) {
        const displayName = String(parsedBody?.display_name ?? "");
        const entry = { id: `p_${livePersons.length + 1}`, name: displayName, anchor_count: 1 };
        livePersons = [...livePersons, entry];
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, accepted: true, person: entry, persons: livePersons }),
        };
      }
      if (url.includes("/api/mgmt/v1/persons/") && method === "PATCH") {
        const id = decodeURIComponent(url.split("/api/mgmt/v1/persons/")[1] ?? "");
        livePersons = livePersons.map((p) => (p.id === id ? { ...p, name: String(parsedBody?.name ?? p.name) } : p));
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, persons: livePersons }) };
      }
      if (url.includes("/api/mgmt/v1/persons/") && method === "DELETE") {
        const id = decodeURIComponent(url.split("/api/mgmt/v1/persons/")[1] ?? "");
        livePersons = livePersons.filter((p) => p.id !== id);
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, persons: livePersons }) };
      }
    }

    if (
      url.endsWith("/api/ebc/v1/step_move") &&
      legacyV2
    ) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: "Not Found" }) };
    }

    if (
      (url.endsWith("/api/ebc/v1/intent") ||
        url.endsWith("/api/ebc/v1/express") ||
        url.endsWith("/api/ebc/v1/step_move")) &&
      liveLease.active &&
      liveLease.holder_client_id &&
      liveLease.holder_client_id !== reqClientId &&
      parsedBody?.intent !== "estop"
    ) {
      return {
        ok: false,
        status: 409,
        text: async () =>
          JSON.stringify({
            accepted: false,
            reason_code: "CONTROL_LEASE_HELD",
            lease: liveLease,
          }),
      };
    }

    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ accepted: true, reason_code: "OK", echo: parsedBody }),
    };
  };

  const plugin = new PetRobotX5Plugin(ctx, {
    fetchFn,
    now: () => nowMs,
    reconnectDelaysMs: [20, 40],
    clientId: options?.clientId,
  });

  const dummyTaskCtx: PluginTaskContext = {
    taskId: "task-1",
    workspaceRoot: "/tmp",
    approvalMode: "local_auto",
    commandTimeoutMs: 5000,
  };

  return {
    plugin,
    ctx,
    getState: () => state,
    getContextSummary: () => contextSummary,
    getTaskTools: () => (taskToolsFactory ? taskToolsFactory(dummyTaskCtx) : []),
    getVoiceTools: () => voiceTools,
    runUserTurnGuard: async (text, channel = "voice") => {
      if (!userTurnGuard) return undefined;
      return userTurnGuard({ channel, text });
    },
    proposals,
    expressions,
    gazes,
    faceLeaseLayers,
    wsConnectCalls,
    wsConnections,
    httpCalls,
    emitCameraFrame: async (frame) => {
      if (visionHandler) {
        await visionHandler(frame);
      } else {
        await plugin.handleCameraFacesFrame(frame);
      }
    },
    advanceTime: (deltaMs) => {
      nowMs += deltaMs;
    },
    setLiveState: (next) => {
      liveState = next;
    },
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("petrobot-x5 connects to EBC-v1 WS, fetches capabilities & state, auto-reconnects, and updates LLM context slice", async () => {
  const h = createHarness();
  assert.equal(h.getState().config.x5Host, DEFAULT_X5_HOST);
  assert.equal(h.getState().config.x5Port, DEFAULT_X5_PORT);
  assert.equal(h.getState().config.enableFaceTracking, true);

  await h.plugin.start();
  await flushMicrotasks();

  assert.equal(h.wsConnectCalls.length, 1);
  assert.equal(h.wsConnectCalls[0]!.url, "ws://192.168.43.100:18095/ws/ebc/v1");
  assert.equal(h.wsConnectCalls[0]!.headers?.["X-Client-Id"], DEFAULT_CLIENT_ID);
  assert.deepEqual(h.wsConnections[0]!.parsedSent()[0], {
    type: "hello",
    client_id: DEFAULT_CLIENT_ID,
  });
  assert.equal(h.getState().connectionState, "connected");
  assert.ok(h.httpCalls.some((c) => c.url.endsWith("/api/ebc/v1/capabilities")));
  assert.ok(h.httpCalls.some((c) => c.url.endsWith("/api/ebc/v1/state")));

  // Context slice reflects mode, guard_state, battery, places, and enrolled persons.
  const summary = h.getContextSummary();
  assert.ok(summary.includes("COMPANION_INTERACT"));
  assert.ok(summary.includes("NORMAL"));
  assert.ok(summary.includes("86%"));
  assert.ok(summary.includes("客厅"));
  assert.ok(summary.includes("妈妈"));

  // Updating state over WS updates context slice live (e.g., HOLD / RELOC_ONLY).
  h.wsConnections[0]!.pushJson({
    type: "state",
    data: {
      active_mode: "NAV_LOCALIZE",
      guard_state: "RELOC_ONLY",
      estop: false,
      battery_pct: 71,
    },
  });
  await flushMicrotasks();
  assert.ok(h.getContextSummary().includes("NAV_LOCALIZE"));
  assert.ok(h.getContextSummary().includes("RELOC_ONLY"));
  assert.ok(h.getContextSummary().includes("71%"));

  // Auto-reconnect kicks in when WS drops.
  h.wsConnections[0]!.drop();
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(h.wsConnectCalls.length >= 2, "expected automatic WS reconnect after disconnect");

  // Updating config with apiToken propagates token header/query without exposing raw token in state.
  await h.plugin.handleCommand({
    type: "update_config",
    x5Host: "192.168.50.8",
    x5Port: 18095,
    apiToken: "secret-ebc-tok",
  });
  await flushMicrotasks();
  assert.equal(h.getState().config.hasApiToken, true);
  assert.equal(
    h.wsConnectCalls.at(-1)?.url,
    "ws://192.168.50.8:18095/ws/ebc/v1?token=secret-ebc-tok",
  );
  assert.ok(!JSON.stringify(h.getState()).includes("secret-ebc-tok"));

  await h.plugin.stop();
});

test("DeepanoBot registers safe default tools, dynamically updates on capability toggles, and strictly forbids raw drive/explore exposure", async () => {
  const h = createHarness();
  await h.plugin.start();
  await flushMicrotasks();

  // Manifest renamed to DeepanoBot and face tracking defaults to ON.
  assert.equal(h.ctx.manifest.name["zh-CN"], "DeepanoBot");
  assert.equal(h.ctx.manifest.name["en-US"], "DeepanoBot");
  assert.equal(h.getState().config.enableFaceTracking, true);
  assert.equal(h.getState().config.autoConnect, true);

  // Safe default enabled tools only (modeSwitch/mapNav/maplessFollow default OFF, enroll_person is manual UI only).
  const defaultNames = [
    "petrobot_express",
    "petrobot_step_move",
    "petrobot_cancel_task",
    "petrobot_estop",
    "petrobot_get_state",
    "petrobot_list_places",
  ];
  assert.deepEqual(
    h.getTaskTools().map((t) => t.name),
    defaultNames,
  );
  assert.deepEqual(
    h.getVoiceTools().map((t) => t.name),
    defaultNames,
  );

  // User ticks on modeSwitch, mapNav, and maplessFollow after connecting -> tools immediately appear.
  await h.plugin.handleCommand({
    type: "update_capabilities",
    patch: { modeSwitch: true, mapNav: true, maplessFollow: true },
  });

  const expandedNames = [
    "petrobot_goto_place",
    "petrobot_save_place",
    "petrobot_delete_place",
    "petrobot_follow_person",
    "petrobot_set_activity",
    "petrobot_express",
    "petrobot_step_move",
    "petrobot_cancel_task",
    "petrobot_estop",
    "petrobot_get_state",
    "petrobot_list_places",
  ];
  const taskTools = h.getTaskTools();
  const voiceTools = h.getVoiceTools();
  assert.deepEqual(
    taskTools.map((t) => t.name),
    expandedNames,
  );
  assert.deepEqual(
    voiceTools.map((t) => t.name),
    expandedNames,
  );

  // Raw drive, person enroll, explore, map reset, and wifi must NEVER be exposed to LLM.
  for (const forbiddenRe of [/drive/i, /enroll/i, /explore/i, /map_reset|reset_map/i, /wifi/i]) {
    assert.equal(taskTools.some((t) => forbiddenRe.test(t.name)), false);
    assert.equal(voiceTools.some((t) => forbiddenRe.test(t.name)), false);
  }

  // Express tool must reject non-whitelisted op="drive" and gimbal_look when has_head_gimbal=false.
  const expressVoice = voiceTools.find((t) => t.name === "petrobot_express")!;
  const rejectedDrive = (await expressVoice.execute(
    { op: "drive" },
    { sessionId: "s1", signal: new AbortController().signal },
  )) as Record<string, unknown>;
  assert.equal(rejectedDrive.accepted, false);
  assert.equal(rejectedDrive.reason_code, "UNSUPPORTED_EXPRESS_OP");

  const rejectedGimbal = (await expressVoice.execute(
    { op: "gimbal_look", pitch_deg: 45 },
    { sessionId: "s1", signal: new AbortController().signal },
  )) as Record<string, unknown>;
  assert.equal(rejectedGimbal.accepted, false);
  assert.equal(rejectedGimbal.reason_code, "UNSUPPORTED_EXPRESS_OP");

  // Execute semantic tools and verify REST payloads + client_id propagation.
  const gotoTool = taskTools.find((t) => t.name === "petrobot_goto_place")!;
  await gotoTool.execute("c1", { place: "客厅" });
  const gotoCall = h.httpCalls.find(
    (c) => c.url.endsWith("/api/ebc/v1/intent") && (c.body as any)?.intent === "goto_place",
  );
  assert.equal(gotoCall?.headers?.["X-Client-Id"], DEFAULT_CLIENT_ID);
  assert.deepEqual(gotoCall?.body, {
    intent: "goto_place",
    place: "客厅",
    client_id: DEFAULT_CLIENT_ID,
  });

  const followTool = taskTools.find((t) => t.name === "petrobot_follow_person")!;
  await followTool.execute("c2", { person_name: "妈妈" });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/intent") &&
        (c.body as any)?.intent === "follow_person" &&
        (c.body as any)?.person_name === "妈妈" &&
        (c.body as any)?.client_id === DEFAULT_CLIENT_ID,
    ),
  );

  // Manual person enrollment command from Settings UI uses management plane without exposing voice enroll tool.
  await h.plugin.handleCommand({ type: "enroll_person", displayName: "爸爸" });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/mgmt/v1/persons/enroll") &&
        (c.body as any)?.display_name === "爸爸",
    ),
  );

  // Safe activity switcher allows interact/idle/roam/mapless_avoid and strictly rejects explore* with MCP_HIGH_RISK_DISALLOWED.
  const actTool = taskTools.find((t) => t.name === "petrobot_set_activity")!;
  for (const forbiddenAct of ["explore", "explore-reimpl", "explore_exhaustive"]) {
    const exploreRes = await actTool.execute("c4a", { activity: forbiddenAct });
    assert.equal((exploreRes as any).details.accepted, false);
    assert.equal((exploreRes as any).details.reason_code, "MCP_HIGH_RISK_DISALLOWED");
  }
  const unknownRes = await actTool.execute("c4u", { activity: "dance_forever" });
  assert.equal((unknownRes as any).details.accepted, false);
  assert.equal((unknownRes as any).details.reason_code, "INVALID_ACTIVITY");

  await actTool.execute("c4b", { activity: "idle" });
  await actTool.execute("c4c", { activity: "mapless_avoid" });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/intent") &&
        (c.body as any)?.intent === "set_activity" &&
        (c.body as any)?.activity === "idle",
    ),
  );
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/intent") &&
        (c.body as any)?.intent === "set_activity" &&
        (c.body as any)?.activity === "mapless_avoid",
    ),
  );

  // ARCH-V3-25 4-gear speed preset scales express micro-motions (default high=1.0, gentle/slow=0.45, standard=0.65, agile=0.85).
  const expressTool = taskTools.find((t) => t.name === "petrobot_express")!;
  await expressTool.execute("c5", { op: "wiggle", intensity: 0.7, ttl_ms: 900 });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/express") &&
        (c.body as any)?.op === "wiggle" &&
        (c.body as any)?.ttl_ms === 900 &&
        (c.body as any)?.speed_scale === 1.0 &&
        (c.body as any)?.client_id === DEFAULT_CLIENT_ID,
    ),
  );
  // Legacy "slow" alias normalizes cleanly to "gentle" (0.45).
  await h.plugin.handleCommand({ type: "update_config", speedPreset: "slow" });
  assert.equal(h.getState().config.speedPreset, "gentle");
  await h.getTaskTools().find((t) => t.name === "petrobot_express")!.execute("c5b", { op: "wiggle" });
  assert.ok(
    h.httpCalls.some(
      (c) => c.url.endsWith("/api/ebc/v1/express") && (c.body as any)?.speed_scale === 0.45,
    ),
  );

  const estopTool = taskTools.find((t) => t.name === "petrobot_estop")!;
  await estopTool.execute("c6", {});
  assert.ok(h.httpCalls.some((c) => c.url.endsWith("/api/ebc/v1/estop")));
  assert.ok(h.wsConnections[0]!.parsedSent().some((m) => m.type === "estop"));

  const stateTool = taskTools.find((t) => t.name === "petrobot_get_state")!;
  const stateRes = await stateTool.execute("c7", {});
  assert.equal((stateRes as any).details.ok, true);
  assert.deepEqual((stateRes as any).details.places, ["客厅", "卧室", "厨房"]);

  // Unchecking mapNav immediately unregisters petrobot_goto_place.
  await h.plugin.handleCommand({ type: "update_capabilities", patch: { mapNav: false } });
  assert.equal(
    h.getVoiceTools().some((t) => t.name === "petrobot_goto_place"),
    false,
  );

  await h.plugin.stop();
});

test("DeepanoBot auto-connects from BodyRuntime x5Endpoint and LAN auto_discover without manual IP entry", async () => {
  let bodyListener: ((status: any) => void) | null = null;
  let currentEp: { host: string; port: number; mode: string; connected: boolean } | null = null;

  const h = createHarness({
    body: {
      x5Endpoint: () => currentEp,
      discoverX5: async () => [
        { host: "192.168.3.44", port: 18095, name: "X5-1", activeMode: "COMPANION_INTERACT", batteryPct: 81 },
      ],
      subscribeStatus: (listener) => {
        bodyListener = listener;
        return () => {
          bodyListener = null;
        };
      },
    },
  });

  await h.plugin.start();
  await flushMicrotasks(10);

  // Auto-discovered 192.168.3.44 on startup without any manual IP/port input.
  assert.equal(h.getState().config.x5Host, "192.168.3.44");
  assert.equal(h.getState().config.x5Port, 18095);
  assert.equal(h.getState().connectionSource, "auto_scan");
  assert.equal(h.getState().discoveredRobots.length, 1);

  // When BodyRuntime connects to another X5 (e.g. X5-3), DeepanoBot automatically syncs to it.
  currentEp = { host: "192.168.3.88", port: 18095, mode: "x5_ws", connected: true };
  bodyListener?.({ mode: "x5_ws", connected: true });
  await flushMicrotasks(8);
  assert.equal(h.getState().config.x5Host, "192.168.3.88");
  assert.equal(h.getState().connectionSource, "body_sync");

  await h.plugin.stop();
});

test("petrobot-x5 intercepts local stop/estop phrases bypassing cloud LLM", async () => {
  assert.equal(matchLocalStopCommand("急停"), "estop");
  assert.equal(matchLocalStopCommand("Emergency Stop!"), "estop");
  assert.equal(matchLocalStopCommand("停下"), "idle");
  assert.equal(matchLocalStopCommand("别动！"), "idle");
  assert.equal(matchLocalStopCommand("LOOI stop"), "idle");
  assert.equal(matchLocalStopCommand("帮我去客厅看看猫在不在"), null);

  const h = createHarness();
  await h.plugin.start();
  await flushMicrotasks();

  // Unrelated utterance passes through to LLM.
  const passThrough = await h.runUserTurnGuard("带我去厨房");
  assert.equal(passThrough, undefined);

  // Soft stop bypasses cloud LLM and sends idle + express stop.
  const softRes = await h.runUserTurnGuard("别动");
  assert.equal(softRes?.decision, "handled");
  assert.ok(
    h.httpCalls.some(
      (c) => c.url.endsWith("/api/ebc/v1/intent") && (c.body as any)?.intent === "idle",
    ),
  );

  // Hard estop bypasses cloud LLM and hits ESTOP over WS + REST.
  const estopRes = await h.runUserTurnGuard("急停！");
  assert.equal(estopRes?.decision, "handled");
  assert.ok(h.httpCalls.some((c) => c.url.endsWith("/api/ebc/v1/estop")));
  assert.ok(h.wsConnections[0]!.parsedSent().some((m) => m.type === "estop"));

  await h.plugin.stop();
});

test("petrobot-x5 consumes all 10 WS BodyEvents with background_ambient face expressions and Layer 0 proposeAnnouncement", async () => {
  const h = createHarness();
  await h.plugin.start();
  await flushMicrotasks();

  assert.equal(SUPPORTED_BODY_EVENTS.length, 10);
  assert.ok(h.faceLeaseLayers.includes("background_ambient"));

  const sock = h.wsConnections[0]!;
  for (let i = 0; i < SUPPORTED_BODY_EVENTS.length; i++) {
    const evName = SUPPORTED_BODY_EVENTS[i]!;
    sock.pushJson({
      type: "event",
      event: evName,
      ts_ms: 1_700_000_000_000 + i * 1000,
      data: {
        guard_state: "HOLD",
        prev_guard_state: "HOLD",
        blocker: "virtual_bumper",
        near_obstacle_m: 0.21,
        count: 1,
        active_mode: "COMPANION_INTERACT",
        person_id: "p_mom",
        person_name: "妈妈",
        battery_pct: 15,
        latched: false,
      },
    });
  }
  await flushMicrotasks(12);

  assert.equal(h.proposals.length, 10);
  assert.equal(h.expressions.length, 10);

  for (const proposal of h.proposals) {
    assert.ok(typeof proposal.dedupeKey === "string" && proposal.dedupeKey.length > 0);
    assert.ok(proposal.urgencyHint !== undefined);
    assert.ok(typeof proposal.expressionHint === "string" && proposal.expressionHint.length > 0);
  }
  assert.equal(h.getState().recentEvents.length, 10);

  await h.plugin.stop();
});

test("petrobot-x5 vision face micro-turn enforces COMPANION_INTERACT+NORMAL gate, ±8° deadband, and >=400ms cooldown", async () => {
  const h = createHarness();
  await h.plugin.start();
  await flushMicrotasks();

  const sock = h.wsConnections[0]!;
  const makeFrame = (offsetX: number, offsetY = 0.05): DeviceCameraFacesFrame => ({
    width: 320,
    height: 180,
    facing: "front",
    capturedAtMs: Date.now(),
    hfovDeg: 60,
    faces: [{ trackId: 1, offsetX, offsetY, width: 0.25, height: 0.35, confidence: 0.95 }],
  });

  // 1. Inside ±8° deadband (offsetX = 0.2 => -6°): updates gaze ONLY, zero wheel turns.
  const expressFrames = () => sock.parsedSent().filter((m) => m.type === "express");
  await h.emitCameraFrame(makeFrame(0.2, 0.1));
  assert.equal(h.gazes.length, 1);
  assert.deepEqual(h.gazes[0], { x: 0.2, y: 0.1 });
  assert.equal(expressFrames().length, 0);

  // 2. Outside deadband (offsetX = -0.5 => +15° = +0.2618 rad): sends turn_to_bearing over WS with client_id.
  await h.emitCameraFrame(makeFrame(-0.5, 0.0));
  assert.equal(expressFrames().length, 1);
  assert.deepEqual(expressFrames()[0], {
    type: "express",
    op: "turn_to_bearing",
    delta_yaw_rad: Number(((15 * Math.PI) / 180).toFixed(4)),
    speed_scale: 1,
    client_id: DEFAULT_CLIENT_ID,
  });

  // 3. Within 400ms cooldown (+200ms): updates gaze ONLY, NO wheel turn.
  h.advanceTime(200);
  await h.emitCameraFrame(makeFrame(0.6, -0.1));
  assert.equal(expressFrames().length, 1);
  assert.deepEqual(h.gazes.at(-1), { x: 0.6, y: -0.1 });

  // 4. After >=400ms cooldown (+250ms => total +450ms): sends next turn_to_bearing (-18°).
  h.advanceTime(250);
  await h.emitCameraFrame(makeFrame(0.6, -0.1));
  assert.equal(expressFrames().length, 2);
  assert.deepEqual(expressFrames()[1], {
    type: "express",
    op: "turn_to_bearing",
    delta_yaw_rad: Number(((-18 * Math.PI) / 180).toFixed(4)),
    speed_scale: 1,
    client_id: DEFAULT_CLIENT_ID,
  });

  // 5. Blocked when guard_state != NORMAL (HOLD) or active_mode != COMPANION_INTERACT (NAV_LOCALIZE).
  h.advanceTime(1000);
  sock.pushJson({
    type: "state",
    data: { active_mode: "COMPANION_INTERACT", guard_state: "HOLD", estop: false, battery_pct: 80 },
  });
  await flushMicrotasks();
  await h.emitCameraFrame(makeFrame(-0.7, 0));
  assert.equal(expressFrames().length, 2);

  h.advanceTime(1000);
  sock.pushJson({
    type: "state",
    data: { active_mode: "NAV_LOCALIZE", guard_state: "NORMAL", estop: false, battery_pct: 80 },
  });
  await flushMicrotasks();
  await h.emitCameraFrame(makeFrame(-0.7, 0));
  assert.equal(expressFrames().length, 2);

  await h.plugin.stop();
});

test("X5WsTransport FED9 cliff packets parse cleanly via BodyRuntime.parseCliffPacket for attachBodyHazardGuard", () => {
  const triggered = parseCliffPacket(X5_CLIFF_TRIGGERED_HEX, 1000);
  assert.ok(triggered !== null);
  assert.equal(triggered.anyTriggered, true);
  assert.equal(triggered.flTriggered, true);
  assert.equal(triggered.frTriggered, true);

  const cleared = parseCliffPacket(X5_CLIFF_CLEAR_HEX, 2000);
  assert.ok(cleared !== null);
  assert.equal(cleared.anyTriggered, false);
});

test("BodyRuntime x5_ws mode connects over X5WsTransport, reports calibrated, and forwards drive/cliff", async () => {
  const sentFrames: string[] = [];
  let openedUrl = "";
  const listeners = new Map<string, Set<(e: X5WebSocketEventLike) => void>>();
  const mockSocket: X5WebSocketLike = {
    readyState: 1,
    send(data: string) {
      sentFrames.push(data);
    },
    close() {},
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
  };
  const emitMessage = (payload: Record<string, unknown>) => {
    const raw = JSON.stringify(payload);
    for (const fn of listeners.get("message") ?? []) {
      fn({ data: raw });
    }
  };

  const vaultStore = new Map<string, string>();
  const vault: Vault = {
    get: (k) => vaultStore.get(k) ?? "",
    set: (k, v) => {
      vaultStore.set(k, v);
    },
    remove: (k) => {
      vaultStore.delete(k);
    },
  };
  const body = new BodyRuntime({
    vault,
    x5WebSocketFactory: (url) => {
      openedUrl = url;
      return mockSocket;
    },
  });

  await body.configure({
    mode: "x5_ws",
    x5Host: "192.168.2.37",
    x5Port: 18095,
    x5Token: "tok123",
    autoConnect: false,
  });
  assert.equal(body.isTransportCalibrated(), true);

  const snap = await body.connect();
  assert.equal(openedUrl, "ws://192.168.2.37:18095/ws/ebc/v1?token=tok123");
  assert.equal(snap.connected, true);
  assert.equal(snap.isDocked, true);
  assert.equal(snap.permission, "granted");

  emitMessage({
    type: "state",
    data: { guard_state: "NORMAL", battery_pct: 84, cliff_blocking: false },
  });
  await body.readPowerStatus();
  assert.equal(body.status().powerStatus?.batteryPercent, 84);

  await body.setDriveVector(50, -25);
  assert.ok(
    sentFrames.some((raw) => {
      const parsed = JSON.parse(raw) as { type?: string; u_lin?: number; u_ang?: number };
      return parsed.type === "teleop" && (parsed.u_lin ?? 0) > 0 && (parsed.u_ang ?? 0) < 0;
    }),
    `Expected teleop frame in sentFrames: ${JSON.stringify(sentFrames)}`,
  );

  emitMessage({
    type: "event",
    event: "SOMATIC_OBSTACLE_STOP",
    data: {},
  });
  assert.equal(body.latestCliffState()?.anyTriggered, true);

  await body.disconnect();
});

test("BodyRuntime x5_ws auto-scans LAN robots and aligns protocol/ws_path/auth before connecting", async () => {
  const openedUrls: string[] = [];
  const listeners = new Map<string, Set<(e: X5WebSocketEventLike) => void>>();
  const mockSocket: X5WebSocketLike = {
    readyState: 1,
    send() {},
    close() {},
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
  };
  const vaultStore = new Map<string, string>();
  const vault: Vault = {
    get: (k) => vaultStore.get(k) ?? "",
    set: (k, v) => {
      vaultStore.set(k, v);
    },
    remove: (k) => {
      vaultStore.delete(k);
    },
  };

  const body = new BodyRuntime({
    vault,
    x5WebSocketFactory: (url) => {
      openedUrls.push(url);
      return mockSocket;
    },
    discoverX5Robots: async () =>
      JSON.stringify({
        ok: true,
        local_ip: "192.168.3.30",
        scanned: 255,
        robots: [
          {
            host: "192.168.3.88",
            port: 18095,
            robot_id: "x5-93376d30",
            hostname: "X5-1",
            display_name: "PetRobot X5 (X5-1)",
            protocol: "ebc/1",
            protocol_version: 1,
            ws_path: "/ws/ebc/v1",
            auth_required: false,
            active_mode: "COMPANION_INTERACT",
            battery_pct: 91,
            companion_permitted: true,
            rtt_ms: 12,
          },
          {
            host: "192.168.3.89",
            port: 18095,
            robot_id: "x5-future",
            hostname: "X5-v2",
            display_name: "PetRobot X5 (v2)",
            protocol: "ebc/2",
            protocol_version: 2,
            ws_path: "/ws/ebc/v2",
            auth_required: false,
            rtt_ms: 15,
          },
          {
            host: "192.168.3.90",
            port: 18095,
            robot_id: "x5-locked",
            hostname: "X5-Locked",
            display_name: "PetRobot X5 (Locked)",
            protocol: "ebc/1",
            protocol_version: 1,
            ws_path: "/ws/ebc/v1",
            auth_required: true,
            rtt_ms: 18,
          },
        ],
      }),
  });

  await body.configure({ mode: "x5_ws", autoConnect: false });
  const scanned = await body.scan(2500);
  assert.equal(scanned.scanCompleted, true);
  assert.equal(scanned.candidates.length, 3);
  assert.equal(scanned.candidates[0]?.id, "x5-ws://192.168.3.88:18095");
  assert.match(scanned.candidates[0]?.name ?? "", /X5-1.*91%/);

  // Protocol mismatch must be rejected cleanly before opening WS
  const badProto = await body.connect({ deviceId: "x5-ws://192.168.3.89:18095" });
  assert.equal(badProto.connected, false);
  assert.match(badProto.error ?? "", /协议不兼容/);
  assert.equal(openedUrls.length, 0);

  // Auth-required robot without token must prompt clearly
  const needAuth = await body.connect({ deviceId: "x5-ws://192.168.3.90:18095" });
  assert.equal(needAuth.connected, false);
  assert.match(needAuth.error ?? "", /访问令牌/);
  assert.equal(openedUrls.length, 0);

  // Aligned v1 robot connects and persists host/port
  const okSnap = await body.connect({ deviceId: "x5-ws://192.168.3.88:18095" });
  assert.equal(okSnap.connected, true);
  assert.equal(openedUrls[0], "ws://192.168.3.88:18095/ws/ebc/v1");
  assert.equal(body.configuration().x5Host, "192.168.3.88");
  assert.equal(body.configuration().x5Port, 18095);

  await body.disconnect();
});

test("ARCH-V3-25 multi-client lease coexistence: X-Client-Id/client_id, CONTROL_LEASE_HELD/409, force_takeover, release, and unconditional ESTOP", async () => {
  const h = createHarness({
    clientId: "super-looi-pro-max",
    initialLease: {
      active: true,
      holder_client_id: "rdk-agent-hub",
      remaining_sec: 14,
      ttl_sec: 15,
    },
  });

  await h.plugin.start();
  await flushMicrotasks();

  // Custom client_id is propagated on WS header and hello frame.
  assert.equal(h.getState().config.clientId, "super-looi-pro-max");
  assert.equal(h.wsConnectCalls[0]?.headers?.["X-Client-Id"], "super-looi-pro-max");
  assert.deepEqual(h.wsConnections[0]!.parsedSent()[0], {
    type: "hello",
    client_id: "super-looi-pro-max",
  });

  // Motion command while another client holds lease returns CONTROL_LEASE_HELD cleanly without throwing.
  const expressTool = h.getTaskTools().find((t) => t.name === "petrobot_express")!;
  const conflictRes = await expressTool.execute("c-lease-1", { op: "wiggle" });
  assert.equal(conflictRes.isError, false);
  assert.equal((conflictRes.details as any).accepted, false);
  assert.equal((conflictRes.details as any).reason_code, "CONTROL_LEASE_HELD");
  assert.equal(h.getState().leaseConflict?.holder_client_id, "rdk-agent-hub");
  assert.ok(h.getContextSummary().includes("rdk-agent-hub"));

  // acquire_lease without force_takeover surfaces 409 cleanly without throwing.
  const nonForce = await h.plugin.acquireControlLease();
  assert.equal(nonForce.ok, false);
  assert.equal(nonForce.status, 409);
  assert.equal(nonForce.reason_code, "CONTROL_LEASE_HELD");

  // ESTOP is NEVER gated by lease — succeeds immediately while rdk-agent-hub holds the lease.
  const estopTool = h.getTaskTools().find((t) => t.name === "petrobot_estop")!;
  const estopRes = await estopTool.execute("c-estop", {});
  assert.equal(estopRes.isError, false);
  assert.equal((estopRes.details as any).accepted, true);
  assert.ok(h.httpCalls.some((c) => c.url.endsWith("/api/ebc/v1/estop")));

  // Explicit force_takeover acquires lease, clears conflict, and allows subsequent step_move.
  await h.plugin.handleCommand({ type: "acquire_lease", forceTakeover: true });
  assert.equal(h.getState().controlLease?.holder_client_id, "super-looi-pro-max");
  assert.equal(h.getState().leaseConflict, null);
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/mgmt/v1/lease/acquire") &&
        (c.body as any)?.client_id === "super-looi-pro-max" &&
        (c.body as any)?.force_takeover === true,
    ),
  );

  const stepTool = h.getTaskTools().find((t) => t.name === "petrobot_step_move")!;
  const stepRes = await stepTool.execute("c-step", { dist_m: 0.25, lateral_m: 0.1, ttl_ms: 1200 });
  assert.equal(stepRes.isError, false);
  assert.equal((stepRes.details as any).accepted, true);
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/step_move") &&
        c.headers?.["X-Client-Id"] === "super-looi-pro-max" &&
        (c.body as any)?.client_id === "super-looi-pro-max" &&
        (c.body as any)?.dist_m === 0.25 &&
        (c.body as any)?.lateral_m === 0.1 &&
        (c.body as any)?.ttl_ms === 1200,
    ),
  );

  // Release lease cleanly.
  await h.plugin.handleCommand({ type: "release_lease" });
  assert.equal(h.getState().controlLease?.active, false);
  assert.ok(h.httpCalls.some((c) => c.url.endsWith("/api/mgmt/v1/lease/release")));

  await h.plugin.stop();
});

test("ARCH-V3-25 Policy SSOT round-trip (GET/PUT /api/mgmt/v1/policy) and graceful 404 fallback on legacy V2.0 robots", async () => {
  // 1. V3 robot with stateful /api/mgmt/v1/policy SSOT.
  const h = createHarness({
    initialPolicy: {
      schema_version: 1,
      speed_gear: "agile",
      speed_scale: 0.85,
      wake_auto_turn_enabled: true,
      keepout_enforced: false,
      mcp_groups: {
        read_state: true,
        map_nav: true,
        person_follow: true,
        mapless_roam: false,
        express_motion: true,
      },
    },
  });

  await h.plugin.start();
  await flushMicrotasks(10);

  // Pulled SSOT policy on connect -> speedPreset=agile (0.85), mapNav=true, maplessFollow=true, modeSwitch=false.
  assert.equal(h.getState().policySyncStatus, "synced");
  assert.equal(h.getState().config.speedPreset, "agile");
  assert.equal(h.getState().config.enabledCapabilities.mapNav, true);
  assert.equal(h.getState().config.enabledCapabilities.maplessFollow, true);
  assert.equal(h.getState().config.enabledCapabilities.modeSwitch, false);
  assert.equal(h.getState().config.enabledCapabilities.directExpress, true);
  assert.ok(h.getTaskTools().some((t) => t.name === "petrobot_goto_place"));
  assert.ok(h.getTaskTools().some((t) => t.name === "petrobot_follow_person"));
  assert.equal(h.getTaskTools().some((t) => t.name === "petrobot_set_activity"), false);

  // Updating speed gear and capability toggles pushes PUT /api/mgmt/v1/policy with 5-group flags & locked read_state=true.
  await h.plugin.handleCommand({ type: "update_config", speedPreset: "gentle" });
  await h.plugin.handleCommand({ type: "update_capabilities", patch: { modeSwitch: true, mapNav: false } });

  const putCalls = h.httpCalls.filter(
    (c) => c.method === "PUT" && c.url.endsWith("/api/mgmt/v1/policy"),
  );
  assert.ok(putCalls.length >= 2);
  const lastPut = putCalls.at(-1)!;
  assert.equal((lastPut.body as any).speed_gear, "gentle");
  assert.equal((lastPut.body as any).speed_scale, 0.45);
  assert.deepEqual((lastPut.body as any).mcp_groups, {
    read_state: true,
    map_nav: false,
    person_follow: true,
    mapless_roam: true,
    express_motion: true,
  });

  // Explicit syncPolicyFromRobot round-trip reads back the authoritative board policy.
  const synced = await h.plugin.syncPolicyFromRobot();
  assert.equal(synced.supported, true);
  assert.equal(synced.policy?.speed_gear, "gentle");
  assert.equal(synced.policy?.mcp_groups.map_nav, false);
  assert.equal(synced.policy?.mcp_groups.mapless_roam, true);
  assert.equal(synced.policy?.mcp_groups.read_state, true);

  await h.plugin.stop();

  // 2. Legacy V2.0 robot returning HTTP 404 on /api/mgmt/v1/* degrades gracefully with zero errors.
  const v2 = createHarness({ legacyV2: true });
  await v2.plugin.start();
  await flushMicrotasks(10);

  assert.equal(v2.getState().policySyncStatus, "legacy_local");
  assert.equal(v2.ctx.getLastError(), undefined);

  // Speed preset & capability toggles still work locally without crashing when PUT returns 404.
  await v2.plugin.handleCommand({ type: "update_config", speedPreset: "high" });
  await v2.plugin.handleCommand({ type: "update_capabilities", patch: { mapNav: true } });
  assert.equal(v2.getState().config.speedPreset, "high");
  assert.equal(v2.getState().config.enabledCapabilities.mapNav, true);
  assert.equal(v2.getState().policySyncStatus, "legacy_local");

  // Legacy V2.0 fallback for manual enroll_person, list_places, and cancel_task.
  await v2.plugin.handleCommand({ type: "enroll_person", displayName: "爷爷" });
  assert.ok(
    v2.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/intent") &&
        (c.body as any)?.intent === "enroll_person" &&
        (c.body as any)?.display_name === "爷爷",
    ),
  );

  const listPlacesTool = v2.getTaskTools().find((t) => t.name === "petrobot_list_places")!;
  const placesFallback = await listPlacesTool.execute("v2-p1", {});
  assert.equal((placesFallback.details as any).ok, true);
  assert.equal((placesFallback.details as any).legacy_fallback, true);

  const cancelTool = v2.getTaskTools().find((t) => t.name === "petrobot_cancel_task")!;
  const cancelFallback = await cancelTool.execute("v2-c1", { reason: "user_stop" });
  assert.equal((cancelFallback.details as any).ok, true);
  assert.equal((cancelFallback.details as any).legacy_fallback, true);

  await v2.plugin.stop();
});

test("ARCH-V3-25 bounded step_move, place CRUD tools, management helpers, and non-strafe chassis gating", async () => {
  const h = createHarness({
    initialCapabilities: {
      protocol: "ebc/1",
      chassis_type: "ackermann",
      can_spin_in_place: false,
      can_strafe: false,
      has_head_gimbal: false,
      world_knowledge: {
        places: ["客厅"],
        persons: [{ id: "p_mom", name: "妈妈", anchor_count: 3 }],
      },
    },
  });
  await h.plugin.start();
  await flushMicrotasks();
  await h.plugin.handleCommand({ type: "update_capabilities", patch: { mapNav: true } });

  const tools = h.getTaskTools();
  const stepTool = tools.find((t) => t.name === "petrobot_step_move")!;

  // Out-of-bounds dist_m (> 0.50m) and ttl_ms (> 3000ms) are rejected locally before hitting the wire.
  const tooFar = await stepTool.execute("s1", { dist_m: 0.8, ttl_ms: 1000 });
  assert.equal((tooFar.details as any).accepted, false);
  assert.equal((tooFar.details as any).reason_code, "STEP_MOVE_OUT_OF_RANGE");

  const tooLong = await stepTool.execute("s2", { dist_m: 0.2, ttl_ms: 4500 });
  assert.equal((tooLong.details as any).accepted, false);
  assert.equal((tooLong.details as any).reason_code, "STEP_MOVE_OUT_OF_RANGE");

  // Non-strafe chassis rejects lateral_m != 0 cleanly.
  const noStrafe = await stepTool.execute("s3", { dist_m: 0.1, lateral_m: 0.2, ttl_ms: 1000 });
  assert.equal((noStrafe.details as any).accepted, false);
  assert.equal((noStrafe.details as any).reason_code, "STRAFE_UNSUPPORTED");

  // Valid forward step_move passes through with speed_scale & client_id.
  const validStep = await stepTool.execute("s4", { dist_m: 0.3, ttl_ms: 1500 });
  assert.equal((validStep.details as any).accepted, true);

  // Place CRUD tools (list / save / delete) and cancel_task hit /api/mgmt/v1/* cleanly.
  const saveTool = tools.find((t) => t.name === "petrobot_save_place")!;
  const saveRes = await saveTool.execute("p1", { name: "猫窝", category: "poi" });
  assert.equal((saveRes.details as any).ok, true);
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.method === "POST" &&
        c.url.endsWith("/api/mgmt/v1/places") &&
        (c.body as any)?.name === "猫窝" &&
        (c.body as any)?.use_current_pose === true,
    ),
  );

  const listTool = tools.find((t) => t.name === "petrobot_list_places")!;
  const listRes = await listTool.execute("p2", {});
  assert.equal((listRes.details as any).ok, true);
  assert.ok((listRes.details as any).places.some((p: any) => p.name === "猫窝"));
  assert.equal((listRes.details as any).keepout_enforced, false);

  const delTool = tools.find((t) => t.name === "petrobot_delete_place")!;
  const delRes = await delTool.execute("p3", { name: "猫窝" });
  assert.equal((delRes.details as any).ok, true);

  const cancelTool = tools.find((t) => t.name === "petrobot_cancel_task")!;
  const cancelRes = await cancelTool.execute("t1", { reason: "changed_mind" });
  assert.equal((cancelRes.details as any).ok, true);
  assert.ok(h.httpCalls.some((c) => c.url.endsWith("/api/mgmt/v1/tasks/cancel")));

  // Management plane helpers: map/status, places, persons (rename/delete).
  await h.plugin.handleCommand({ type: "refresh_management" });
  assert.equal(h.getState().mapStatus?.db_fingerprint, "fp_abc123");
  assert.equal(h.getState().mapStatus?.keepout_enforced, false);

  await h.plugin.handleCommand({ type: "rename_person", personId: "p_mom", name: "老妈" });
  assert.ok(
    h.httpCalls.some(
      (c) => c.method === "PATCH" && c.url.endsWith("/api/mgmt/v1/persons/p_mom") && (c.body as any)?.name === "老妈",
    ),
  );
  await h.plugin.handleCommand({ type: "delete_person", personId: "p_alex" });
  assert.ok(
    h.httpCalls.some((c) => c.method === "DELETE" && c.url.endsWith("/api/mgmt/v1/persons/p_alex")),
  );

  await h.plugin.stop();
});

test("Sprint 2: X5 default speed gear is high (1.0 m/s), hardware capabilities block head/light, and voice schema/prompts prune unavailable hardware", async () => {
  assert.equal(DEFAULT_SPEED_PRESET, "high");

  const slots = new Map<string, string>();
  const vault: Vault = {
    get: (k) => slots.get(k) ?? "",
    set: (k, v) => {
      slots.set(k, v);
    },
    remove: (k) => {
      slots.delete(k);
    },
  };
  const body = new BodyRuntime({ vault });
  const initStatus = body.status();
  assert.equal(initStatus.mode, "x5_ws");
  assert.equal(initStatus.hardwareCapabilities.headPitch, false);
  assert.equal(initStatus.hardwareCapabilities.fillLight, false);
  assert.equal(initStatus.hardwareCapabilities.mapBuilding, true);
  assert.equal(initStatus.hardwareCapabilities.mapSnapshot, true);

  const headRej = await body.control({ action: "head_up" });
  assert.equal(headRej.status, "rejected");
  assert.ok(headRej.reason?.includes("HARDWARE_CAPABILITY_UNSUPPORTED"));

  const lightRej = await body.control({ action: "light_on" });
  assert.equal(lightRej.status, "rejected");
  assert.ok(lightRej.reason?.includes("HARDWARE_CAPABILITY_UNSUPPORTED"));

  await body.configure({ mode: "simulation" });
  const simCaps = body.hardwareCapabilities();
  assert.equal(simCaps.headPitch, true);
  assert.equal(simCaps.fillLight, true);
  body.close();

  const prunedSchema = buildControlLooiBodySchema({ headPitch: false, fillLight: false });
  const actionEnum = prunedSchema.parameters.properties.action?.enum ?? [];
  assert.ok(!actionEnum.includes("head_up"));
  assert.ok(!actionEnum.includes("head_set"));
  assert.ok(!actionEnum.includes("light_on"));
  assert.ok(!actionEnum.includes("light_set"));
  assert.ok(actionEnum.includes("move"));
  assert.ok(actionEnum.includes("stop"));
  assert.equal(prunedSchema.parameters.properties.head_degrees, undefined);
  assert.equal(prunedSchema.parameters.properties.brightness, undefined);

  let controlCalled = false;
  const bodyTool = createControlLooiBody({
    bodyCapabilities: () => ({ headPitch: false, fillLight: false }),
    controlBody: async () => {
      controlCalled = true;
      return { status: "verified" };
    },
  });
  const blockedHead = (await bodyTool.execute({ action: "head_up" })) as Record<string, unknown>;
  assert.equal(blockedHead.code, "HARDWARE_CAPABILITY_UNSUPPORTED");
  const blockedLight = (await bodyTool.execute({ action: "light_on" })) as Record<string, unknown>;
  assert.equal(blockedLight.code, "HARDWARE_CAPABILITY_UNSUPPORTED");
  assert.equal(controlCalled, false);

  const ambient = buildVoiceAmbientContext({
    bodyConnected: true,
    bodyCapabilities: { headPitch: false, fillLight: false },
  });
  assert.ok(ambient.includes("不支持抬头/低头俯仰"));
  assert.ok(ambient.includes("机载补光灯"));

  const prompt = voiceInstructions("zh-CN", false, { headPitch: false, fillLight: false });
  assert.ok(prompt.includes("无抬头/低头俯仰和机载补光灯硬件"));
  assert.ok(prompt.includes("严禁调用或承诺执行这些动作"));

  const defaultPrompt = voiceInstructions("zh-CN", false);
  assert.ok(defaultPrompt.includes("仅用户操作机器人自身抬头、移动、补光灯或查电量时调 control_looi_body"));
});

test("Sprint 2: DeepanoBot plugin handles set_map_mode, get_map_snapshot, and reset_map", async () => {
  const h = createHarness();
  await h.plugin.start();
  await h.plugin.handleCommand({ type: "set_map_mode", mode: "LIFELONG_EXPLORE_EXHAUSTIVE" });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.method === "POST" &&
        c.url.endsWith("/api/mgmt/v1/map/mode") &&
        (c.body as any)?.mode === "LIFELONG_EXPLORE_EXHAUSTIVE",
    ),
  );
  await h.plugin.handleCommand({ type: "get_map_snapshot", maxDim: 512 });
  assert.ok(
    h.httpCalls.some(
      (c) => c.method === "GET" && c.url.includes("/api/mgmt/v1/map/snapshot?"),
    ),
  );
  await h.plugin.handleCommand({ type: "reset_map", confirm: "RESET_MAP" });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.method === "POST" &&
        c.url.endsWith("/api/mgmt/v1/map/reset") &&
        (c.body as any)?.confirm === "RESET_MAP",
    ),
  );
  await h.plugin.stop();
});

test("iOS QuickJS fix: createX5WebSocketFactory connects BodyRuntime x5_ws without globalThis.WebSocket", async () => {
  const mockWs = new MockPluginWs();
  const factory = createX5WebSocketFactory(async () => mockWs);
  const slots = new Map<string, string>();
  const vault: Vault = {
    get: (k) => slots.get(k) ?? "",
    set: (k, v) => {
      slots.set(k, v);
    },
    remove: (k) => {
      slots.delete(k);
    },
  };
  const body = new BodyRuntime({ vault, x5WebSocketFactory: factory });
  await body.configure({ mode: "x5_ws", x5Host: "192.168.2.37", x5Port: 18095 });
  const snap = await body.connect({
    deviceId: "x5-ws://192.168.2.37:18095",
    deviceName: "PetRobot X5 (192.168.2.37)",
  });
  assert.equal(snap.connected, true);
  assert.equal(snap.error, null);
  mockWs.pushJson({
    type: "hello",
    protocol: "ebc/1",
    protocol_version: 1,
    display_name: "PetRobot X5-1",
    capabilities: {
      has_head_gimbal: false,
      has_fill_light: false,
      hardware_capabilities: { head_pitch: false, fill_light: false, map_building: true },
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(body.status().hardwareCapabilities.headPitch, false);
  assert.equal(body.status().hardwareCapabilities.fillLight, false);
  body.close();
});

test("Roadtest audit Bucket 4+5: voice omits control_looi_body on x5_ws, local stop triggers estop on accepted=false, unchanged preserves map, joystick suppresses face turn", async () => {
  const x5VoiceTools = createVoiceToolDefinitions({
    requestTask: async () => ({ status: "ok" }) as any,
    controlBody: async () => ({ status: "verified" }) as any,
    bodyCapabilities: () => ({ headPitch: false, fillLight: false, mapBuilding: true }),
  });
  assert.equal(
    x5VoiceTools.some((t) => t.schema.name === "control_looi_body"),
    false,
  );

  const bleVoiceTools = createVoiceToolDefinitions({
    requestTask: async () => ({ status: "ok" }) as any,
    controlBody: async () => ({ status: "verified" }) as any,
    bodyCapabilities: () => ({ headPitch: true, fillLight: true, mapBuilding: false }),
  });
  assert.equal(
    bleVoiceTools.some((t) => t.schema.name === "control_looi_body"),
    true,
  );

  const h = createHarness({
    initialLease: {
      active: true,
      holder_client_id: "other-terminal",
      remaining_sec: 12,
      ttl_sec: 15,
    },
    body: {
      status: () => ({ motion: { speed: 40, turn: 0 } }) as any,
      subscribeStatus: () => () => {},
      pulse: async () => ({ status: "verified" }) as any,
      acquireServo: async () => ({}) as any,
    },
  });
  await h.plugin.start();

  // Local stop when another client holds lease returns accepted=false -> MUST trigger hardware ESTOP
  const stopResult = await h.runUserTurnGuard("停下来");
  assert.equal(stopResult?.decision, "handled");
  assert.ok(
    h.httpCalls.some((c) => c.method === "POST" && c.url.endsWith("/api/ebc/v1/estop")),
    "expected triggerEstop fallback when sendIntent({intent:'idle'}) returns accepted:false",
  );

  // Active local joystick motion suppresses FaceMicroTurnController wheel turn
  const wsBefore = h.wsConnections[0]?.sent.length ?? 0;
  await h.emitCameraFrame({
    width: 640,
    height: 480,
    facing: "front",
    capturedAtMs: Date.now(),
    faces: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.2, offsetX: -0.6, offsetY: 0, confidence: 0.95 }],
  });
  const wsAfter = h.wsConnections[0]?.sent.slice(wsBefore) ?? [];
  assert.equal(
    wsAfter.some((raw) => raw.includes("turn_to_bearing")),
    false,
  );

  // HTTP 200 {has_map: true, unchanged: true} must NOT overwrite cached mapSnapshot
  const clientAny = (h.plugin as any).client;
  const origGetMap = clientAny.getMapSnapshot.bind(clientAny);
  let callNum = 0;
  clientAny.getMapSnapshot = async () => {
    callNum += 1;
    if (callNum === 1) {
      return {
        ok: true,
        has_map: true,
        unchanged: false,
        crc: 12345,
        image_data_uri: "data:image/png;base64,AAAA",
      };
    }
    return { ok: true, has_map: true, unchanged: true, crc: 12345 };
  };
  await h.plugin.handleCommand({ type: "get_map_snapshot" });
  assert.equal(h.getState().mapSnapshot?.image_data_uri, "data:image/png;base64,AAAA");
  await h.plugin.handleCommand({ type: "get_map_snapshot", sinceCrc: "12345" });
  assert.equal(h.getState().mapSnapshot?.image_data_uri, "data:image/png;base64,AAAA");
  clientAny.getMapSnapshot = origGetMap;

  await h.plugin.stop();
});

test("P0 chassis config alignment: locked safety switches, HTTP 400 error surfacing, two-way clientId sync, and x5_ws auto-reconnect", async () => {
  const syncedPatches: Array<Record<string, unknown>> = [];
  const h = createHarness({
    body: {
      status: () => ({ motion: { speed: 0, turn: 0 } }) as any,
      subscribeStatus: () => () => {},
      pulse: async () => ({ status: "verified" }) as any,
      acquireServo: async () => ({}) as any,
      x5Endpoint: () => ({
        host: "192.168.3.44",
        port: 18095,
        clientId: "super-looi-deepanobot",
        mode: "x5_ws",
        connected: true,
      }),
      syncX5Config: async (patch) => {
        syncedPatches.push(patch as Record<string, unknown>);
      },
    },
  });
  await h.plugin.start();

  // P0-5: queryState and safetyStop stay locked true even when patched false
  await h.plugin.handleCommand({
    type: "update_capabilities",
    patch: { queryState: false, safetyStop: false, mapNav: true },
  });
  assert.equal(h.getState().config.enabledCapabilities.queryState, true);
  assert.equal(h.getState().config.enabledCapabilities.safetyStop, true);
  assert.equal(h.getState().config.enabledCapabilities.mapNav, true);

  // P0-1: updating clientId/apiToken syncs back to BodyRuntime so same device never self-locks lease
  await h.plugin.handleCommand({
    type: "update_config",
    clientId: "ios-phone-main",
    apiToken: "tok-abc",
  });
  assert.ok(
    syncedPatches.some((p) => p.x5ClientId === "ios-phone-main" && p.x5Token === "tok-abc"),
    "expected update_config to push clientId & token back to BodyRuntime.syncX5Config",
  );

  // P0-4: save_place returning ok=false / HTTP 400 MUST throw instead of faking success
  const clientAny = (h.plugin as any).client;
  const origSavePlace = clientAny.savePlace.bind(clientAny);
  clientAny.savePlace = async () => ({
    ok: false,
    accepted: false,
    status: 400,
    reason_code: "MAP_POSE_INVALID",
    message: "当前位姿无效，无法标记地点",
  });
  await assert.rejects(
    () => h.plugin.handleCommand({ type: "save_place", name: "厨房", useCurrentPose: true }),
    /当前位姿无效/,
  );
  clientAny.savePlace = origSavePlace;
  await h.plugin.stop();

  // P0-6: BodyRuntime x5_ws auto-reconnects after unexpected WS drop when autoConnect=true
  let openCount = 0;
  let activeSocket: any = null;
  const wsFactory = () => {
    openCount += 1;
    const listeners = new Map<string, Set<(ev: any) => void>>();
    const sock = {
      readyState: 0,
      send(raw: string) {
        if (raw.includes('"hello"')) {
          setTimeout(() => {
            listeners.get("message")?.forEach((fn) =>
              fn({
                data: JSON.stringify({
                  type: "hello",
                  protocol: "ebc/1",
                  protocol_version: 1,
                  display_name: "PetRobot X5-1",
                  calibrated: true,
                  deadzone: 0,
                }),
              }),
            );
          }, 5);
        }
      },
      close() {
        this.readyState = 3;
      },
      addEventListener(type: string, fn: (ev: any) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (ev: any) => void) {
        listeners.get(type)?.delete(fn);
      },
      emitDrop() {
        this.readyState = 3;
        listeners.get("close")?.forEach((fn) => fn({ code: 1006, reason: "wifi_drop" }));
      },
    };
    activeSocket = sock;
    setTimeout(() => {
      sock.readyState = 1;
      listeners.get("open")?.forEach((fn) => fn({}));
    }, 5);
    return sock;
  };
  const { BodyRuntime } = await import("../runtime/body");
  const rt = new BodyRuntime({
    vault: { get: () => null, set: () => {}, delete: () => {} } as any,
    reconnectBackoffMs: [30, 60],
    x5WebSocketFactory: wsFactory as any,
  });
  await rt.configure({ mode: "x5_ws", x5Host: "192.168.3.44", x5Port: 18095, autoConnect: true });
  await rt.connect({ deviceId: "x5-ws://192.168.3.44:18095", deviceName: "X5-1" });
  assert.equal(rt.status().connected, true);
  assert.equal(openCount, 1);

  activeSocket.emitDrop();
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(openCount >= 2, `expected x5_ws auto-reconnect after drop, got openCount=${openCount}`);
  assert.equal(rt.status().connected, true);
  await rt.close();
});
