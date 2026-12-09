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
  DEFAULT_X5_HOST,
  DEFAULT_X5_PORT,
  type EbcCapabilities,
  type EbcState,
  type PetRobotX5State,
} from "../plugins/petrobot-x5/contracts.js";
import { SUPPORTED_BODY_EVENTS } from "../plugins/petrobot-x5/runtime/events.js";
import {
  PetRobotX5Plugin,
  matchLocalStopCommand,
  petrobotX5Definition,
} from "../plugins/petrobot-x5/runtime/index.js";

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
  body?: Partial<PluginBodyCapability>;
}): TestHarness {
  const def = petrobotX5Definition();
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

    if (url.endsWith("/api/ebc/v1/capabilities")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(liveCaps) };
    }
    if (url.endsWith("/api/ebc/v1/state")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(liveState) };
    }
    if (url.endsWith("/api/ebc/v1/estop")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ accepted: true, estop: true }) };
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
  const defaultNames = ["petrobot_express", "petrobot_estop", "petrobot_get_state"];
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
    "petrobot_follow_person",
    "petrobot_set_activity",
    "petrobot_express",
    "petrobot_estop",
    "petrobot_get_state",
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

  // Raw drive tool must NEVER be exposed to LLM.
  assert.equal(taskTools.some((t) => /drive/i.test(t.name)), false);
  assert.equal(voiceTools.some((t) => /drive/i.test(t.name)), false);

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

  // Execute semantic tools and verify REST payloads.
  const gotoTool = taskTools.find((t) => t.name === "petrobot_goto_place")!;
  await gotoTool.execute("c1", { place: "客厅" });
  const gotoCall = h.httpCalls.find(
    (c) => c.url.endsWith("/api/ebc/v1/intent") && (c.body as any)?.intent === "goto_place",
  );
  assert.deepEqual(gotoCall?.body, { intent: "goto_place", place: "客厅" });

  const followTool = taskTools.find((t) => t.name === "petrobot_follow_person")!;
  await followTool.execute("c2", { person_name: "妈妈" });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/intent") &&
        (c.body as any)?.intent === "follow_person" &&
        (c.body as any)?.person_name === "妈妈",
    ),
  );

  // Manual person enrollment command from Settings UI works without exposing voice enroll tool.
  await h.plugin.handleCommand({ type: "enroll_person", displayName: "爸爸" });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/intent") &&
        (c.body as any)?.intent === "enroll_person" &&
        (c.body as any)?.display_name === "爸爸",
    ),
  );

  // Safe activity switcher allows idle/interact and rejects high-risk explore/roam from voice LLM.
  const actTool = taskTools.find((t) => t.name === "petrobot_set_activity")!;
  const exploreRes = await actTool.execute("c4a", { activity: "explore" });
  assert.equal((exploreRes as any).details.accepted, false);
  assert.equal((exploreRes as any).details.reason_code, "INVALID_ACTIVITY");

  await actTool.execute("c4b", { activity: "idle" });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/intent") &&
        (c.body as any)?.intent === "set_activity" &&
        (c.body as any)?.activity === "idle",
    ),
  );

  // Human-fixed speed preset scales express micro-motions (standard=0.7, slow=0.4).
  const expressTool = taskTools.find((t) => t.name === "petrobot_express")!;
  await expressTool.execute("c5", { op: "wiggle", intensity: 0.7, ttl_ms: 900 });
  assert.ok(
    h.httpCalls.some(
      (c) =>
        c.url.endsWith("/api/ebc/v1/express") &&
        (c.body as any)?.op === "wiggle" &&
        (c.body as any)?.ttl_ms === 900 &&
        (c.body as any)?.speed_scale === 0.7,
    ),
  );
  await h.plugin.handleCommand({ type: "update_config", speedPreset: "slow" });
  await h.getTaskTools().find((t) => t.name === "petrobot_express")!.execute("c5b", { op: "wiggle" });
  assert.ok(
    h.httpCalls.some(
      (c) => c.url.endsWith("/api/ebc/v1/express") && (c.body as any)?.speed_scale === 0.4,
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
  await h.emitCameraFrame(makeFrame(0.2, 0.1));
  assert.equal(h.gazes.length, 1);
  assert.deepEqual(h.gazes[0], { x: 0.2, y: 0.1 });
  assert.equal(sock.parsedSent().length, 0);

  // 2. Outside deadband (offsetX = -0.5 => +15° = +0.2618 rad): sends turn_to_bearing over WS.
  await h.emitCameraFrame(makeFrame(-0.5, 0.0));
  assert.equal(sock.parsedSent().length, 1);
  assert.deepEqual(sock.parsedSent()[0], {
    type: "express",
    op: "turn_to_bearing",
    delta_yaw_rad: Number(((15 * Math.PI) / 180).toFixed(4)),
    speed_scale: 0.7,
  });

  // 3. Within 400ms cooldown (+200ms): updates gaze ONLY, NO wheel turn.
  h.advanceTime(200);
  await h.emitCameraFrame(makeFrame(0.6, -0.1));
  assert.equal(sock.parsedSent().length, 1);
  assert.deepEqual(h.gazes.at(-1), { x: 0.6, y: -0.1 });

  // 4. After >=400ms cooldown (+250ms => total +450ms): sends next turn_to_bearing (-18°).
  h.advanceTime(250);
  await h.emitCameraFrame(makeFrame(0.6, -0.1));
  assert.equal(sock.parsedSent().length, 2);
  assert.deepEqual(sock.parsedSent()[1], {
    type: "express",
    op: "turn_to_bearing",
    delta_yaw_rad: Number(((-18 * Math.PI) / 180).toFixed(4)),
    speed_scale: 0.7,
  });

  // 5. Blocked when guard_state != NORMAL (HOLD) or active_mode != COMPANION_INTERACT (NAV_LOCALIZE).
  h.advanceTime(1000);
  sock.pushJson({
    type: "state",
    data: { active_mode: "COMPANION_INTERACT", guard_state: "HOLD", estop: false, battery_pct: 80 },
  });
  await flushMicrotasks();
  await h.emitCameraFrame(makeFrame(-0.7, 0));
  assert.equal(sock.parsedSent().length, 2);

  h.advanceTime(1000);
  sock.pushJson({
    type: "state",
    data: { active_mode: "NAV_LOCALIZE", guard_state: "NORMAL", estop: false, battery_pct: 80 },
  });
  await flushMicrotasks();
  await h.emitCameraFrame(makeFrame(-0.7, 0));
  assert.equal(sock.parsedSent().length, 2);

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
      return parsed.type === "drive" && (parsed.u_lin ?? 0) > 0 && (parsed.u_ang ?? 0) < 0;
    }),
    `Expected drive frame in sentFrames: ${JSON.stringify(sentFrames)}`,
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
