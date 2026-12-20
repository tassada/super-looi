import type {
  EffectScope,
  PluginFailure,
  PluginNetworkCapability,
  PluginWebSocketConnection,
} from "../../../runtime/plugins/contracts.js";
import {
  DEFAULT_CLIENT_ID,
  SPEED_GEAR_SCALES,
  type DeepanoBotSpeedGear,
  type EbcBodyEvent,
  type EbcCapabilities,
  type EbcControlLease,
  type EbcLeaseConflict,
  type EbcMapSnapshotResponse,
  type EbcMapStatus,
  type EbcPersonEntry,
  type EbcPlaceEntry,
  type EbcState,
  type EbcTaskRecord,
  type EmbodiedPolicy,
  type EmbodiedPolicyPatch,
  type PetRobotX5ConnectionState,
} from "../contracts.js";

const RECONNECT_BACKOFF_MS = [1_500, 3_000, 6_000, 12_000, 20_000] as const;

const LEASE_GATED_WS_TYPES = new Set(["hello", "drive", "express", "intent", "step_move"]);

export interface EbcFetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export type EbcFetchFn = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<EbcFetchResponseLike>;

export interface EbcTargetEndpoint {
  readonly host: string;
  readonly port: number;
  readonly apiToken?: string;
  readonly clientId?: string;
}

export interface EbcLeaseResult {
  readonly ok: boolean;
  readonly status: number;
  readonly reason_code: string;
  readonly lease: EbcControlLease | null;
  readonly legacy_unsupported?: boolean;
}

export interface EbcPolicyResult {
  readonly supported: boolean;
  readonly ok: boolean;
  readonly status: number;
  readonly policy: EmbodiedPolicy | null;
}

export interface EbcMapStatusResult {
  readonly supported: boolean;
  readonly ok: boolean;
  readonly status: number;
  readonly mapStatus: EbcMapStatus | null;
}

export interface EbcPlacesResult {
  readonly supported: boolean;
  readonly ok: boolean;
  readonly status: number;
  readonly places: readonly EbcPlaceEntry[];
  readonly keepout_enforced: boolean;
}

export interface EbcPersonsResult {
  readonly supported: boolean;
  readonly ok: boolean;
  readonly status: number;
  readonly persons: readonly EbcPersonEntry[];
}

export interface EbcActiveTaskResult {
  readonly supported: boolean;
  readonly ok: boolean;
  readonly status: number;
  readonly active: EbcTaskRecord | null;
  readonly last_finished: EbcTaskRecord | null;
}

export function normalizeEbcClientId(clientId?: string): string {
  const clean = (clientId ?? "").trim();
  return clean.length > 0 ? clean : DEFAULT_CLIENT_ID;
}

export function buildEbcHttpBaseUrl(host: string, port: number): string {
  return `http://${host.trim()}:${port}`;
}

export function buildEbcWsUrl(host: string, port: number, apiToken?: string): string {
  const base = `ws://${host.trim()}:${port}/ws/ebc/v1`;
  const tok = (apiToken ?? "").trim();
  return tok ? `${base}?token=${encodeURIComponent(tok)}` : base;
}

export function buildEbcAuthHeaders(
  apiToken?: string,
  jsonBody = false,
  clientId?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Client-Id": normalizeEbcClientId(clientId),
  };
  if (jsonBody) {
    headers["Content-Type"] = "application/json";
  }
  const tok = (apiToken ?? "").trim();
  if (tok) {
    headers["X-EBC-Token"] = tok;
    headers["Authorization"] = `Bearer ${tok}`;
  }
  return headers;
}

export function parseControlLease(raw: unknown): EbcControlLease | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!("active" in obj) && !("holder_client_id" in obj)) return null;
  return {
    active: Boolean(obj.active),
    holder_client_id: typeof obj.holder_client_id === "string" ? obj.holder_client_id : "",
    ...(typeof obj.acquired_at === "number" || obj.acquired_at === null
      ? { acquired_at: obj.acquired_at as number | null }
      : {}),
    ...(typeof obj.remaining_sec === "number" && Number.isFinite(obj.remaining_sec)
      ? { remaining_sec: obj.remaining_sec }
      : {}),
    ...(typeof obj.ttl_sec === "number" && Number.isFinite(obj.ttl_sec)
      ? { ttl_sec: obj.ttl_sec }
      : {}),
  };
}

function normalizePolicySpeedGear(raw: unknown): DeepanoBotSpeedGear {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (clean === "gentle" || clean === "slow") return "gentle";
  if (clean === "standard") return "standard";
  if (clean === "agile") return "agile";
  if (clean === "high") return "high";
  return "standard";
}

