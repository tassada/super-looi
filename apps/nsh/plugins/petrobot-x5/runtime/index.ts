import type {
  DeviceCameraFacesFrame,
  FaceLease,
  PluginContext,
  PluginDefinition,
  PluginRuntime,
  PluginStorage,
  UserTurnBailResult,
} from "../../../runtime/plugins/contracts.js";
import {
  DEFAULT_ENABLE_FACE_TRACKING,
  DEFAULT_X5_HOST,
  DEFAULT_X5_PORT,
  type EbcBodyEvent,
  type EbcCapabilities,
  type EbcState,
  type PetRobotX5Command,
  type PetRobotX5Config,
  type PetRobotX5EventLogEntry,
  type PetRobotX5State,
} from "../contracts.js";
import { petrobotX5Manifest } from "../manifest.js";
import { EbcClient, type EbcFetchFn } from "./ebc-client.js";
import { mapBodyEventToReaction } from "./events.js";
import { FaceMicroTurnController, type FaceMicroTurnOutcome } from "./face-tracking.js";
import { createPetRobotTools } from "./tools.js";

const STORAGE_HOST = "x5Host";
const STORAGE_PORT = "x5Port";
const STORAGE_ENABLE_FACE_TRACKING = "enableFaceTracking";
const SECRET_API_TOKEN = "apiToken";
const MAX_RECENT_EVENTS = 20;

const HARD_ESTOP_RE =
  /^(?:(?:hey\s+)?(?:looi|洛伊|小智|机器人)[\s,，:：]*)?(?:急停|紧急停止|紧急停车|马上停(?:下|车)?|立刻停(?:下|车)?|emergency\s*stop|e-?stop)[!！。.?？\s]*$/iu;

const SOFT_STOP_RE =
  /^(?:(?:hey\s+)?(?:looi|洛伊|小智|机器人)[\s,，:：]*)?(?:请|快|先)?(?:停下(?:来)?|停一下|停住|停止(?:移动|运动|跟随|导航)?|别动(?:了)?|不要动(?:了)?|站住|原地停下|stop(?:\s+(?:moving|now|please|robot))?|halt|freeze|don't\s+move)[!！。.?？\s]*$/iu;

export type LocalStopInterceptKind = "estop" | "idle" | null;

export function matchLocalStopCommand(text: string): LocalStopInterceptKind {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 48) return null;
  if (HARD_ESTOP_RE.test(trimmed)) return "estop";
  if (SOFT_STOP_RE.test(trimmed)) return "idle";
  return null;
}

function parsePort(raw: unknown, fallback = DEFAULT_X5_PORT): number {
  const num = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
  if (Number.isInteger(num) && num > 0 && num <= 65535) return num;
  return fallback;
}

function parseBoolean(raw: unknown, fallback = DEFAULT_ENABLE_FACE_TRACKING): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (clean === "true" || clean === "1" || clean === "yes") return true;
    if (clean === "false" || clean === "0" || clean === "no") return false;
  }
  return fallback;
}

function readStoredConfig(storage: PluginStorage, hasApiToken = false): PetRobotX5Config {
  const host = String(storage.get<string>(STORAGE_HOST) ?? DEFAULT_X5_HOST).trim() || DEFAULT_X5_HOST;
  const port = parsePort(storage.get<number | string>(STORAGE_PORT), DEFAULT_X5_PORT);
  const enableFaceTracking = parseBoolean(
    storage.get<boolean | string>(STORAGE_ENABLE_FACE_TRACKING),
    DEFAULT_ENABLE_FACE_TRACKING,
  );
  return {
    x5Host: host,
    x5Port: port,
    hasApiToken,
    enableFaceTracking,
  };
}

