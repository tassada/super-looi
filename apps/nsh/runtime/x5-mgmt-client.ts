import type {
  DeepanoBotSpeedGear,
  EbcCapabilities,
  EbcMapSnapshotResponse,
  EbcMapStatus,
  EbcPersonEntry,
  EbcPlaceEntry,
  EbcStackStatusResponse,
  EmbodiedPolicy,
  EmbodiedPolicyPatch,
} from "../plugins/petrobot-x5/contracts.js";

export interface X5HttpResult<T = Record<string, unknown>> {
  readonly ok: boolean;
  readonly status: number;
  readonly data: T | null;
}

export type X5HttpRequester = <T = Record<string, unknown>>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  payload?: Record<string, unknown>,
) => Promise<X5HttpResult<T>>;

export interface X5MutationResponse {
  readonly ok?: boolean;
  readonly accepted?: boolean;
  readonly starting?: boolean;
  readonly active_mode?: string;
  readonly target_stack?: string;
  readonly reason_code?: string;
  readonly message?: string;
  readonly detail?: string;
  readonly reason?: string;
  readonly error?: string;
  readonly stack?: EbcStackStatusResponse;
  readonly [key: string]: unknown;
}

export const X5_HTTP_DEFAULT_TIMEOUT_MS = 8_000;
export const X5_HTTP_LONG_MUTATION_TIMEOUT_MS = 25_000;

/**
 * Resolve HTTP timeout for X5 `:18095` requests.
 * Mode switches / nav goto / stack reset may spawn ROS nodes and exceed 8s;
 * read-only polling keeps 8s so LAN stalls fail fast.
 */
export function resolveX5HttpTimeoutMs(method: string, path: string): number {
  if (method.toUpperCase() !== "POST") return X5_HTTP_DEFAULT_TIMEOUT_MS;
  const clean = (path.startsWith("/") ? path : `/${path}`).split("?")[0] ?? "";
  if (
    clean === "/api/mgmt/v1/map/mode" ||
    clean === "/api/mgmt/v1/map/reset" ||
    clean === "/api/mgmt/v1/stack/select" ||
    clean === "/api/mgmt/v1/nav/goto" ||
    clean === "/api/mgmt/v1/persons/enroll" ||
    clean === "/api/ebc/v1/intent"
  ) {
    return X5_HTTP_LONG_MUTATION_TIMEOUT_MS;
  }
  return X5_HTTP_DEFAULT_TIMEOUT_MS;
}

/** Check whether a reset-map / stack-select mutation spawned an async background transition. */
export function isAsyncStackTransitionStarted(
  data: X5MutationResponse | Record<string, unknown> | null | undefined,
): boolean {
  if (!data || typeof data !== "object") return false;
  const rec = data as Record<string, unknown>;
  if (rec.starting === true) return true;
  const nested = rec.reset_result;
  if (nested && typeof nested === "object" && (nested as Record<string, unknown>).starting === true) {
    return true;
  }
  return false;
}

/**
 * Synchronous single-flight re-entrancy gate for mobile UI actions.
 * Immune to the 1-2 frame async lag between JS signal updates and native Button `disabled` props.
 */
export function createSingleFlightGate() {
  let active = false;
  return {
    isActive: () => active,
    async run<T>(task: () => Promise<T>): Promise<{ readonly ran: boolean; readonly value?: T }> {
      if (active) return { ran: false };
      active = true;
      try {
        const value = await task();
        return { ran: true, value };
      } finally {
        active = false;
      }
    },
  };
}