export function parseEmbodiedPolicy(raw: unknown): EmbodiedPolicy | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!("speed_gear" in obj) && !("mcp_groups" in obj)) return null;
  const speedGear = normalizePolicySpeedGear(obj.speed_gear);
  const rawScale = typeof obj.speed_scale === "number" && Number.isFinite(obj.speed_scale)
    ? Math.max(0.25, Math.min(1.0, obj.speed_scale))
    : SPEED_GEAR_SCALES[speedGear];
  const rawGroups =
    obj.mcp_groups && typeof obj.mcp_groups === "object"
      ? (obj.mcp_groups as Record<string, unknown>)
      : {};
  const rawRelocPolicy = String(obj.unlocalized_reloc_policy ?? "").trim().toLowerCase();
  const relocPolicy =
    rawRelocPolicy === "passive_only" || rawRelocPolicy === "spin_only" || rawRelocPolicy === "spin_and_roam"
      ? rawRelocPolicy
      : undefined;
  return {
    ...(typeof obj.schema_version === "number" ? { schema_version: obj.schema_version } : {}),
    ...(typeof obj.updated_at === "string" || typeof obj.updated_at === "number" || obj.updated_at === null
      ? { updated_at: obj.updated_at as string | number | null }
      : {}),
    speed_gear: speedGear,
    speed_scale: rawScale,
    ...(typeof obj.wake_auto_turn_enabled === "boolean"
      ? { wake_auto_turn_enabled: obj.wake_auto_turn_enabled }
      : {}),
    ...(relocPolicy ? { unlocalized_reloc_policy: relocPolicy } : {}),
    keepout_enforced: false,
    mcp_groups: {
      read_state: true,
      map_nav: typeof rawGroups.map_nav === "boolean" ? rawGroups.map_nav : true,
      person_follow: typeof rawGroups.person_follow === "boolean" ? rawGroups.person_follow : true,
      mapless_roam: typeof rawGroups.mapless_roam === "boolean" ? rawGroups.mapless_roam : true,
      express_motion: typeof rawGroups.express_motion === "boolean" ? rawGroups.express_motion : true,
    },
  };
}

function isLegacyNotSupportedStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501;
}

export class EbcClient {
  private readonly fetchFn: EbcFetchFn;
  private readonly reconnectDelaysMs: readonly number[];
  private readonly now: () => number;
  private ws: PluginWebSocketConnection | null = null;
  private connScope: EffectScope | null = null;
  private running = false;
  private loopGen = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectWake: (() => void) | null = null;

  constructor(
    private readonly options: {
      readonly scope: EffectScope;
      readonly network?: PluginNetworkCapability;
      readonly getTarget: () => EbcTargetEndpoint;
      readonly onConnectionStateChange: (
        state: PetRobotX5ConnectionState,
        error?: PluginFailure,
      ) => void;
      readonly onConnected?: () => void;
      readonly onCapabilities: (capabilities: EbcCapabilities) => void;
      readonly onState: (state: EbcState) => void;
      readonly onBodyEvent: (event: EbcBodyEvent) => void;
      readonly onLeaseChange?: (lease: EbcControlLease | null) => void;
      readonly onLeaseConflict?: (conflict: EbcLeaseConflict) => void;
      readonly fetchFn?: EbcFetchFn;
      readonly reconnectDelaysMs?: readonly number[];
      readonly now?: () => number;
    },
  ) {
    this.fetchFn =
      options.fetchFn ??
      ((url, init) => {
        if (typeof globalThis.fetch !== "function") {
          return Promise.reject(new Error("Global fetch API is unavailable"));
        }
        return globalThis.fetch(url, init);
      });
    this.reconnectDelaysMs = options.reconnectDelaysMs ?? RECONNECT_BACKOFF_MS;
    this.now = options.now ?? (() => Date.now());
    options.scope.onDispose(() => {
      void this.stop();
    });
  }

  public getClientId(): string {
    return normalizeEbcClientId(this.options.getTarget().clientId);
  }

  public isWsOpen(): boolean {
    return this.ws !== null;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    const gen = ++this.loopGen;
    void this.runConnectLoop(gen);
  }

  public async stop(): Promise<void> {
    this.running = false;
    ++this.loopGen;
    this.clearReconnectTimer();
    await this.closeActiveSocket();
    this.options.onConnectionStateChange("disconnected");
  }

  public async reconnect(): Promise<void> {
    this.running = false;
    ++this.loopGen;
    this.clearReconnectTimer();
    await this.closeActiveSocket();
    this.start();
  }

  public async fetchCapabilities(signal?: AbortSignal): Promise<EbcCapabilities> {
    const data = (await this.requestJson("GET", "/api/ebc/v1/capabilities", undefined, signal)) as EbcCapabilities;
    this.options.onCapabilities(data);
    return data;
  }