export function buildRobotContextSummary(state: PetRobotX5State): string {
  const hostLabel = `${state.config.x5Host}:${state.config.x5Port}`;
  const rState = state.robotState;
  const caps = state.capabilities;

  const places = caps?.world_knowledge?.places ?? [];
  const persons = caps?.world_knowledge?.persons ?? [];

  const mode = rState?.active_mode ?? "OFFLINE";
  const guard = rState?.guard_state ?? "UNKNOWN";
  const battery =
    typeof rState?.battery_pct === "number" && rState.battery_pct >= 0
      ? `${rState.battery_pct}%`
      : "未知";
  const estopTag = rState?.estop ? " | ESTOP=ON" : "";
  const blockerTag = rState?.blocker ? ` | 阻断=${rState.blocker}` : "";

  const placesText = places.length > 0 ? places.join("、") : "暂无已标注房间";
  const personsText =
    persons.length > 0
      ? persons.map((p) => (p.name ? `${p.name}(${p.id})` : p.id)).join("、")
      : "暂无已建档成员";

  return [
    `[PetRobot X5] 连接=${state.connectionState} (${hostLabel})`,
    `模式=${mode} | 安全态=${guard} | 电量=${battery}${estopTag}${blockerTag}`,
    `已知房间(places): ${placesText}`,
    `已建档家庭成员(persons): ${personsText}`,
  ].join("\n");
}

export interface PetRobotX5PluginOptions {
  readonly fetchFn?: EbcFetchFn;
  readonly now?: () => number;
  readonly reconnectDelaysMs?: readonly number[];
}

export function petrobotX5Definition(
  options?: PetRobotX5PluginOptions,
): PluginDefinition<PetRobotX5State, PetRobotX5Command> {
  return {
    manifest: petrobotX5Manifest,
    initialState: (storage) => ({
      config: readStoredConfig(storage, false),
      connectionState: "disconnected",
      capabilities: null,
      robotState: null,
      lastEvent: null,
      recentEvents: [],
      lastFaceTurnAtMs: null,
    }),
    create: (context) => new PetRobotX5Plugin(context, options),
  };
}

export default petrobotX5Definition;

export class PetRobotX5Plugin implements PluginRuntime<PetRobotX5Command, PetRobotX5State> {
  private readonly client: EbcClient;
  private readonly faceTracker: FaceMicroTurnController;
  private readonly now: () => number;
  private fallbackApiToken = "";
  private contextSlice?: ReturnType<NonNullable<PluginContext["ai"]>["useContextSlice"]>;
  private faceLease: FaceLease | null = null;
  private visionSub: { readonly previewSessionId: string; close(): void } | null = null;

  constructor(
    private readonly ctx: PluginContext<PetRobotX5State>,
    options: PetRobotX5PluginOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());

    // Sync initial secret presence flag without exposing token text in state.
    const existingToken = this.readApiToken();
    if (existingToken && !ctx.getState().config.hasApiToken) {
      ctx.setState((prev) => ({
        ...prev,
        config: { ...prev.config, hasApiToken: true },
      }));
    }

    this.client = new EbcClient({
      scope: ctx.scope,
      network: ctx.network,
      getTarget: () => {
        const cfg = this.ctx.getState().config;
        return {
          host: cfg.x5Host,
          port: cfg.x5Port,
          apiToken: this.readApiToken() || undefined,
        };
      },
      onConnectionStateChange: (connectionState, error) => {
        this.ctx.setState((prev) => {
          const next: PetRobotX5State = { ...prev, connectionState };
          this.contextSlice?.updateSummary(buildRobotContextSummary(next));
          return next;
        });
        if (error) {
          this.ctx.setLastError(error);
        } else if (connectionState === "connected") {
          this.ctx.setLastError(undefined);
        }
      },
      onCapabilities: (capabilities) => {
        this.ctx.setState((prev) => {
          const next: PetRobotX5State = { ...prev, capabilities };
          this.contextSlice?.updateSummary(buildRobotContextSummary(next));
          return next;
        });
      },
      onState: (robotState) => {
        this.ctx.setState((prev) => {
          const next: PetRobotX5State = { ...prev, robotState };
          this.contextSlice?.updateSummary(buildRobotContextSummary(next));
          return next;
        });
      },
      onBodyEvent: (event) => {
        void this.handleBodyEvent(event);
      },
      fetchFn: options.fetchFn,
      reconnectDelaysMs: options.reconnectDelaysMs,
    });

