import type {
  DeviceCameraFacesFrame,
  Dispose,
  FaceLease,
  PluginContext,
  PluginDefinition,
  PluginRuntime,
  PluginStorage,
  UserTurnBailResult,
} from "../../../runtime/plugins/contracts.js";
import {
  DEFAULT_AUTO_CONNECT,
  DEFAULT_CLIENT_ID,
  DEFAULT_ENABLED_CAPABILITIES,
  DEFAULT_ENABLE_FACE_TRACKING,
  DEFAULT_SPEED_PRESET,
  DEFAULT_X5_HOST,
  DEFAULT_X5_PORT,
  SPEED_GEAR_SCALES,
  type DeepanoBotCapabilitiesConfig,
  type DeepanoBotConnectionSource,
  type DeepanoBotSpeedGear,
  type DeepanoBotSpeedPresetInput,
  type EbcBodyEvent,
  type EbcCapabilities,
  type EbcControlLease,
  type EbcLeaseConflict,
  type EbcState,
  type EmbodiedPolicy,
  type EmbodiedPolicyMcpGroups,
  type EmbodiedPolicyPatch,
  type PetRobotX5Command,
  type PetRobotX5Config,
  type PetRobotX5EventLogEntry,
  type PetRobotX5State,
} from "../contracts.js";
import { petrobotX5Manifest } from "../manifest.js";
import {
  EbcClient,
  normalizeEbcClientId,
  type EbcFetchFn,
  type EbcLeaseResult,
  type EbcMapStatusResult,
  type EbcPersonsResult,
  type EbcPlacesResult,
  type EbcPolicyResult,
} from "./ebc-client.js";
import { mapBodyEventToReaction } from "./events.js";
import { FaceMicroTurnController, type FaceMicroTurnOutcome } from "./face-tracking.js";
import { createPetRobotTools } from "./tools.js";

const STORAGE_HOST = "x5Host";
const STORAGE_PORT = "x5Port";
const STORAGE_CLIENT_ID = "clientId";
const STORAGE_AUTO_CONNECT = "autoConnect";
const STORAGE_SPEED_PRESET = "speedPreset";
const STORAGE_ENABLE_FACE_TRACKING = "enableFaceTracking";
const STORAGE_ENABLED_CAPABILITIES = "enabledCapabilities";
const STORAGE_CONNECTION_SOURCE = "connectionSource";
const SECRET_API_TOKEN = "apiToken";
const MAX_RECENT_EVENTS = 20;

const HARD_ESTOP_RE =
  /^(?:(?:(?:hey|hi)\s+)?(?:小嘀|xiaodi|looi|洛伊|小智|机器人)[\s,，:：]*)?(?:急停|紧急停止|紧急停车|马上停(?:下|车)?|立刻停(?:下|车)?|emergency\s*stop|e-?stop)[!！。.?？\s]*$/iu;

const SOFT_STOP_RE =
  /^(?:(?:(?:hey|hi)\s+)?(?:小嘀|xiaodi|looi|洛伊|小智|机器人)[\s,，:：]*)?(?:请|快|先)?(?:停下(?:来)?|停一下|停住|停止(?:移动|运动|跟随|导航)?|别动(?:了)?|不要动(?:了)?|站住|原地停下|stop(?:\s+(?:moving|now|please|robot))?|halt|freeze|don't\s+move)[!！。.?？\s]*$/iu;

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

function parseBoolean(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (clean === "true" || clean === "1" || clean === "yes") return true;
    if (clean === "false" || clean === "0" || clean === "no") return false;
  }
  return fallback;
}

/** Normalize speed preset / speed gear input (mapping legacy `"slow"` to `"gentle"`). */
export function parseSpeedPreset(
  raw: unknown,
  fallback: DeepanoBotSpeedGear = DEFAULT_SPEED_PRESET,
): DeepanoBotSpeedGear {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (clean === "gentle" || clean === "slow") return "gentle";
  if (clean === "standard") return "standard";
  if (clean === "agile") return "agile";
  if (clean === "high") return "high";
  return fallback;
}

function parseConnectionSource(raw: unknown): DeepanoBotConnectionSource {
  if (raw === "body_sync" || raw === "auto_scan" || raw === "manual") return raw;
  return "auto_scan";
}

function parseEnabledCapabilities(raw: unknown): DeepanoBotCapabilitiesConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_ENABLED_CAPABILITIES };
  }
  const obj = raw as Record<string, unknown>;
  return {
    queryState: parseBoolean(obj.queryState, DEFAULT_ENABLED_CAPABILITIES.queryState),
    safetyStop: parseBoolean(obj.safetyStop, DEFAULT_ENABLED_CAPABILITIES.safetyStop),
    directExpress: parseBoolean(obj.directExpress, DEFAULT_ENABLED_CAPABILITIES.directExpress),
    modeSwitch: parseBoolean(obj.modeSwitch, DEFAULT_ENABLED_CAPABILITIES.modeSwitch),
    mapNav: parseBoolean(obj.mapNav, DEFAULT_ENABLED_CAPABILITIES.mapNav),
    maplessFollow: parseBoolean(obj.maplessFollow, DEFAULT_ENABLED_CAPABILITIES.maplessFollow),
    somaticEvents: parseBoolean(obj.somaticEvents, DEFAULT_ENABLED_CAPABILITIES.somaticEvents),
  };
}