  public async fetchState(signal?: AbortSignal): Promise<EbcState> {
    const data = (await this.requestJson("GET", "/api/ebc/v1/state", undefined, signal)) as EbcState;
    this.notifyLeaseFromObject(data);
    this.options.onState(data);
    return data;
  }

  public async refreshSnapshots(signal?: AbortSignal): Promise<{
    readonly capabilities: EbcCapabilities | null;
    readonly state: EbcState | null;
  }> {
    const [capRes, stateRes] = await Promise.allSettled([
      this.fetchCapabilities(signal),
      this.fetchState(signal),
    ]);
    return {
      capabilities: capRes.status === "fulfilled" ? capRes.value : null,
      state: stateRes.status === "fulfilled" ? stateRes.value : null,
    };
  }

  public async sendIntent(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const enriched = this.withClientId(payload);
    return this.sendLeaseAwarePost("/api/ebc/v1/intent", enriched, signal);
  }

  public async sendExpress(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const enriched = this.withClientId(payload);
    return this.sendLeaseAwarePost("/api/ebc/v1/express", enriched, signal);
  }

  public async sendStepMove(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const enriched = this.withClientId(payload);
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/ebc/v1/step_move",
      enriched,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return {
        accepted: false,
        reason_code: "STEP_MOVE_UNSUPPORTED_LEGACY",
        status,
        legacy_unsupported: true,
      };
    }
    return this.handleLeaseAwareResponse("/api/ebc/v1/step_move", ok, status, body);
  }

  /** Unconditional hardware ESTOP over WS fast path + REST fallback — NEVER gated by lease. */
  public async triggerEstop(signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (this.ws) {
      try {
        await this.ws.write(JSON.stringify({ type: "estop" }));
      } catch {
        // REST call below still guarantees hardware ESTOP.
      }
    }
    try {
      return (await this.requestJson("POST", "/api/ebc/v1/estop", {}, signal)) as Record<
        string,
        unknown
      >;
    } catch (error) {
      if (this.ws) {
        return { accepted: true, reason_code: "WS_SENT_REST_FAILED", error: String(error) };
      }
      throw error;
    }
  }

  /** Query current `ARCH-V3-25` multi-client control lease (`GET /api/mgmt/v1/lease`). */
  public async getLease(signal?: AbortSignal): Promise<EbcLeaseResult> {
    const { ok, status, body } = await this.requestJsonWithStatus("GET", "/api/mgmt/v1/lease", undefined, signal);
    if (isLegacyNotSupportedStatus(status)) {
      return {
        ok: false,
        status,
        reason_code: "LEGACY_UNSUPPORTED",
        lease: null,
        legacy_unsupported: true,
      };
    }
    const lease = parseControlLease(body.lease);
    if (lease) this.options.onLeaseChange?.(lease);
    return {
      ok: ok && body.ok !== false,
      status,
      reason_code: typeof body.reason_code === "string" ? body.reason_code : ok ? "OK" : `HTTP_${status}`,
      lease,
    };
  }

  /** Acquire or preempt (`force_takeover: true`) control lease without throwing on HTTP 409. */
  public async acquireLease(
    options: {
      readonly forceTakeover?: boolean;
      readonly ttlSec?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<EbcLeaseResult> {
    const payload: Record<string, unknown> = {
      client_id: this.getClientId(),
      ...(options.forceTakeover === true ? { force_takeover: true } : {}),
      ...(typeof options.ttlSec === "number" && Number.isFinite(options.ttlSec) && options.ttlSec > 0
        ? { ttl_sec: options.ttlSec }
        : {}),
    };
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/lease/acquire",
      payload,
      options.signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return {
        ok: false,
        status,
        reason_code: "LEGACY_UNSUPPORTED",
        lease: null,
        legacy_unsupported: true,
      };
    }
    const lease = parseControlLease(body.lease);
    const reasonCode =
      typeof body.reason_code === "string"
        ? body.reason_code
        : status === 409
          ? "CONTROL_LEASE_HELD"
          : ok
            ? "LEASE_ACQUIRED"
            : `HTTP_${status}`;
    if (lease) this.options.onLeaseChange?.(lease);
    if (status === 409 || reasonCode === "CONTROL_LEASE_HELD") {
      this.emitLeaseConflict(reasonCode, lease, status);
      return { ok: false, status, reason_code: reasonCode, lease };
    }
    return { ok: ok && body.ok !== false, status, reason_code: reasonCode, lease };
  }

  /** Release control lease (`POST /api/mgmt/v1/lease/release`). */
  public async releaseLease(
    options: { readonly force?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<EbcLeaseResult> {
    const payload: Record<string, unknown> = {
      client_id: this.getClientId(),
      ...(options.force === true ? { force: true } : {}),
    };
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/lease/release",
      payload,
      options.signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return {
        ok: false,
        status,
        reason_code: "LEGACY_UNSUPPORTED",
        lease: null,
        legacy_unsupported: true,
      };
    }
    const lease = parseControlLease(body.lease);
    if (lease) this.options.onLeaseChange?.(lease);
    return {
      ok: ok && body.ok !== false,
      status,
      reason_code:
        typeof body.reason_code === "string"
          ? body.reason_code
          : ok
            ? "LEASE_RELEASED"
            : status === 403
              ? "NOT_LEASE_HOLDER"
              : `HTTP_${status}`,
      lease,
    };
  }

  /** Fetch on-board policy SSOT (`GET /api/mgmt/v1/policy`), gracefully degrading on V2.0 HTTP 404. */
  public async fetchPolicy(signal?: AbortSignal): Promise<EbcPolicyResult> {
    const { ok, status, body } = await this.requestJsonWithStatus("GET", "/api/mgmt/v1/policy", undefined, signal);
    if (isLegacyNotSupportedStatus(status)) {
      return { supported: false, ok: false, status, policy: null };
    }
    const policy = parseEmbodiedPolicy(body.policy);
    if (!ok || !policy) {
      return { supported: false, ok: false, status, policy: null };
    }
    return { supported: true, ok: true, status, policy };
  }

  /** Push policy SSOT update (`PUT /api/mgmt/v1/policy`), gracefully degrading on V2.0 HTTP 404. */
  public async updatePolicy(
    patch: EmbodiedPolicyPatch,
    signal?: AbortSignal,
  ): Promise<EbcPolicyResult> {
    const payload: Record<string, unknown> = {};
    if (patch.speed_gear !== undefined) payload.speed_gear = patch.speed_gear;
    if (patch.speed_scale !== undefined) {
      payload.speed_scale = Math.max(0.25, Math.min(1.0, patch.speed_scale));
    }
    if (patch.wake_auto_turn_enabled !== undefined) {
      payload.wake_auto_turn_enabled = Boolean(patch.wake_auto_turn_enabled);
    }
    if (patch.unlocalized_reloc_policy !== undefined) {
      payload.unlocalized_reloc_policy = patch.unlocalized_reloc_policy;
    }
    if (patch.mcp_groups !== undefined) {
      payload.mcp_groups = {
        ...patch.mcp_groups,
        read_state: true,
      };
    }
    const { ok, status, body } = await this.requestJsonWithStatus(
      "PUT",
      "/api/mgmt/v1/policy",
      payload,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { supported: false, ok: false, status, policy: null };
    }
    const policy = parseEmbodiedPolicy(body.policy);
    return {
      supported: ok && policy !== null,
      ok: ok && body.ok !== false,
      status,
      policy,
    };
  }

  /** Query active / last finished board task (`GET /api/mgmt/v1/tasks/active`). */
  public async getActiveTask(signal?: AbortSignal): Promise<EbcActiveTaskResult> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "GET",
      "/api/mgmt/v1/tasks/active",
      undefined,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { supported: false, ok: false, status, active: null, last_finished: null };
    }
    return {
      supported: ok,
      ok: ok && body.ok !== false,
      status,
      active:
        body.active && typeof body.active === "object" ? (body.active as EbcTaskRecord) : null,
      last_finished:
        body.last_finished && typeof body.last_finished === "object"
          ? (body.last_finished as EbcTaskRecord)
          : null,
    };
  }

  /** Cancel active motion/navigation task (`POST /api/mgmt/v1/tasks/cancel`) with V2.0 fallback. */
  public async cancelTask(
    reason?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      client_id: this.getClientId(),
      ...(reason && reason.trim() ? { reason: reason.trim() } : {}),
    };
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/tasks/cancel",
      payload,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      void this.sendWsJson({ type: "express", op: "stop" });
      const fallback = await this.sendIntent({ intent: "idle" }, signal);
      return { ...fallback, ok: fallback.accepted !== false, legacy_fallback: true };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Query map status (`GET /api/mgmt/v1/map/status`). */
  public async getMapStatus(signal?: AbortSignal): Promise<EbcMapStatusResult> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "GET",
      "/api/mgmt/v1/map/status",
      undefined,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { supported: false, ok: false, status, mapStatus: null };
    }
    if (!ok) {
      return { supported: false, ok: false, status, mapStatus: null };
    }
    return {
      supported: true,
      ok: body.ok !== false,
      status,
      mapStatus: body as EbcMapStatus,
    };
  }

  /** Fetch 2D VSLAM map snapshot (`GET /api/mgmt/v1/map/snapshot`) with optional `since_crc`. */
  public async getMapSnapshot(
    options: { readonly sinceCrc?: string; readonly maxDim?: number; readonly signal?: AbortSignal } = {},
  ): Promise<EbcMapSnapshotResponse> {
    const params = new URLSearchParams();
    params.set("format", "json");
    if (options.sinceCrc) params.set("since_crc", options.sinceCrc);
    if (typeof options.maxDim === "number" && Number.isFinite(options.maxDim)) {
      params.set("max_dim", String(Math.max(128, Math.min(1024, Math.round(options.maxDim)))));
    }
    const path = `/api/mgmt/v1/map/snapshot?${params.toString()}`;
    const { ok, status, body } = await this.requestJsonWithStatus(
      "GET",
      path,
      undefined,
      options.signal,
    );
    if (status === 304) {
      return {
        ok: true,
        has_map: true,
        unchanged: true,
        not_modified: true,
        crc: options.sinceCrc,
        crc32: options.sinceCrc,
        status: 304,
      };
    }
    if (isLegacyNotSupportedStatus(status) || !ok) {
      return {
        ok: false,
        has_map: false,
        status,
      };
    }
    return {
      ...(body as unknown as EbcMapSnapshotResponse),
      ok: body.ok !== false,
      has_map: Boolean(body.has_map),
      status,
    };
  }

  /** Query active visual runtime stack & available stack catalog (`GET /api/mgmt/v1/stack`). */
  public async getStack(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "GET",
      "/api/mgmt/v1/stack",
      undefined,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { ok: false, reason_code: "MGMT_UNSUPPORTED_LEGACY", status };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Switch visual runtime stack (`POST /api/mgmt/v1/stack/select`, default `FAST_1MS`). */
  public async selectStack(
    stackKind: string,
    options?: { readonly forceRestart?: boolean; readonly signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      stack_kind: stackKind.trim(),
      client_id: this.getClientId(),
    };
    if (options?.forceRestart) payload.force_restart = true;
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/stack/select",
      payload,
      options?.signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { ok: false, accepted: false, reason_code: "MGMT_UNSUPPORTED_LEGACY", status };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Atomic navigation dispatch (`POST /api/mgmt/v1/nav/goto`, auto-switches to `NAV_LOCALIZE`). */
  public async navGoto(
    target: {
      readonly x?: number;
      readonly y?: number;
      readonly yaw?: number;
      readonly place_name?: string;
      readonly label?: string;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/nav/goto",
      { ...target, client_id: this.getClientId() },
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { ok: false, accepted: false, reason_code: "MGMT_UNSUPPORTED_LEGACY", status };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Cancel active navigation goal (`POST /api/mgmt/v1/nav/cancel`). */
  public async navCancel(
    reason = "client_cancel",
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/nav/cancel",
      { reason, client_id: this.getClientId() },
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { ok: false, accepted: false, reason_code: "MGMT_UNSUPPORTED_LEGACY", status };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Switch robot runtime mode via human management plane (`POST /api/mgmt/v1/map/mode`). */
  public async setMapMode(
    mode: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/map/mode",
      { mode: mode.trim(), client_id: this.getClientId() },
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { ok: false, accepted: false, reason_code: "MGMT_UNSUPPORTED_LEGACY", status };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Reset family map database (`POST /api/mgmt/v1/map/reset`, requires `confirm: "RESET_MAP"`). */
  public async resetMap(
    confirm: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/map/reset",
      { confirm: confirm.trim(), client_id: this.getClientId() },
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { ok: false, accepted: false, reason_code: "MGMT_UNSUPPORTED_LEGACY", status };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** List semantic places & isolated AI furniture (`GET /api/mgmt/v1/places`). */
  public async listPlaces(signal?: AbortSignal): Promise<EbcPlacesResult> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "GET",
      "/api/mgmt/v1/places",
      undefined,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return {
        supported: false,
        ok: false,
        status,
        places: [],
        keepout_enforced: false,
      };
    }
    const places = Array.isArray(body.places) ? (body.places as EbcPlaceEntry[]) : [];
    return {
      supported: ok && (Array.isArray(body.places) || body.ok === true),
      ok: ok && body.ok !== false,
      status,
      places,
      keepout_enforced: false,
    };
  }

  /** Create or update a semantic place (`POST /api/mgmt/v1/places`). */
  public async savePlace(
    payload: {
      readonly name: string;
      readonly category?: string;
      readonly use_current_pose?: boolean;
      readonly x?: number;
      readonly y?: number;
      readonly yaw?: number;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const reqBody: Record<string, unknown> = {
      name: payload.name.trim(),
      ...(payload.category && payload.category.trim() ? { category: payload.category.trim() } : {}),
      ...(payload.use_current_pose !== undefined ? { use_current_pose: payload.use_current_pose } : {}),
      ...(typeof payload.x === "number" ? { x: payload.x } : {}),
      ...(typeof payload.y === "number" ? { y: payload.y } : {}),
      ...(typeof payload.yaw === "number" ? { yaw: payload.yaw } : {}),
    };
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/places",
      reqBody,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return {
        ok: false,
        accepted: false,
        reason_code: "MGMT_UNSUPPORTED_LEGACY",
        status,
        legacy_unsupported: true,
      };
    }
    return {
      ...body,
      ok: ok && body.ok !== false,
      accepted: ok && body.ok !== false,
      status,
    };
  }

  /** Delete a semantic place by name (`DELETE /api/mgmt/v1/places/:name`). */
  public async deletePlace(
    name: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const clean = name.trim();
    const { ok, status, body } = await this.requestJsonWithStatus(
      "DELETE",
      `/api/mgmt/v1/places/${encodeURIComponent(clean)}`,
      undefined,
      signal,
    );
    if (status === 404 && !("deleted" in body) && !("places" in body)) {
      return {
        ok: false,
        accepted: false,
        reason_code: "MGMT_UNSUPPORTED_LEGACY",
        status,
        legacy_unsupported: true,
      };
    }
    if (status === 405 || status === 501) {
      return {
        ok: false,
        accepted: false,
        reason_code: "MGMT_UNSUPPORTED_LEGACY",
        status,
        legacy_unsupported: true,
      };
    }
    return {
      ...body,
      ok: ok && body.ok !== false,
      accepted: ok && body.ok !== false,
      status,
    };
  }

  /** List ReID enrolled persons (`GET /api/mgmt/v1/persons`). */
  public async listPersons(signal?: AbortSignal): Promise<EbcPersonsResult> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "GET",
      "/api/mgmt/v1/persons",
      undefined,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { supported: false, ok: false, status, persons: [] };
    }
    const persons = Array.isArray(body.persons) ? (body.persons as EbcPersonEntry[]) : [];
    return {
      supported: ok && (Array.isArray(body.persons) || body.ok === true),
      ok: ok && body.ok !== false,
      status,
      persons,
    };
  }

  /**
   * Human management plane person enrollment (`POST /api/mgmt/v1/persons/enroll`).
   * Gracefully falls back to legacy V2.0 `POST /api/ebc/v1/intent` on HTTP 404.
   */
  public async enrollPerson(
    payload: {
      readonly display_name: string;
      readonly person_id?: string;
      readonly append?: boolean;
      readonly samples?: number;
      readonly timeout_sec?: number;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const reqBody: Record<string, unknown> = {
      display_name: payload.display_name.trim(),
      ...(payload.person_id ? { person_id: payload.person_id } : {}),
      ...(payload.append !== undefined ? { append: payload.append } : {}),
      ...(payload.samples !== undefined ? { samples: payload.samples } : {}),
      ...(payload.timeout_sec !== undefined ? { timeout_sec: payload.timeout_sec } : {}),
    };
    const { ok, status, body } = await this.requestJsonWithStatus(
      "POST",
      "/api/mgmt/v1/persons/enroll",
      reqBody,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return this.sendIntent(
        {
          intent: "enroll_person",
          display_name: payload.display_name.trim(),
        },
        signal,
      );
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Rename an enrolled person (`PATCH /api/mgmt/v1/persons/:id`). */
  public async renamePerson(
    personId: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "PATCH",
      `/api/mgmt/v1/persons/${encodeURIComponent(personId.trim())}`,
      { name: name.trim() },
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { ok: false, reason_code: "MGMT_UNSUPPORTED_LEGACY", status, legacy_unsupported: true };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Delete an enrolled person (`DELETE /api/mgmt/v1/persons/:id`). */
  public async deletePerson(
    personId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { ok, status, body } = await this.requestJsonWithStatus(
      "DELETE",
      `/api/mgmt/v1/persons/${encodeURIComponent(personId.trim())}`,
      undefined,
      signal,
    );
    if (isLegacyNotSupportedStatus(status)) {
      return { ok: false, reason_code: "MGMT_UNSUPPORTED_LEGACY", status, legacy_unsupported: true };
    }
    return { ...body, ok: ok && body.ok !== false, status };
  }

  /** Send a JSON frame over the active EBC-v1 WebSocket (returns false if disconnected). */
  public async sendWsJson(payload: Record<string, unknown>): Promise<boolean> {
    const sock = this.ws;
    if (!sock) return false;
    const msgType = String(payload.type ?? "").trim().toLowerCase();
    const wire =
      LEASE_GATED_WS_TYPES.has(msgType)
        ? this.withClientId(payload)
        : payload;
    try {
      await sock.write(JSON.stringify(wire));
      return true;
    } catch {
      return false;
    }
  }

  private withClientId(payload: Record<string, unknown>): Record<string, unknown> {
    const existing = typeof payload.client_id === "string" ? payload.client_id.trim() : "";
    return {
      ...payload,
      client_id: existing || this.getClientId(),
    };
  }

  private async sendLeaseAwarePost(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const res = await this.requestJsonWithStatus("POST", path, body, signal);
    return this.handleLeaseAwareResponse(path, res.ok, res.status, res.body);
  }

  private handleLeaseAwareResponse(
    path: string,
    ok: boolean,
    status: number,
    body: Record<string, unknown>,
  ): Record<string, unknown> {
    const lease = parseControlLease(body.lease);
    if (lease) {
      this.options.onLeaseChange?.(lease);
    }
    const reasonCode = String(body.reason_code ?? body.code ?? "").trim().toUpperCase();
    if (status === 409 || reasonCode === "CONTROL_LEASE_HELD") {
      this.emitLeaseConflict(reasonCode || "CONTROL_LEASE_HELD", lease, status);
      return {
        ...body,
        accepted: false,
        reason_code: reasonCode || "CONTROL_LEASE_HELD",
        ...(lease ? { lease } : {}),
        status,
      };
    }
    if (!ok) {
      const reason =
        "error" in body && body.error !== undefined
          ? String(body.error)
          : `HTTP ${status} from ${path}`;
      throw new Error(reason);
    }
    return body;
  }

  private notifyLeaseFromObject(obj: unknown): void {
    if (!obj || typeof obj !== "object") return;
    const lease = parseControlLease((obj as Record<string, unknown>).lease);
    if (lease) {
      this.options.onLeaseChange?.(lease);
    }
  }

  private emitLeaseConflict(
    reasonCode: string,
    lease: EbcControlLease | null,
    status?: number,
  ): void {
    this.options.onLeaseConflict?.({
      reason_code: reasonCode,
      holder_client_id: lease?.holder_client_id ?? "",
      lease,
      ...(status !== undefined ? { status } : {}),
      atMs: this.now(),
    });
  }

  private async requestJsonWithStatus(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly body: Record<string, unknown>;
  }> {
    const target = this.options.getTarget();
    const url = `${buildEbcHttpBaseUrl(target.host, target.port)}${path}`;
    const hasJsonBody = method === "POST" || method === "PUT" || method === "PATCH";
    const headers = buildEbcAuthHeaders(target.apiToken, hasJsonBody, target.clientId);
    const response = await this.fetchFn(url, {
      method,
      headers,
      ...(hasJsonBody ? { body: JSON.stringify(body ?? {}) } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim().length > 0) {
      try {
        const value = JSON.parse(text);
        if (value && typeof value === "object") {
          parsed = value as Record<string, unknown>;
        } else {
          parsed = { raw: text };
        }
      } catch {
        parsed = { raw: text };
      }
    }
    return { ok: response.ok, status: response.status, body: parsed };
  }

  private async requestJson(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { ok, status, body: parsed } = await this.requestJsonWithStatus(method, path, body, signal);
    if (!ok) {
      const reason =
        "error" in parsed && parsed.error !== undefined
          ? String(parsed.error)
          : `HTTP ${status} from ${path}`;
      throw new Error(reason);
    }
    return parsed;
  }

  private async runConnectLoop(gen: number): Promise<void> {
    let attempt = 0;

    while (this.running && gen === this.loopGen) {
      this.options.onConnectionStateChange(attempt === 0 ? "connecting" : "reconnecting");

      if (!this.options.network) {
        this.options.onConnectionStateChange("error", {
          stage: "petrobot_x5.ws",
          code: "ERR_NETWORK_UNAVAILABLE",
          reason: "Host network.websocket capability is unavailable",
        });
        return;
      }

      const target = this.options.getTarget();
      const wsUrl = buildEbcWsUrl(target.host, target.port, target.apiToken);
      const headers = buildEbcAuthHeaders(target.apiToken, false, target.clientId);
      const connScope = this.options.scope.fork("ebc-ws");
      this.connScope = connScope;

      let ws: PluginWebSocketConnection | null = null;
      try {
        ws = await this.options.network.connectWebSocket(
          wsUrl,
          { headers },
          connScope,
        );
        if (!this.running || gen !== this.loopGen) {
          await ws.close(1000, "cancelled").catch(() => {});
          await connScope.dispose().catch(() => {});
          return;
        }
        this.ws = ws;
        attempt = 0;
        this.options.onConnectionStateChange("connected");

        // Identify client_id immediately on WS open for ARCH-V3-25 multi-client lease coexistence.
        await ws
          .write(JSON.stringify({ type: "hello", client_id: normalizeEbcClientId(target.clientId) }))
          .catch(() => {});

        // Fetch authoritative REST capabilities and state snapshots on connect.
        void this.refreshSnapshots().catch(() => {});
        this.options.onConnected?.();

        while (this.running && gen === this.loopGen) {
          const raw = await ws.read();
          if (raw === null) break;
          this.handleWsFrame(raw);
        }
      } catch (error) {
        if (!this.running || gen !== this.loopGen) return;
        this.options.onConnectionStateChange("reconnecting", {
          stage: "petrobot_x5.ws",
          code: "ERR_WS_DISCONNECTED",
          reason: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (this.ws === ws) {
          this.ws = null;
        }
        await ws?.close(1000, "cleanup").catch(() => {});
        if (this.connScope === connScope) {
          this.connScope = null;
        }
        await connScope.dispose().catch(() => {});
      }

      if (!this.running || gen !== this.loopGen) return;
      const delayMs =
        this.reconnectDelaysMs[Math.min(attempt, this.reconnectDelaysMs.length - 1)] ?? 3_000;
      attempt += 1;
      await this.sleepReconnect(delayMs);
    }
  }

  private handleWsFrame(raw: string | Uint8Array): void {
    const text =
      typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    if (!text.trim()) return;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(text);
      if (!value || typeof value !== "object") return;
      parsed = value as Record<string, unknown>;
    } catch {
      return;
    }

    const topLease = parseControlLease(parsed.lease);
    if (topLease) {
      this.options.onLeaseChange?.(topLease);
    }

    const reasonCode = String(parsed.reason_code ?? parsed.code ?? parsed.error ?? "").trim().toUpperCase();
    if (reasonCode === "CONTROL_LEASE_HELD") {
      this.emitLeaseConflict("CONTROL_LEASE_HELD", topLease);
      return;
    }

    const msgType = String(parsed.type ?? "").trim().toLowerCase();
    if (msgType === "hello") {
      if (parsed.capabilities && typeof parsed.capabilities === "object") {
        this.options.onCapabilities(parsed.capabilities as EbcCapabilities);
      }
      if (parsed.state && typeof parsed.state === "object") {
        this.notifyLeaseFromObject(parsed.state);
        this.options.onState(parsed.state as EbcState);
      }
      return;
    }
    if (msgType === "state") {
      const stateObj =
        parsed.data && typeof parsed.data === "object"
          ? (parsed.data as EbcState)
          : parsed.state && typeof parsed.state === "object"
            ? (parsed.state as EbcState)
            : null;
      if (stateObj) {
        this.notifyLeaseFromObject(stateObj);
        this.options.onState(stateObj);
      }
      return;
    }
    if (msgType === "event" && typeof parsed.event === "string") {
      const evData =
        parsed.data && typeof parsed.data === "object"
          ? (parsed.data as Record<string, unknown>)
          : undefined;
      const evLease = parseControlLease(evData?.lease);
      if (evLease) {
        this.options.onLeaseChange?.(evLease);
      }
      if (parsed.event.trim().toUpperCase() === "CONTROL_LEASE_HELD") {
        this.emitLeaseConflict("CONTROL_LEASE_HELD", evLease ?? topLease);
      }
      this.options.onBodyEvent({
        type: "event",
        event: parsed.event,
        ts_ms: typeof parsed.ts_ms === "number" ? parsed.ts_ms : undefined,
        data: evData,
      });
    }
  }

  private async closeActiveSocket(): Promise<void> {
    const sock = this.ws;
    this.ws = null;
    if (sock) {
      await sock.close(1000, "stop").catch(() => {});
    }
    const scope = this.connScope;
    this.connScope = null;
    if (scope) {
      await scope.dispose().catch(() => {});
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.reconnectWake) {
      const wake = this.reconnectWake;
      this.reconnectWake = null;
      wake();
    }
  }

  private sleepReconnect(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      this.clearReconnectTimer();
      const wake = () => {
        if (this.reconnectTimer !== null) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.reconnectWake = null;
        resolve();
      };
      this.reconnectWake = wake;
      this.reconnectTimer = setTimeout(wake, Math.max(10, delayMs));
      (this.reconnectTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    });
  }
}