/** Extract a human-readable error message from a Robot SSOT HTTP response. */
export function formatX5ErrorMessage(
  res: X5HttpResult<X5MutationResponse | Record<string, unknown>>,
  fallback: string,
): string {
  const data = res.data as Record<string, unknown> | null;
  const extract = (obj: Record<string, unknown> | null | undefined): string | null => {
    if (!obj || typeof obj !== "object") return null;
    for (const key of ["message", "detail", "reason", "error"] as const) {
      const val = obj[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
    if (typeof obj.reason_code === "string" && obj.reason_code.trim().length > 0) {
      return `${fallback} (${obj.reason_code.trim()})`;
    }
    return null;
  };
  const top = extract(data);
  if (top) return top;
  const nested =
    data && typeof data.result === "object" && data.result !== null
      ? extract(data.result as Record<string, unknown>)
      : null;
  if (nested) return nested;
  return res.status > 0 ? `${fallback} (HTTP ${res.status})` : fallback;
}

/** Extract canonical CRC token (`crc` preferred, legacy `crc32` fallback) from a snapshot. */
export function getSnapshotCrcToken(snap: EbcMapSnapshotResponse | null | undefined): string {
  if (!snap) return "";
  if (typeof snap.crc === "number" && Number.isFinite(snap.crc) && snap.crc !== 0) {
    return String(snap.crc);
  }
  if (typeof snap.crc === "string" && snap.crc.trim() && snap.crc.trim() !== "0") {
    return snap.crc.trim();
  }
  if (typeof snap.crc32 === "string" && snap.crc32.trim() && snap.crc32.trim() !== "0") {
    return snap.crc32.trim();
  }
  return "";
}

function isTrueMapClear(
  prev: EbcMapSnapshotResponse | null,
  next: EbcMapSnapshotResponse,
): boolean {
  if (next.transitioning === true) return true;
  if (next.stack_kind === "OFFLINE") return true;
  if (prev?.stack_kind && next.stack_kind && prev.stack_kind !== next.stack_kind) {
    return true;
  }
  if (next.has_map === false) {
    const nodes = typeof next.map_nodes_count === "number" ? next.map_nodes_count : 0;
    if (nodes <= 0) return true;
  }
  return false;
}

/**
 * Merge a fresh `GET /api/mgmt/v1/map/snapshot` response into the previous cached snapshot.
 * Preserves the cached PNG & grid geometry on `unchanged: true` AND on transient RPC misses
 * (`has_map: false` while `map_nodes_count > 0` and not transitioning), while honoring true
 * clears (transitioning, OFFLINE, stack_kind change, or genuinely empty DB `map_nodes_count === 0`).
 */
export function mergeMapSnapshot(
  prev: EbcMapSnapshotResponse | null,
  next: EbcMapSnapshotResponse,
): EbcMapSnapshotResponse {
  if (!prev) {
    return next;
  }
  if (isTrueMapClear(prev, next)) {
    return next;
  }
  const hasPrevMedia = Boolean(prev.has_map && prev.image_data_uri && prev.grid);
  const isUnchanged = Boolean(next.unchanged);
  const isTransientRpcMiss =
    !next.has_map &&
    typeof next.map_nodes_count === "number" &&
    next.map_nodes_count > 0 &&
    !next.transitioning;
  const isMissingMediaSameCrc =
    next.has_map &&
    !next.image_data_uri &&
    getSnapshotCrcToken(next) !== "" &&
    getSnapshotCrcToken(next) === getSnapshotCrcToken(prev);

  if (hasPrevMedia && (isUnchanged || isTransientRpcMiss || isMissingMediaSameCrc)) {
    return {
      ...prev,
      ...next,
      has_map: true,
      stale: isTransientRpcMiss ? true : next.stale,
      source: next.source || prev.source,
      grid: next.grid ?? prev.grid,
      image_mime: next.image_mime ?? prev.image_mime,
      image_data_uri: next.image_data_uri ?? prev.image_data_uri,
      image_bytes: next.image_bytes ?? prev.image_bytes,
      crc:
        typeof next.crc === "number" && next.crc !== 0
          ? next.crc
          : typeof next.crc === "string" && next.crc.trim() && next.crc.trim() !== "0"
            ? next.crc
            : prev.crc,
      crc32: next.crc32 ?? prev.crc32,
    };
  }
  return next;
}

/**
 * Return true iff render-relevant fields differ between two map snapshots.
 * Ignores volatile polling metadata (`ts_ms`, `unchanged`) so stationary polling
 * does not trigger redundant full-tree re-renders on iOS.
 */
export function hasVisualSnapshotChanged(
  prev: EbcMapSnapshotResponse | null,
  next: EbcMapSnapshotResponse,
): boolean {
  if (!prev) return true;
  if (
    prev.ok !== next.ok ||
    prev.has_map !== next.has_map ||
    Boolean(prev.stale) !== Boolean(next.stale) ||
    Boolean(prev.transitioning) !== Boolean(next.transitioning) ||
    (prev.source ?? "") !== (next.source ?? "") ||
    (prev.stack_kind ?? "") !== (next.stack_kind ?? "") ||
    (prev.active_mode ?? "") !== (next.active_mode ?? "") ||
    (prev.guard_state ?? "") !== (next.guard_state ?? "") ||
    (prev.slam_intent ?? "") !== (next.slam_intent ?? "") ||
    Boolean(prev.companion_permitted) !== Boolean(next.companion_permitted) ||
    Boolean(prev.teleop_permitted) !== Boolean(next.teleop_permitted) ||
    (prev.trigger_bits ?? 0) !== (next.trigger_bits ?? 0) ||
    Boolean(prev.estop) !== Boolean(next.estop) ||
    Boolean(prev.low_battery_latched) !== Boolean(next.low_battery_latched) ||
    Boolean(prev.perception_guard_blocking) !== Boolean(next.perception_guard_blocking) ||
    (prev.perception_guard_reason ?? "") !== (next.perception_guard_reason ?? "") ||
    (prev.blocker ?? "") !== (next.blocker ?? "") ||
    (prev.blocker_label ?? "") !== (next.blocker_label ?? "") ||
    (prev.near_obstacle_m ?? null) !== (next.near_obstacle_m ?? null) ||
    (prev.map_nodes_count ?? 0) !== (next.map_nodes_count ?? 0) ||
    Boolean(prev.is_empty_map) !== Boolean(next.is_empty_map) ||
    (prev.image_data_uri ?? "") !== (next.image_data_uri ?? "") ||
    (prev.image_bytes ?? 0) !== (next.image_bytes ?? 0) ||
    getSnapshotCrcToken(prev) !== getSnapshotCrcToken(next)
  ) {
    return true;
  }

  const pg = prev.grid ?? null;
  const ng = next.grid ?? null;
  if (Boolean(pg) !== Boolean(ng)) return true;
  if (
    pg &&
    ng &&
    (pg.width !== ng.width ||
      pg.height !== ng.height ||
      pg.resolution_m !== ng.resolution_m ||
      pg.origin_x_m !== ng.origin_x_m ||
      pg.origin_y_m !== ng.origin_y_m ||
      (pg.origin_yaw_rad ?? 0) !== (ng.origin_yaw_rad ?? 0))
  ) {
    return true;
  }

  const pp = prev.robot_pose ?? null;
  const np = next.robot_pose ?? null;
  if (Boolean(pp) !== Boolean(np)) return true;
  if (
    pp &&
    np &&
    (pp.valid !== np.valid || pp.x !== np.x || pp.y !== np.y || pp.yaw !== np.yaw)
  ) {
    return true;
  }

  const pGoal = prev.active_nav_goal !== undefined ? prev.active_nav_goal : prev.nav_goal ?? null;
  const nGoal = next.active_nav_goal !== undefined ? next.active_nav_goal : next.nav_goal ?? null;
  if (Boolean(pGoal) !== Boolean(nGoal)) return true;
  if (
    pGoal &&
    nGoal &&
    ((pGoal.goal_id ?? "") !== (nGoal.goal_id ?? "") ||
      (pGoal.status ?? "") !== (nGoal.status ?? "") ||
      pGoal.x !== nGoal.x ||
      pGoal.y !== nGoal.y ||
      pGoal.yaw !== nGoal.yaw ||
      (pGoal.label ?? "") !== (nGoal.label ?? "") ||
      (pGoal.name ?? "") !== (nGoal.name ?? ""))
  ) {
    return true;
  }

  const pPlaces = prev.places ?? [];
  const nPlaces = next.places ?? [];
  if (pPlaces.length !== nPlaces.length) return true;
  for (let i = 0; i < pPlaces.length; i += 1) {
    const a = pPlaces[i];
    const b = nPlaces[i];
    if (
      (a.id ?? "") !== (b.id ?? "") ||
      a.name !== b.name ||
      a.x !== b.x ||
      a.y !== b.y ||
      a.yaw !== b.yaw
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Thin typed client over `store.requestX5Http` encapsulating all PetRobot X5 `:18095`
 * Robot SSOT API paths so UI components never hardcode raw `/api/...` routes.
 */
export function createX5MgmtClient(request: X5HttpRequester) {
  return {
    getCapabilities() {
      return request<EbcCapabilities>("GET", "/api/ebc/v1/capabilities");
    },

    getStack() {
      return request<EbcStackStatusResponse>("GET", "/api/mgmt/v1/stack");
    },

    selectStack(stackKind: string, options?: { readonly forceRestart?: boolean }) {
      const payload: Record<string, unknown> = { stack_kind: stackKind };
      if (options?.forceRestart) {
        payload.force_restart = true;
      }
      return request<X5MutationResponse>("POST", "/api/mgmt/v1/stack/select", payload);
    },

    getMapStatus() {
      return request<EbcMapStatus>("GET", "/api/mgmt/v1/map/status");
    },

    getMapSnapshot(options?: { readonly sinceCrc?: string; readonly maxDim?: number }) {
      const maxDim =
        typeof options?.maxDim === "number" && Number.isFinite(options.maxDim)
          ? Math.max(128, Math.min(1024, Math.round(options.maxDim)))
          : 512;
      const since = options?.sinceCrc?.trim();
      const qs = since
        ? `/api/mgmt/v1/map/snapshot?format=json&max_dim=${maxDim}&since_crc=${encodeURIComponent(since)}`
        : `/api/mgmt/v1/map/snapshot?format=json&max_dim=${maxDim}`;
      return request<EbcMapSnapshotResponse>("GET", qs);
    },

    setMapMode(mode: string) {
      return request<X5MutationResponse>("POST", "/api/mgmt/v1/map/mode", { mode });
    },

    resetMap() {
      return request<X5MutationResponse>("POST", "/api/mgmt/v1/map/reset", {
        confirm: "RESET_MAP",
      });
    },

    navGoto(target: {
      readonly x?: number;
      readonly y?: number;
      readonly yaw?: number;
      readonly place_name?: string;
      readonly label?: string;
    }) {
      const payload: Record<string, unknown> = {};
      if (typeof target.x === "number" && Number.isFinite(target.x)) payload.x = target.x;
      if (typeof target.y === "number" && Number.isFinite(target.y)) payload.y = target.y;
      if (typeof target.yaw === "number" && Number.isFinite(target.yaw)) payload.yaw = target.yaw;
      if (typeof target.place_name === "string" && target.place_name.trim()) {
        payload.place_name = target.place_name.trim();
      }
      if (typeof target.label === "string" && target.label.trim()) {
        payload.label = target.label.trim();
      }
      return request<X5MutationResponse>("POST", "/api/mgmt/v1/nav/goto", payload);
    },

    navCancel(reason = "app_user_cancel") {
      return request<X5MutationResponse>("POST", "/api/mgmt/v1/nav/cancel", { reason });
    },

    listPlaces() {
      return request<{ readonly ok?: boolean; readonly places?: readonly EbcPlaceEntry[] }>(
        "GET",
        "/api/mgmt/v1/places",
      );
    },

    upsertCurrentPosePlace(name: string) {
      return request<X5MutationResponse>("POST", "/api/mgmt/v1/places", {
        name: name.trim(),
        use_current_pose: true,
      });
    },

    deletePlace(name: string) {
      return request<X5MutationResponse>(
        "DELETE",
        `/api/mgmt/v1/places/${encodeURIComponent(name)}`,
      );
    },

    listPersons() {
      return request<{ readonly ok?: boolean; readonly persons?: readonly EbcPersonEntry[] }>(
        "GET",
        "/api/mgmt/v1/persons",
      );
    },

    enrollPerson(displayName: string) {
      return request<X5MutationResponse>("POST", "/api/mgmt/v1/persons/enroll", {
        display_name: displayName.trim(),
      });
    },

    deletePerson(personId: string) {
      return request<X5MutationResponse>(
        "DELETE",
        `/api/mgmt/v1/persons/${encodeURIComponent(personId)}`,
      );
    },

    followPerson(personId: string) {
      return request<X5MutationResponse>("POST", "/api/ebc/v1/intent", {
        intent: "follow_person",
        person_id: personId,
      });
    },

    getPolicy() {
      return request<{ readonly ok?: boolean; readonly policy?: EmbodiedPolicy }>(
        "GET",
        "/api/mgmt/v1/policy",
      );
    },

    updatePolicy(patch: EmbodiedPolicyPatch & { readonly speed_gear?: DeepanoBotSpeedGear }) {
      return request<X5MutationResponse>(
        "PUT",
        "/api/mgmt/v1/policy",
        patch as Record<string, unknown>,
      );
    },

    triggerEstop() {
      return request<X5MutationResponse>("POST", "/api/ebc/v1/estop", {});
    },

    acquireLease(options?: { readonly forceTakeover?: boolean; readonly ttlSec?: number }) {
      const payload: Record<string, unknown> = {
        force_takeover: Boolean(options?.forceTakeover),
      };
      if (typeof options?.ttlSec === "number" && Number.isFinite(options.ttlSec) && options.ttlSec > 0) {
        payload.ttl_sec = options.ttlSec;
      }
      return request<X5MutationResponse>("POST", "/api/mgmt/v1/lease/acquire", payload);
    },
  };
}

export type X5MgmtClient = ReturnType<typeof createX5MgmtClient>;