/** Map DeepanoBot capability flags to ARCH-V3-25 board 5-group MCP policy flags (`read_state` locked true). */
export function mapCapabilitiesToMcpGroups(
  caps: DeepanoBotCapabilitiesConfig,
): EmbodiedPolicyMcpGroups {
  return {
    read_state: true,
    map_nav: Boolean(caps.mapNav),
    person_follow: Boolean(caps.maplessFollow),
    mapless_roam: Boolean(caps.modeSwitch),
    express_motion: Boolean(caps.directExpress),
  };
}

/** Apply ARCH-V3-25 board 5-group MCP policy flags onto DeepanoBot capability config. */
export function applyPolicyMcpGroupsToCapabilities(
  prev: DeepanoBotCapabilitiesConfig,
  groups?: Partial<EmbodiedPolicyMcpGroups>,
): DeepanoBotCapabilitiesConfig {
  if (!groups) return prev;
  return {
    queryState: groups.read_state !== undefined ? true : prev.queryState,
    safetyStop: groups.read_state !== undefined ? true : prev.safetyStop,
    directExpress: groups.express_motion ?? prev.directExpress,
    modeSwitch: groups.mapless_roam ?? prev.modeSwitch,
    mapNav: groups.map_nav ?? prev.mapNav,
    maplessFollow: groups.person_follow ?? prev.maplessFollow,
    somaticEvents: prev.somaticEvents,
  };
}

function readStoredConfig(
  storage: PluginStorage,
  hasApiToken = false,
  defaultClientId = DEFAULT_CLIENT_ID,
): PetRobotX5Config {
  const host = String(storage.get<string>(STORAGE_HOST) ?? DEFAULT_X5_HOST).trim() || DEFAULT_X5_HOST;
  const port = parsePort(storage.get<number | string>(STORAGE_PORT), DEFAULT_X5_PORT);
  const clientId = normalizeEbcClientId(storage.get<string>(STORAGE_CLIENT_ID) ?? defaultClientId);
  const autoConnect = parseBoolean(storage.get<boolean | string>(STORAGE_AUTO_CONNECT), DEFAULT_AUTO_CONNECT);
  const speedPreset = parseSpeedPreset(storage.get<string>(STORAGE_SPEED_PRESET), DEFAULT_SPEED_PRESET);
  const enableFaceTracking = parseBoolean(
    storage.get<boolean | string>(STORAGE_ENABLE_FACE_TRACKING),
    DEFAULT_ENABLE_FACE_TRACKING,
  );
  const enabledCapabilities = parseEnabledCapabilities(storage.get<unknown>(STORAGE_ENABLED_CAPABILITIES));
  return {
    x5Host: host,
    x5Port: port,
    clientId,
    hasApiToken,
    autoConnect,
    speedPreset,
    enableFaceTracking,
    enabledCapabilities,
  };
}

export function buildRobotContextSummary(state: PetRobotX5State): string {
  const hostLabel = `${state.config.x5Host}:${state.config.x5Port}`;
  const rState = state.robotState;
  const caps = state.capabilities;
  const cfg = state.config;

  const places = caps?.world_knowledge?.places ?? [];
  const persons = caps?.world_knowledge?.persons ?? [];

  const mode = rState?.active_mode ?? "OFFLINE";
  const guard = rState?.guard_state ?? "UNKNOWN";
  const battery =
    typeof rState?.battery_pct === "number" && rState.battery_pct >= 0
      ? `${rState.battery_pct}%`
      : "未知";
  const estopTag = rState?.estop ? " | ESTOP=ON" : "";
  const blockerDetail = rState?.blocker_label || rState?.blocker || "";
  const blockerTag = blockerDetail ? ` | 阻断=${blockerDetail}` : "";
  const leaseConflictTag = state.leaseConflict
    ? ` | 控车租约冲突(持有人=${state.leaseConflict.holder_client_id || "其他端"})`
    : "";

  const placesText = places.length > 0 ? places.join("、") : "暂无已标注地点";
  const personsText =
    persons.length > 0
      ? persons.map((p) => (p.name ? `${p.name}(${p.id})` : p.id)).join("、")
      : "暂无已建档成员";

  const activeCaps: string[] = [];
  if (cfg.enabledCapabilities.queryState) activeCaps.push("状态查询");
  if (cfg.enabledCapabilities.safetyStop) activeCaps.push("急停/取消任务");
  if (cfg.enabledCapabilities.directExpress) activeCaps.push("伴侣微动作/步进");
  if (cfg.enabledCapabilities.modeSwitch) activeCaps.push("无图巡游/切态");
  if (cfg.enabledCapabilities.mapNav) activeCaps.push("地图导航/地点管理");
  if (cfg.enabledCapabilities.maplessFollow) activeCaps.push("人物跟随");

  const hwMissing: string[] = [];
  const hwCaps = caps?.hardware_capabilities;
  const hasHead = hwCaps?.head_pitch ?? caps?.has_head_gimbal ?? false;
  const hasLight = hwCaps?.fill_light ?? caps?.has_fill_light ?? false;
  if (!hasHead) hwMissing.push("抬头/低头云台");
  if (!hasLight) hwMissing.push("机载补光灯");
  const hwLimitLine =
    hwMissing.length > 0
      ? `硬件能力限制: 当前底盘不支持${hwMissing.join("、")}（严禁承诺或尝试调用）。`
      : "";

  return [
    `[DeepanoBot] 连接=${state.connectionState} (${hostLabel}) | 速度档位=${cfg.speedPreset} | client_id=${cfg.clientId}`,
    `模式=${mode} | 安全态=${guard} | 电量=${battery}${estopTag}${blockerTag}${leaseConflictTag}`,
    ...(hwLimitLine ? [hwLimitLine] : []),
    `已启用MCP能力: ${activeCaps.length > 0 ? activeCaps.join("、") : "无"}`,
    `已知地点(places): ${placesText}`,
    `已建档家庭成员(persons): ${personsText}`,
  ].join("\n");
}