    this.faceTracker = new FaceMicroTurnController({
      isEnabled: () => this.ctx.getState().config.enableFaceTracking,
      getState: () => this.ctx.getState().robotState,
      getFaceLease: () => this.ensureFaceLease(),
      getDefaultHfovDeg: () => this.ctx.vision?.cameraHfovDeg?.("front"),
      sendTurnToBearing: (deltaYawRad) =>
        this.client.sendWsJson({
          type: "express",
          op: "turn_to_bearing",
          delta_yaw_rad: deltaYawRad,
        }),
      onTurnSent: (tsMs) => {
        this.ctx.setState((prev) => ({ ...prev, lastFaceTurnAtMs: tsMs }));
      },
      now: this.now,
    });
  }

  public async start(): Promise<void> {
    this.ensureFaceLease();

    if (this.ctx.ai) {
      this.contextSlice = this.ctx.ai.useContextSlice(
        {
          summary: buildRobotContextSummary(this.ctx.getState()),
          priority: 520,
        },
        this.ctx.scope,
      );

      const { taskTools, voiceTools } = createPetRobotTools({
        client: this.client,
        getCapabilities: () => this.ctx.getState().capabilities,
        getState: () => this.ctx.getState().robotState,
      });

      this.ctx.ai.useContribution(
        {
          taskTools: () => taskTools,
          voiceTools,
        },
        this.ctx.scope,
      );

      this.ctx.ai.interceptUserTurn(
        async ({ text }) => this.interceptLocalStopTurn(text),
        this.ctx.scope,
      );
    }

    this.client.start();
    await this.syncVisionSubscription();
  }

  public async stop(): Promise<void> {
    this.stopVisionSubscription();
    await this.client.stop();
    if (this.faceLease) {
      this.faceLease.release();
      this.faceLease = null;
    }
  }

  public async configure(values: Record<string, string>): Promise<void> {
    const patch: {
      x5Host?: string;
      x5Port?: number;
      apiToken?: string;
      enableFaceTracking?: boolean;
    } = {};
    if (typeof values.x5Host === "string" && values.x5Host.trim()) {
      patch.x5Host = values.x5Host.trim();
    }
    if (typeof values.x5Port === "string" && values.x5Port.trim()) {
      patch.x5Port = parsePort(values.x5Port, this.ctx.getState().config.x5Port);
    }
    if (typeof values.apiToken === "string") {
      patch.apiToken = values.apiToken;
    }
    if (typeof values.enableFaceTracking === "string") {
      patch.enableFaceTracking = parseBoolean(
        values.enableFaceTracking,
        this.ctx.getState().config.enableFaceTracking,
      );
    }
    await this.applyConfigUpdate(patch);
  }

  public async handleCommand(command: PetRobotX5Command): Promise<PetRobotX5State> {
    switch (command.type) {
      case "update_config":
        await this.applyConfigUpdate(command);
        return this.ctx.getState();
      case "reconnect":
        await this.client.reconnect();
        return this.ctx.getState();
      case "refresh_state":
        await this.client.refreshSnapshots();
        return this.ctx.getState();
      case "estop":
        await this.client.triggerEstop();
        return this.ctx.getState();
    }
  }

  /** Exposed for unit tests & direct vision stream forwarding. */
  public async handleCameraFacesFrame(
    frame: DeviceCameraFacesFrame,
  ): Promise<FaceMicroTurnOutcome> {
    return this.faceTracker.processFrame(frame);
  }

  private readApiToken(): string {
    const fromSecrets = this.ctx.secrets?.get(SECRET_API_TOKEN);
    if (typeof fromSecrets === "string") return fromSecrets.trim();
    return this.fallbackApiToken.trim();
  }

  private writeApiToken(token: string): boolean {
    const clean = token.trim();
    if (this.ctx.secrets) {
      if (clean) this.ctx.secrets.set(SECRET_API_TOKEN, clean);
      else this.ctx.secrets.delete(SECRET_API_TOKEN);
    }
    this.fallbackApiToken = clean;
    return clean.length > 0;
  }

  private ensureFaceLease(): FaceLease | null {
    if (!this.ctx.face) return null;
    if (!this.faceLease) {
      this.faceLease = this.ctx.face.acquireLease("background_ambient", this.ctx.scope);
    }
    return this.faceLease;
  }

  private async interceptLocalStopTurn(text: string): Promise<UserTurnBailResult> {
    const kind = matchLocalStopCommand(text);
    if (!kind) return undefined;

    const lease = this.ensureFaceLease();
    if (kind === "estop") {
      lease?.setExpression("task_warning");
      try {
        await this.client.triggerEstop();
      } catch {
        // Still bail immediately so cloud LLM cannot issue conflicting motion.
      }
      return {
        decision: "handled",
        spokenReply: "已紧急停车。",
        answer: "已触发紧急停车（ESTOP）。",
      };
    }

    // Soft local stop -> stop express + switch to IDLE immediately without waiting for cloud LLM.
    lease?.setExpression("interrupted");
    void this.client.sendWsJson({ type: "express", op: "stop" });
    try {
      await this.client.sendIntent({ intent: "idle" });
    } catch {
      // Fallback to ESTOP if intent endpoint is unreachable while robot might be moving.
      await this.client.triggerEstop().catch(() => {});
    }
    return {
      decision: "handled",
      spokenReply: "好的，已经停下来了。",
      answer: "已立即停止并切换至待机模式（IDLE）。",
    };
  }

  private async handleBodyEvent(event: EbcBodyEvent): Promise<void> {
    const mapped = mapBodyEventToReaction(event, this.now());
    if (!mapped) return;

    const lease = this.ensureFaceLease();
    lease?.setExpression(mapped.expression);

    const logEntry: PetRobotX5EventLogEntry = {
      event: mapped.eventType,
      tsMs: typeof event.ts_ms === "number" ? event.ts_ms : this.now(),
      expression: mapped.expression,
      summary: mapped.summary,
    };
    this.ctx.setState((prev) => ({
      ...prev,
      lastEvent: logEntry,
      recentEvents: [logEntry, ...prev.recentEvents].slice(0, MAX_RECENT_EVENTS),
    }));

    if (this.ctx.ai?.proposeAnnouncement) {
      try {
        await this.ctx.ai.proposeAnnouncement(mapped.proposal);
      } catch {
        // Isolate Layer 0 announcement errors from WS event consumption.
      }
    }
  }

  private async syncVisionSubscription(): Promise<void> {
    const enabled = this.ctx.getState().config.enableFaceTracking;
    if (!enabled) {
      this.stopVisionSubscription();
      return;
    }
    if (this.visionSub || !this.ctx.vision) return;
    if (this.ctx.vision.permissionStatus() !== "granted") return;

    try {
      this.visionSub = await this.ctx.vision.subscribeFrames(
        {
          facing: "front",
          maxDimension: 320,
          maxFps: 8,
          includeJpeg: false,
          scope: this.ctx.scope,
        },
        (frame) => {
          void this.faceTracker.processFrame(frame);
        },
      );
    } catch {
      this.visionSub = null;
    }
  }

  private stopVisionSubscription(): void {
    if (this.visionSub) {
      try {
        this.visionSub.close();
      } catch {
        // ignore close errors
      }
      this.visionSub = null;
    }
    this.faceLease?.setGaze(null);
  }

  private async applyConfigUpdate(patch: {
    readonly x5Host?: string;
    readonly x5Port?: number;
    readonly apiToken?: string;
    readonly enableFaceTracking?: boolean;
  }): Promise<void> {
    const prevCfg = this.ctx.getState().config;
    const nextHost =
      patch.x5Host !== undefined ? patch.x5Host.trim() || DEFAULT_X5_HOST : prevCfg.x5Host;
    const nextPort =
      patch.x5Port !== undefined ? parsePort(patch.x5Port, prevCfg.x5Port) : prevCfg.x5Port;
    const nextEnableFace =
      patch.enableFaceTracking !== undefined
        ? Boolean(patch.enableFaceTracking)
        : prevCfg.enableFaceTracking;
    const nextHasToken =
      patch.apiToken !== undefined ? this.writeApiToken(patch.apiToken) : prevCfg.hasApiToken;

    this.ctx.storage.set(STORAGE_HOST, nextHost);
    this.ctx.storage.set(STORAGE_PORT, nextPort);
    this.ctx.storage.set(STORAGE_ENABLE_FACE_TRACKING, nextEnableFace);

    const nextConfig: PetRobotX5Config = {
      x5Host: nextHost,
      x5Port: nextPort,
      hasApiToken: nextHasToken,
      enableFaceTracking: nextEnableFace,
    };

    const endpointChanged =
      nextHost !== prevCfg.x5Host ||
      nextPort !== prevCfg.x5Port ||
      patch.apiToken !== undefined;

    this.ctx.setState((prev) => {
      const next: PetRobotX5State = { ...prev, config: nextConfig };
      this.contextSlice?.updateSummary(buildRobotContextSummary(next));
      return next;
    });

    await this.syncVisionSubscription();
    if (endpointChanged) {
      await this.client.reconnect();
    }
  }
}