export interface PetRobotX5PluginOptions {
  readonly fetchFn?: EbcFetchFn;
  readonly now?: () => number;
  readonly reconnectDelaysMs?: readonly number[];
  readonly clientId?: string;
}

export function petrobotX5Definition(
  options?: PetRobotX5PluginOptions,
): PluginDefinition<PetRobotX5State, PetRobotX5Command> {
  const defaultClientId = normalizeEbcClientId(options?.clientId);
  return {
    manifest: petrobotX5Manifest,
    initialState: (storage) => ({
      config: readStoredConfig(storage, false, defaultClientId),
      connectionState: "disconnected",
      connectionSource: parseConnectionSource(storage.get<string>(STORAGE_CONNECTION_SOURCE)),
      scanning: false,
      discoveredRobots: [],
      capabilities: null,
      robotState: null,
      controlLease: null,
      leaseConflict: null,
      robotPolicy: null,
      policySyncStatus: "unknown",
      mapStatus: null,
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
  private syncedBodyToken = "";
  private contextSlice?: ReturnType<NonNullable<PluginContext["ai"]>["useContextSlice"]>;
  private aiContributionDispose: Dispose | null = null;
  private bodyStatusDispose: Dispose | null = null;
  private faceLease: FaceLease | null = null;
  private visionSub: { readonly previewSessionId: string; close(): void } | null = null;
  private lastKnownHasGimbal = false;
  private lastKnownCanStrafe = true;

  constructor(
    private readonly ctx: PluginContext<PetRobotX5State>,
    options: PetRobotX5PluginOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());

    // Apply explicit option clientId if no custom clientId was stored yet.
    if (options.clientId && !ctx.storage.get<string>(STORAGE_CLIENT_ID)) {
      const normalized = normalizeEbcClientId(options.clientId);
      if (ctx.getState().config.clientId !== normalized) {
        ctx.setState((prev) => ({
          ...prev,
          config: { ...prev.config, clientId: normalized },
        }));
      }
    }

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
      now: this.now,
      getTarget: () => {
        const cfg = this.ctx.getState().config;
        return {
          host: cfg.x5Host,
          port: cfg.x5Port,
          clientId: cfg.clientId,
          apiToken: this.readApiToken() || this.syncedBodyToken || undefined,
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
      onConnected: () => {
        void this.syncPolicyFromRobot().catch(() => {});
      },
      onCapabilities: (capabilities) => {
        const nextHasGimbal = Boolean(capabilities.has_head_gimbal);
        const nextCanStrafe = capabilities.can_strafe !== false;
        const schemaChanged =
          nextHasGimbal !== this.lastKnownHasGimbal || nextCanStrafe !== this.lastKnownCanStrafe;
        this.lastKnownHasGimbal = nextHasGimbal;
        this.lastKnownCanStrafe = nextCanStrafe;
        this.ctx.setState((prev) => {
          const next: PetRobotX5State = { ...prev, capabilities };
          this.contextSlice?.updateSummary(buildRobotContextSummary(next));
          return next;
        });
        if (schemaChanged) {
          this.refreshAiContribution();
        }
      },
      onState: (robotState) => {
        this.ctx.setState((prev) => {
          const next: PetRobotX5State = { ...prev, robotState };
          this.contextSlice?.updateSummary(buildRobotContextSummary(next));
          return next;
        });
      },
      onLeaseChange: (lease) => {
        this.applyLeaseState(lease);
      },
      onLeaseConflict: (conflict) => {
        this.applyLeaseConflict(conflict);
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
      sendTurnToBearing: (deltaYawRad) => {
        const bodyMotion = this.ctx.body?.status?.().motion;
        if (bodyMotion && (bodyMotion.speed !== 0 || bodyMotion.turn !== 0)) {
          return false;
        }
        return this.client.sendWsJson({
          type: "express",
          op: "turn_to_bearing",
          delta_yaw_rad: deltaYawRad,
          speed_scale: this.currentSpeedScale(),
        });
      },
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

      this.refreshAiContribution();

      this.ctx.ai.interceptUserTurn(
        async ({ text }) => this.interceptLocalStopTurn(text),
        this.ctx.scope,
      );
    }

    // Auto-sync X5 endpoint from BodyRuntime whenever autoConnect is enabled.
    const syncedFromBody = this.syncEndpointFromBody(false);
    if (this.ctx.body?.subscribeStatus) {
      this.bodyStatusDispose = this.ctx.body.subscribeStatus(() => {
        void this.handleBodyStatusUpdated();
      }, this.ctx.scope);
    }

    this.client.start();
    await this.syncVisionSubscription();

    const state = this.ctx.getState();
    if (
      state.config.autoConnect &&
      !syncedFromBody &&
      state.config.x5Host === DEFAULT_X5_HOST &&
      this.ctx.body?.discoverX5
    ) {
      void this.autoDiscoverAndConnect();
    }
  }

  public async stop(): Promise<void> {
    this.stopVisionSubscription();
    if (this.bodyStatusDispose) {
      await this.bodyStatusDispose();
      this.bodyStatusDispose = null;
    }
    if (this.aiContributionDispose) {
      await this.aiContributionDispose();
      this.aiContributionDispose = null;
    }
    await this.client.stop();
    if (this.faceLease) {
      this.faceLease.release();
      this.faceLease = null;
    }
  }

  /** Pull authoritative on-board policy SSOT (`GET /api/mgmt/v1/policy`), degrading gracefully on V2.0 HTTP 404. */
  public async syncPolicyFromRobot(signal?: AbortSignal): Promise<EbcPolicyResult> {
    const res = await this.client.fetchPolicy(signal);
    if (!res.supported || !res.policy) {
      this.ctx.setState((prev) => {
        if (prev.policySyncStatus === "legacy_local") return prev;
        const next: PetRobotX5State = {
          ...prev,
          policySyncStatus: "legacy_local",
        };
        this.contextSlice?.updateSummary(buildRobotContextSummary(next));
        return next;
      });
      return res;
    }

    this.applyRobotPolicySnapshot(res.policy);
    return res;
  }

  /** Push DeepanoBot speed gear & 5-group MCP capability flags to on-board policy SSOT (`PUT /api/mgmt/v1/policy`). */
  public async pushPolicyToRobot(
    patch?: EmbodiedPolicyPatch,
    signal?: AbortSignal,
  ): Promise<EbcPolicyResult> {
    const cfg = this.ctx.getState().config;
    const speedGear = patch?.speed_gear ?? cfg.speedPreset;
    const speedScale = patch?.speed_scale ?? SPEED_GEAR_SCALES[speedGear];
    const mcpGroups: EmbodiedPolicyMcpGroups = {
      ...mapCapabilitiesToMcpGroups(cfg.enabledCapabilities),
      ...(patch?.mcp_groups ?? {}),
      read_state: true,
    };

    const res = await this.client.updatePolicy(
      {
        speed_gear: speedGear,
        speed_scale: speedScale,
        ...(patch?.wake_auto_turn_enabled !== undefined
          ? { wake_auto_turn_enabled: patch.wake_auto_turn_enabled }
          : {}),
        mcp_groups: mcpGroups,
      },
      signal,
    );

    if (!res.supported || !res.policy) {
      this.ctx.setState((prev) => ({
        ...prev,
        policySyncStatus: "legacy_local",
      }));
      return res;
    }

    this.applyRobotPolicySnapshot(res.policy);
    return res;
  }

  /** Acquire or explicitly preempt (`forceTakeover: true`) the ARCH-V3-25 multi-client control lease. */
  public async acquireControlLease(
    options: {
      readonly forceTakeover?: boolean;
      readonly ttlSec?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<EbcLeaseResult> {
    const res = await this.client.acquireLease(options);
    if (res.ok) {
      this.ctx.setState((prev) => {
        const next: PetRobotX5State = {
          ...prev,
          controlLease: res.lease ?? prev.controlLease,
          leaseConflict: null,
        };
        this.contextSlice?.updateSummary(buildRobotContextSummary(next));
        return next;
      });
    }
    return res;
  }

  /** Release the ARCH-V3-25 multi-client control lease. */
  public async releaseControlLease(
    options: { readonly force?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<EbcLeaseResult> {
    const res = await this.client.releaseLease(options);
    if (res.ok) {
      this.ctx.setState((prev) => {
        const next: PetRobotX5State = {
          ...prev,
          controlLease: res.lease ?? prev.controlLease,
          leaseConflict: null,
        };
        this.contextSlice?.updateSummary(buildRobotContextSummary(next));
        return next;
      });
    }
    return res;
  }

  /** Query map status from human management plane (`GET /api/mgmt/v1/map/status`). */
  public async fetchMapStatus(signal?: AbortSignal): Promise<EbcMapStatusResult> {
    const res = await this.client.getMapStatus(signal);
    if (res.supported && res.mapStatus) {
      this.ctx.setState((prev) => ({
        ...prev,
        mapStatus: res.mapStatus,
      }));
    }
    return res;
  }

  /** Query semantic places from management plane (`GET /api/mgmt/v1/places`) and sync knowledge cache. */
  public async fetchPlaces(signal?: AbortSignal): Promise<EbcPlacesResult> {
    const res = await this.client.listPlaces(signal);
    if (res.supported) {
      const names = res.places.map((p) => p.name).filter(Boolean);
      this.ctx.setState((prev) => {
        const prevCaps = prev.capabilities ?? {};
        const nextCaps: EbcCapabilities = {
          ...prevCaps,
          world_knowledge: {
            places: names,
            place_entries: res.places,
            persons: prevCaps.world_knowledge?.persons ?? [],
          },
        };
        const next: PetRobotX5State = { ...prev, capabilities: nextCaps };
        this.contextSlice?.updateSummary(buildRobotContextSummary(next));
        return next;
      });
    }
    return res;
  }

  /** Query enrolled persons from management plane (`GET /api/mgmt/v1/persons`) and sync knowledge cache. */
  public async fetchPersons(signal?: AbortSignal): Promise<EbcPersonsResult> {
    const res = await this.client.listPersons(signal);
    if (res.supported) {
      this.ctx.setState((prev) => {
        const prevCaps = prev.capabilities ?? {};
        const nextCaps: EbcCapabilities = {
          ...prevCaps,
          world_knowledge: {
            places: prevCaps.world_knowledge?.places ?? [],
            ...(prevCaps.world_knowledge?.place_entries
              ? { place_entries: prevCaps.world_knowledge.place_entries }
              : {}),
            persons: res.persons,
          },
        };
        const next: PetRobotX5State = { ...prev, capabilities: nextCaps };
        this.contextSlice?.updateSummary(buildRobotContextSummary(next));
        return next;
      });
    }
    return res;
  }

  /** Refresh management plane snapshots (`map/status`, `places`, `persons`, `lease`) gracefully. */
  public async refreshManagementSnapshots(signal?: AbortSignal): Promise<void> {
    await Promise.allSettled([
      this.fetchMapStatus(signal),
      this.fetchPlaces(signal),
      this.fetchPersons(signal),
      this.client.getLease(signal),
    ]);
  }

  public async configure(values: Record<string, string>): Promise<void> {
    const patch: {
      x5Host?: string;
      x5Port?: number;
      clientId?: string;
      apiToken?: string;
      autoConnect?: boolean;
      speedPreset?: DeepanoBotSpeedGear;
      enableFaceTracking?: boolean;
    } = {};
    if (typeof values.x5Host === "string" && values.x5Host.trim()) {
      patch.x5Host = values.x5Host.trim();
    }
    if (typeof values.x5Port === "string" && values.x5Port.trim()) {
      patch.x5Port = parsePort(values.x5Port, this.ctx.getState().config.x5Port);
    }
    if (typeof values.clientId === "string" && values.clientId.trim()) {
      patch.clientId = normalizeEbcClientId(values.clientId);
    }
    if (typeof values.apiToken === "string") {
      patch.apiToken = values.apiToken;
    }
    if (typeof values.autoConnect === "string") {
      patch.autoConnect = parseBoolean(values.autoConnect, this.ctx.getState().config.autoConnect);
    }
    if (typeof values.speedPreset === "string" || typeof values.speedGear === "string") {
      patch.speedPreset = parseSpeedPreset(
        values.speedGear ?? values.speedPreset,
        this.ctx.getState().config.speedPreset,
      );
    }
    if (typeof values.enableFaceTracking === "string") {
      patch.enableFaceTracking = parseBoolean(
        values.enableFaceTracking,
        this.ctx.getState().config.enableFaceTracking,
      );
    }
    await this.applyConfigUpdate(patch, patch.x5Host !== undefined ? "manual" : undefined);
  }

  public async handleCommand(command: PetRobotX5Command): Promise<PetRobotX5State> {
    switch (command.type) {
      case "update_config": {
        const sourceOverride: DeepanoBotConnectionSource | undefined =
          command.x5Host !== undefined || command.x5Port !== undefined ? "manual" : undefined;
        await this.applyConfigUpdate(command, sourceOverride);
        if (command.autoConnect === true) {
          const synced = this.syncEndpointFromBody(true);
          if (!synced && this.ctx.body?.discoverX5) {
            await this.autoDiscoverAndConnect();
          }
        }
        return this.ctx.getState();
      }
      case "update_capabilities":
        await this.applyCapabilitiesUpdate(command.patch);
        return this.ctx.getState();
      case "sync_policy":
        await this.syncPolicyFromRobot();
        return this.ctx.getState();
      case "push_policy":
        await this.pushPolicyToRobot();
        return this.ctx.getState();
      case "acquire_lease": {
        const res = await this.acquireControlLease({
          forceTakeover: command.forceTakeover,
          ttlSec: command.ttlSec,
        });
        if (!res.ok && !res.legacy_unsupported) {
          throw new Error(this.formatCommandError(res as unknown as Record<string, unknown>, "获取控制权失败"));
        }
        return this.ctx.getState();
      }
      case "release_lease": {
        const res = await this.releaseControlLease({ force: command.force });
        if (!res.ok && !res.legacy_unsupported) {
          throw new Error(this.formatCommandError(res as unknown as Record<string, unknown>, "释放控制权失败"));
        }
        return this.ctx.getState();
      }
      case "auto_discover":
        await this.autoDiscoverAndConnect();
        return this.ctx.getState();
      case "select_robot":
        await this.applyConfigUpdate(
          { x5Host: command.host, x5Port: command.port },
          "auto_scan",
        );
        return this.ctx.getState();
      case "save_place": {
        const name = command.name.trim();
        if (name) {
          const res = await this.client.savePlace({
            name,
            category: command.category,
            use_current_pose:
              command.useCurrentPose ?? (command.x === undefined && command.y === undefined),
            x: command.x,
            y: command.y,
            yaw: command.yaw,
          });
          this.assertMutationOk(res, `保存地点「${name}」失败`);
          await this.fetchPlaces().catch(() => {});
          await this.client.refreshSnapshots().catch(() => {});
        }
        return this.ctx.getState();
      }
      case "delete_place": {
        const name = command.name.trim();
        if (name) {
          const res = await this.client.deletePlace(name);
          this.assertMutationOk(res, `删除地点「${name}」失败`);
          await this.fetchPlaces().catch(() => {});
          await this.client.refreshSnapshots().catch(() => {});
        }
        return this.ctx.getState();
      }
      case "enroll_person": {
        const displayName = command.displayName.trim();
        if (displayName) {
          const res = await this.client.enrollPerson({
            display_name: displayName,
            person_id: command.personId,
            append: command.append,
          });
          this.assertMutationOk(res, `人员「${displayName}」建档失败`);
          await this.fetchPersons().catch(() => {});
          await this.client.refreshSnapshots().catch(() => {});
        }
        return this.ctx.getState();
      }
      case "rename_person": {
        const personId = command.personId.trim();
        const name = command.name.trim();
        if (personId && name) {
          const res = await this.client.renamePerson(personId, name);
          this.assertMutationOk(res, "重命名成员失败");
          await this.fetchPersons().catch(() => {});
          await this.client.refreshSnapshots().catch(() => {});
        }
        return this.ctx.getState();
      }
      case "delete_person": {
        const personId = command.personId.trim();
        if (personId) {
          const res = await this.client.deletePerson(personId);
          this.assertMutationOk(res, "删除成员失败");
          await this.fetchPersons().catch(() => {});
          await this.client.refreshSnapshots().catch(() => {});
        }
        return this.ctx.getState();
      }
      case "cancel_task":
        await this.client.cancelTask(command.reason);
        return this.ctx.getState();
      case "set_map_mode": {
        const mode = command.mode.trim();
        if (mode) {
          const res = await this.client.setMapMode(mode);
          this.assertMutationOk(res, "模式切换失败");
          await this.fetchMapStatus().catch(() => {});
          await this.client.refreshSnapshots().catch(() => {});
        }
        return this.ctx.getState();
      }
      case "reset_map": {
        const res = await this.client.resetMap(command.confirm);
        this.assertMutationOk(res, "重置地图失败");
        this.ctx.setState((prev) => ({ ...prev, mapSnapshot: null }));
        await this.fetchMapStatus().catch(() => {});
        await this.client.refreshSnapshots().catch(() => {});
        return this.ctx.getState();
      }
      case "get_map_snapshot": {
        const snap = await this.client.getMapSnapshot({
          sinceCrc: command.sinceCrc,
          maxDim: command.maxDim,
        });
        if (!snap.unchanged) {
          this.ctx.setState((prev) => ({ ...prev, mapSnapshot: snap }));
        }
        return this.ctx.getState();
      }
      case "navigate_goal": {
        if (command.placeName && command.placeName.trim()) {
          await this.client.sendIntent({
            intent: "goto",
            place_name: command.placeName.trim(),
          });
        } else if (typeof command.x === "number" && typeof command.y === "number") {
          await this.client.sendIntent({
            intent: "goto_xy",
            x: command.x,
            y: command.y,
          });
        }
        await this.client.refreshSnapshots().catch(() => {});
        return this.ctx.getState();
      }
      case "refresh_management":
        await this.refreshManagementSnapshots();
        return this.ctx.getState();
      case "reconnect":
        if (this.ctx.getState().config.autoConnect) {
          this.syncEndpointFromBody(false);
        }
        await this.client.reconnect();
        return this.ctx.getState();
      case "refresh_state":
        await this.client.refreshSnapshots();
        await this.syncPolicyFromRobot().catch(() => {});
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

  private currentSpeedScale(): number {
    const state = this.ctx.getState();
    const gear = state.config.speedPreset;
    if (
      state.policySyncStatus === "synced" &&
      state.robotPolicy &&
      state.robotPolicy.speed_gear === gear &&
      Number.isFinite(state.robotPolicy.speed_scale)
    ) {
      return Math.max(0.25, Math.min(1.0, state.robotPolicy.speed_scale));
    }
    return SPEED_GEAR_SCALES[gear] ?? 0.65;
  }

  private applyRobotPolicySnapshot(policy: EmbodiedPolicy): void {
    const prevCfg = this.ctx.getState().config;
    const nextSpeedPreset = parseSpeedPreset(policy.speed_gear, prevCfg.speedPreset);
    const nextCaps = applyPolicyMcpGroupsToCapabilities(
      prevCfg.enabledCapabilities,
      policy.mcp_groups,
    );

    this.ctx.storage.set(STORAGE_SPEED_PRESET, nextSpeedPreset);
    this.ctx.storage.set(STORAGE_ENABLED_CAPABILITIES, nextCaps);

    this.ctx.setState((prev) => {
      const next: PetRobotX5State = {
        ...prev,
        robotPolicy: policy,
        policySyncStatus: "synced",
        config: {
          ...prev.config,
          speedPreset: nextSpeedPreset,
          enabledCapabilities: nextCaps,
        },
      };
      this.contextSlice?.updateSummary(buildRobotContextSummary(next));
      return next;
    });
    this.refreshAiContribution();
  }

  private applyLeaseState(lease: EbcControlLease | null): void {
    const myClientId = this.ctx.getState().config.clientId;
    this.ctx.setState((prev) => {
      const clearConflict =
        !lease || !lease.active || lease.holder_client_id === myClientId;
      const next: PetRobotX5State = {
        ...prev,
        controlLease: lease,
        leaseConflict: clearConflict ? null : prev.leaseConflict,
      };
      this.contextSlice?.updateSummary(buildRobotContextSummary(next));
      return next;
    });
  }

  private applyLeaseConflict(conflict: EbcLeaseConflict): void {
    this.ctx.setState((prev) => {
      const next: PetRobotX5State = {
        ...prev,
        controlLease: conflict.lease ?? prev.controlLease,
        leaseConflict: conflict,
      };
      this.contextSlice?.updateSummary(buildRobotContextSummary(next));
      return next;
    });
  }

  private refreshAiContribution(): void {
    if (!this.ctx.ai) return;
    if (this.aiContributionDispose) {
      void this.aiContributionDispose();
      this.aiContributionDispose = null;
    }
    const { taskTools, voiceTools } = createPetRobotTools({
      client: this.client,
      getCapabilities: () => this.ctx.getState().capabilities,
      getState: () => this.ctx.getState().robotState,
      getEnabledCapabilities: () => this.ctx.getState().config.enabledCapabilities,
      getSpeedScale: () => this.currentSpeedScale(),
      onPlacesChanged: () => {
        void this.fetchPlaces().catch(() => {});
        void this.client.refreshSnapshots().catch(() => {});
      },
    });
    this.aiContributionDispose = this.ctx.ai.useContribution(
      {
        taskTools: () => taskTools,
        voiceTools,
      },
      this.ctx.scope,
    );
  }

  private syncEndpointFromBody(reconnectIfChanged: boolean): boolean {
    const state = this.ctx.getState();
    if (!state.config.autoConnect) return false;
    const ep = this.ctx.body?.x5Endpoint?.();
    if (!ep || !ep.host.trim()) return false;
    const nextHost = ep.host.trim();
    const nextPort = parsePort(ep.port, DEFAULT_X5_PORT);
    const nextToken = (ep.token ?? "").trim();
    const nextClientId =
      typeof ep.clientId === "string" && ep.clientId.trim()
        ? normalizeEbcClientId(ep.clientId)
        : state.config.clientId;
    const tokenChanged = nextToken !== this.syncedBodyToken;
    this.syncedBodyToken = nextToken;

    const changed =
      nextHost !== state.config.x5Host ||
      nextPort !== state.config.x5Port ||
      nextClientId !== state.config.clientId ||
      state.connectionSource !== "body_sync" ||
      tokenChanged;

    if (changed) {
      this.ctx.storage.set(STORAGE_HOST, nextHost);
      this.ctx.storage.set(STORAGE_PORT, nextPort);
      this.ctx.storage.set(STORAGE_CLIENT_ID, nextClientId);
      this.ctx.storage.set(STORAGE_CONNECTION_SOURCE, "body_sync");
      this.ctx.setState((prev) => {
        const next: PetRobotX5State = {
          ...prev,
          connectionSource: "body_sync",
          config: {
            ...prev.config,
            x5Host: nextHost,
            x5Port: nextPort,
            clientId: nextClientId,
            hasApiToken: prev.config.hasApiToken || Boolean(nextToken),
          },
        };
        this.contextSlice?.updateSummary(buildRobotContextSummary(next));
        return next;
      });
      if (reconnectIfChanged) {
        void this.client.reconnect();
      }
    }
    return true;
  }

  private async handleBodyStatusUpdated(): Promise<void> {
    if (!this.ctx.getState().config.autoConnect) return;
    this.syncEndpointFromBody(true);
  }

  private async autoDiscoverAndConnect(): Promise<void> {
    const body = this.ctx.body;
    // Fast path: if base is already connected to X5, adopt immediately.
    const activeEp = body?.x5Endpoint?.();
    if (activeEp && activeEp.connected && activeEp.host.trim()) {
      this.syncEndpointFromBody(true);
      return;
    }
    if (!body?.discoverX5) {
      await this.client.reconnect();
      return;
    }

    this.ctx.setState((prev) => ({ ...prev, scanning: true }));
    try {
      const found = await body.discoverX5(5000);
      this.ctx.setState((prev) => ({
        ...prev,
        scanning: false,
        discoveredRobots: found,
      }));
      if (found.length > 0) {
        const first = found[0]!;
        await this.applyConfigUpdate(
          { x5Host: first.host, x5Port: first.port },
          "auto_scan",
        );
      } else {
        this.ctx.setLastError({
          stage: "deepanobot.discover",
          reason: "未在局域网发现 DeepanoBot，请确认机器人已通电且与手机在同一 Wi-Fi",
        });
      }
    } catch (error) {
      this.ctx.setState((prev) => ({ ...prev, scanning: false }));
      this.ctx.setLastError({
        stage: "deepanobot.discover",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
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
    if (!this.ctx.getState().config.enabledCapabilities.safetyStop) {
      return undefined;
    }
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
      const stopRes = await this.client.sendIntent({ intent: "idle" });
      if (stopRes?.accepted === false) {
        await this.client.triggerEstop().catch(() => {});
      }
    } catch {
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

    if (!this.ctx.getState().config.enabledCapabilities.somaticEvents) {
      return;
    }

    const lease = this.ensureFaceLease();
    lease?.setExpression(mapped.expression);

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

  private formatCommandError(res: Record<string, unknown>, fallback: string): string {
    const extract = (obj: Record<string, unknown> | null | undefined): string | null => {
      if (!obj || typeof obj !== "object") return null;
      for (const key of ["message", "detail", "reason", "error"] as const) {
        const val = obj[key];
        if (typeof val === "string" && val.trim().length > 0) return val.trim();
      }
      if (typeof obj.reason_code === "string" && obj.reason_code.trim().length > 0) {
        return `${fallback} (${obj.reason_code.trim()})`;
      }
      return null;
    };
    const top = extract(res);
    if (top) return top;
    const nested =
      typeof res.result === "object" && res.result !== null
        ? extract(res.result as Record<string, unknown>)
        : null;
    if (nested) return nested;
    const status = typeof res.status === "number" ? res.status : 0;
    return status > 0 ? `${fallback} (HTTP ${status})` : fallback;
  }

  private assertMutationOk(res: Record<string, unknown>, fallback: string): void {
    if (res.ok === false || res.accepted === false) {
      throw new Error(this.formatCommandError(res, fallback));
    }
  }

  private async applyCapabilitiesUpdate(
    patch: Partial<DeepanoBotCapabilitiesConfig>,
  ): Promise<void> {
    const prevCaps = this.ctx.getState().config.enabledCapabilities;
    const nextCaps: DeepanoBotCapabilitiesConfig = {
      queryState: true,
      safetyStop: true,
      directExpress: patch.directExpress ?? prevCaps.directExpress,
      modeSwitch: patch.modeSwitch ?? prevCaps.modeSwitch,
      mapNav: patch.mapNav ?? prevCaps.mapNav,
      maplessFollow: patch.maplessFollow ?? prevCaps.maplessFollow,
      somaticEvents: patch.somaticEvents ?? prevCaps.somaticEvents,
    };
    this.ctx.storage.set(STORAGE_ENABLED_CAPABILITIES, nextCaps);
    this.ctx.setState((prev) => {
      const next: PetRobotX5State = {
        ...prev,
        config: { ...prev.config, enabledCapabilities: nextCaps },
      };
      this.contextSlice?.updateSummary(buildRobotContextSummary(next));
      return next;
    });
    this.refreshAiContribution();
    await this.pushPolicyToRobot().catch(() => {});
  }

  private async applyConfigUpdate(
    patch: {
      readonly x5Host?: string;
      readonly x5Port?: number;
      readonly clientId?: string;
      readonly apiToken?: string;
      readonly autoConnect?: boolean;
      readonly speedPreset?: DeepanoBotSpeedPresetInput;
      readonly speedGear?: DeepanoBotSpeedGear;
      readonly enableFaceTracking?: boolean;
    },
    sourceOverride?: DeepanoBotConnectionSource,
  ): Promise<void> {
    const prevState = this.ctx.getState();
    const prevCfg = prevState.config;
    const nextHost =
      patch.x5Host !== undefined ? patch.x5Host.trim() || DEFAULT_X5_HOST : prevCfg.x5Host;
    const nextPort =
      patch.x5Port !== undefined ? parsePort(patch.x5Port, prevCfg.x5Port) : prevCfg.x5Port;
    const nextClientId =
      patch.clientId !== undefined ? normalizeEbcClientId(patch.clientId) : prevCfg.clientId;
    const nextAutoConnect =
      patch.autoConnect !== undefined ? Boolean(patch.autoConnect) : prevCfg.autoConnect;
    const speedInput = patch.speedGear ?? patch.speedPreset;
    const nextSpeedPreset =
      speedInput !== undefined
        ? parseSpeedPreset(speedInput, prevCfg.speedPreset)
        : prevCfg.speedPreset;
    const nextEnableFace =
      patch.enableFaceTracking !== undefined
        ? Boolean(patch.enableFaceTracking)
        : prevCfg.enableFaceTracking;
    const nextHasToken =
      patch.apiToken !== undefined
        ? this.writeApiToken(patch.apiToken)
        : prevCfg.hasApiToken;
    const nextSource = sourceOverride ?? prevState.connectionSource;

    this.ctx.storage.set(STORAGE_HOST, nextHost);
    this.ctx.storage.set(STORAGE_PORT, nextPort);
    this.ctx.storage.set(STORAGE_CLIENT_ID, nextClientId);
    this.ctx.storage.set(STORAGE_AUTO_CONNECT, nextAutoConnect);
    this.ctx.storage.set(STORAGE_SPEED_PRESET, nextSpeedPreset);
    this.ctx.storage.set(STORAGE_ENABLE_FACE_TRACKING, nextEnableFace);
    this.ctx.storage.set(STORAGE_CONNECTION_SOURCE, nextSource);

    const nextConfig: PetRobotX5Config = {
      x5Host: nextHost,
      x5Port: nextPort,
      clientId: nextClientId,
      hasApiToken: nextHasToken,
      autoConnect: nextAutoConnect,
      speedPreset: nextSpeedPreset,
      enableFaceTracking: nextEnableFace,
      enabledCapabilities: prevCfg.enabledCapabilities,
    };

    const endpointChanged =
      nextHost !== prevCfg.x5Host ||
      nextPort !== prevCfg.x5Port ||
      nextClientId !== prevCfg.clientId ||
      patch.apiToken !== undefined;
    const speedChanged = nextSpeedPreset !== prevCfg.speedPreset;

    this.ctx.setState((prev) => {
      const next: PetRobotX5State = {
        ...prev,
        connectionSource: nextSource,
        config: nextConfig,
      };
      this.contextSlice?.updateSummary(buildRobotContextSummary(next));
      return next;
    });

    await this.syncVisionSubscription();
    if (endpointChanged) {
      if (this.ctx.body?.syncX5Config) {
        await this.ctx.body
          .syncX5Config({
            x5Host: nextHost,
            x5Port: nextPort,
            x5ClientId: nextClientId,
            ...(patch.apiToken !== undefined ? { x5Token: patch.apiToken.trim() } : {}),
          })
          .catch(() => {});
      }
      await this.client.reconnect();
    } else if (speedChanged) {
      await this.pushPolicyToRobot().catch(() => {});
    }
  }
}
