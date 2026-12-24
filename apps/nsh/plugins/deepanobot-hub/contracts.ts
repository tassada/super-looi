// Shared pure types and helpers for the `deepanobot-hub` thin companion plugin.
// Imported by both `runtime/` and `ui/` so `ui/` never performs non-type `runtime/` imports.

export const DEEPANOBOT_HUB_PLUGIN_ID = "deepanobot-hub";
export const DEEPANOBOT_HUB_VERSION = "0.1.7";

export type HubEntityKind = "person" | "cat" | "dog";

export function parseStrictHubEntityKind(raw: unknown): HubEntityKind | null {
  if (raw === undefined || raw === null) return "person";
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "" || norm === "human" || norm === "person") return "person";
  if (norm === "cat" || norm === "dog") return norm;
  return null;
}

export function normalizeHubEntityKind(raw: unknown): HubEntityKind {
  return parseStrictHubEntityKind(raw) ?? "person";
}

export function hubEntityKindLabel(kind: HubEntityKind): string {
  if (kind === "cat") return "猫";
  if (kind === "dog") return "狗";
  return "人";
}

export type HubConnectionState =
  | "unpaired"
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "backgrounded"
  | "error";

export type HubStageMode = "S1" | "S2" | "S3" | "S4" | "S5";
export type HubSpeedGear = "gentle" | "standard" | "agile" | "high";
export type HubQrTarget = "home_map" | "cockpit";

export interface HubHostProfile {
  readonly id: string;
  readonly label: string;
  readonly primaryWsUrl: string;
  readonly fallbackWsUrls: readonly string[];
  readonly tlsPinnedSha256?: string;
  readonly deviceId?: string;
}

export interface HubRobotSummary {
  readonly id: string;
  readonly name: string;
  readonly connected: boolean;
  readonly activeMode: string;
  readonly guardState: string;
  readonly batteryPct: number | null;
  readonly estop: boolean;
  readonly companionPermitted: boolean;
  readonly isActive: boolean;
  readonly personLocked?: boolean;
  readonly activeTargetId?: string;
  readonly activeTargetName?: string;
  readonly activeTargetKind?: HubEntityKind;
  readonly followTrackState?: string;
  readonly activeTrackingSource?: string;
  readonly followBackend?: string;
}

export interface HubPersonSummary {
  readonly id: string;
  readonly name: string;
  readonly anchorCount: number;
  readonly entityKind: HubEntityKind;
  readonly signatureFormat?: string;
  readonly faceEnrolled?: boolean;
  readonly canUndoOutfit?: boolean;
  readonly wardrobeEpoch?: number;
}

export interface HubOutfitLearnedNotice {
  readonly personId: string;
  readonly personName: string;
  readonly wardrobeEpoch: number;
  readonly expiresAtMs: number;
}

export interface HubMapSummary {
  readonly mapUid: string;
  readonly name: string;
  readonly isActive: boolean;
  readonly sizeBytes: number;
}

export interface HubNewAreaProposal {
  readonly proposalId: string;
  readonly unknownFreeAreaM2: number;
  readonly continuousSec: number;
}

export interface HubPendingDraftSummary {
  readonly draftId: string;
  readonly kind: "ANCHORED" | "UNLINKED";
  readonly sealReason: number;
  readonly draftNodeCount: number;
  readonly draftAreaM2: number;
  readonly motherAreaM2: number;
  readonly bestStitchValid: boolean;
  readonly canReplacePrimary: boolean;
}

export function parsePendingDraftFromDsn(
  raw: Record<string, unknown> | null | undefined,
): {
  readonly hasDraftFields: boolean;
  readonly draftSubmapActive: boolean;
  readonly draftContinuityBroken: boolean;
  readonly hasPendingDraft: boolean;
  readonly pendingDraft: HubPendingDraftSummary | null;
} {
  if (!raw || typeof raw !== "object") {
    return {
      hasDraftFields: false,
      draftSubmapActive: false,
      draftContinuityBroken: false,
      hasPendingDraft: false,
      pendingDraft: null,
    };
  }
  const hasDraftFields =
    typeof raw.draft_phase === "number" ||
    typeof raw.has_pending_draft === "boolean" ||
    typeof raw.draft_submap_active === "boolean" ||
    typeof raw.pending_draft_id === "string";
  if (!hasDraftFields) {
    return {
      hasDraftFields: false,
      draftSubmapActive: false,
      draftContinuityBroken: false,
      hasPendingDraft: false,
      pendingDraft: null,
    };
  }
  let phase = typeof raw.draft_phase === "number" && Number.isFinite(raw.draft_phase)
    ? Math.max(0, Math.min(4, Math.trunc(raw.draft_phase)))
    : -1;
  const hasExplicitPending =
    raw.has_pending_draft === true ||
    (raw.has_pending_draft !== false &&
      typeof raw.pending_draft_id === "string" &&
      raw.pending_draft_id.trim() !== "");
  if (phase < 0 || (phase === 0 && hasExplicitPending)) {
    if (hasExplicitPending) {
      phase = String(raw.pending_draft_kind ?? "").toUpperCase() === "ANCHORED" ? 3 : 4;
    } else if (raw.draft_submap_active === true) {
      phase = raw.draft_continuity_broken === true ? 2 : 1;
    } else {
      phase = 0;
    }
  }
  const draftSubmapActive = phase === 1 || phase === 2;
  const draftContinuityBroken = phase === 2;
  const hasPendingDraft = phase === 3 || phase === 4;
  if (!hasPendingDraft) {
    return {
      hasDraftFields: true,
      draftSubmapActive,
      draftContinuityBroken,
      hasPendingDraft: false,
      pendingDraft: null,
    };
  }
  const draftId = String(raw.pending_draft_id ?? raw.draft_id ?? "").trim();
  const kind: "ANCHORED" | "UNLINKED" = phase === 3 ? "ANCHORED" : "UNLINKED";
  return {
    hasDraftFields: true,
    draftSubmapActive: false,
    draftContinuityBroken: false,
    hasPendingDraft: true,
    pendingDraft: {
      draftId,
      kind,
      sealReason:
        typeof raw.pending_draft_seal_reason === "number"
          ? Math.trunc(raw.pending_draft_seal_reason)
          : typeof raw.seal_reason === "number"
            ? Math.trunc(raw.seal_reason)
            : 0,
      draftNodeCount: typeof raw.draft_node_count === "number" ? Math.max(0, Math.trunc(raw.draft_node_count)) : 0,
      draftAreaM2: typeof raw.draft_area_m2 === "number" && Number.isFinite(raw.draft_area_m2) ? Math.max(0, raw.draft_area_m2) : 0,
      motherAreaM2: typeof raw.mother_area_m2 === "number" && Number.isFinite(raw.mother_area_m2) ? Math.max(0, raw.mother_area_m2) : 0,
      bestStitchValid: raw.draft_best_stitch_valid === true || raw.best_stitch_valid === true,
      canReplacePrimary: raw.draft_can_replace_primary === true || raw.can_replace_primary === true,
    },
  };
}

export type HubFloorplanPoint = readonly [number, number];
export type HubFloorplanPolygon = readonly HubFloorplanPoint[];
export type HubFloorplanSegment = readonly [HubFloorplanPoint, HubFloorplanPoint];

export interface HubFloorplanRoom {
  readonly room_id: string;
  readonly name: string;
  readonly auto_name: string;
  readonly icon?: string;
  readonly color_idx: number;
  readonly area_m2: number;
  readonly label_world: HubFloorplanPoint;
  readonly nav_world: HubFloorplanPoint;
  readonly poly: HubFloorplanPolygon;
}

export interface HubFloorplanScene {
  readonly version: 1;
  readonly map_uid: string;
  readonly grid_digest: string;
  readonly edit_rev: number;
  readonly align_deg: number;
  readonly bounds_world: {
    readonly min_x: number;
    readonly min_y: number;
    readonly max_x: number;
    readonly max_y: number;
  };
  readonly outer_polys: readonly HubFloorplanPolygon[];
  readonly island_polys: readonly HubFloorplanPolygon[];
  readonly rooms: readonly HubFloorplanRoom[];
  readonly seams: readonly HubFloorplanSegment[];
}

export interface HubMapSnapshotView {
  readonly crc: string;
  readonly mapUid: string;
  readonly floorplanEditRev: number;
  readonly dataUri: string | null;
  readonly floorplan: HubFloorplanScene | null;
  readonly width: number;
  readonly height: number;
  readonly resolutionM: number;
  readonly originXM: number;
  readonly originYM: number;
  readonly originYawRad: number;
  readonly robotX: number | null;
  readonly robotY: number | null;
  readonly robotYaw: number | null;
  readonly updatedAtMs: number;
}

export interface DeepanoHubState {
  readonly deviceId: string;
  readonly hosts: readonly HubHostProfile[];
  readonly activeHostId: string | null;
  readonly activeConnectedUrl: string | null;
  readonly connectionState: HubConnectionState;
  readonly selfRole: string | null;
  readonly bulkConnected: boolean;
  readonly rttMs: number | null;
  readonly lastError: string | null;
  readonly bleYielded: boolean;
  readonly visionAvailable: boolean;
  readonly stageMode: HubStageMode;
  readonly stageActive: boolean;
  readonly robots: readonly HubRobotSummary[];
  readonly activeRobotId: string | null;
  readonly speedGear: HubSpeedGear;
  readonly persons: readonly HubPersonSummary[];
  readonly maps: readonly HubMapSummary[];
  readonly activeMapUid: string;
  readonly totalMapBytes: number;
  readonly quotaMapBytes: number;
  readonly maxMaps: number;
  readonly expansionActive: boolean;
  readonly activeTxId: string;
  readonly draftSubmapActive: boolean;
  readonly draftContinuityBroken: boolean;
  readonly hasPendingDraft: boolean;
  readonly pendingDraft: HubPendingDraftSummary | null;
  readonly confirmAbortPending: boolean;
  readonly pendingProposal: HubNewAreaProposal | null;
  readonly pendingInterruptConfirm: {
    readonly label: string;
    readonly command: DeepanoHubCommand;
  } | null;
  readonly mapSnapshot: HubMapSnapshotView | null;
  readonly qrTarget: HubQrTarget;
  readonly lastEstopMs: number | null;
  readonly preemptionNotice: string | null;
  readonly preemptResetSeq: number;
  readonly outfitLearnedNotice: HubOutfitLearnedNotice | null;
}

export type DeepanoHubCommand =
  | { readonly type: "set_stage_mode"; readonly mode: HubStageMode }
  | { readonly type: "close_stage" }
  | { readonly type: "set_qr_target"; readonly target: HubQrTarget }
  | {
      readonly type: "save_host";
      readonly id?: string;
      readonly label: string;
      readonly primaryWsUrl: string;
      readonly fallbackWsUrls?: readonly string[];
      readonly token?: string;
      readonly clearToken?: boolean;
      readonly tlsPinnedSha256?: string;
      readonly activate?: boolean;
    }
  | {
      readonly type: "pair_host";
      readonly id?: string;
      readonly mode: "auto" | "pair" | "claim";
      readonly code: string;
      readonly joinPin?: string;
      readonly label: string;
      readonly primaryWsUrl: string;
      readonly fallbackWsUrls?: readonly string[];
      readonly tlsPinnedSha256?: string;
      readonly activate?: boolean;
    }
  | { readonly type: "clear_tls_pin"; readonly hostId: string }
  | { readonly type: "select_host"; readonly hostId: string }
  | { readonly type: "delete_host"; readonly hostId: string }
  | { readonly type: "connect" }
  | { readonly type: "disconnect" }
  | { readonly type: "select_robot"; readonly robotId: string }
  | { readonly type: "estop"; readonly reason?: string }
  | { readonly type: "set_mode"; readonly mode: string; readonly strategy?: string; readonly confirmInterrupt?: boolean }
  | { readonly type: "set_speed"; readonly gear: HubSpeedGear }
  | { readonly type: "follow_person"; readonly personId: string; readonly personName: string; readonly entityKind?: HubEntityKind; readonly confirmInterrupt?: boolean }
  | { readonly type: "teleop_vector"; readonly speed: number; readonly turn: number }
  | { readonly type: "teleop_release" }
  | { readonly type: "refresh_snapshot"; readonly force?: boolean }
  | { readonly type: "refresh_maps" }
  | { readonly type: "switch_map"; readonly mapUid: string; readonly confirmInterrupt?: boolean }
  | { readonly type: "expansion_action"; readonly action: "confirm" | "dismiss" | "commit" | "abort" | "seal"; readonly proposalId?: string }
  | { readonly type: "request_abort_confirm" }
  | { readonly type: "cancel_abort_confirm" }
  | { readonly type: "nav_goto"; readonly x: number; readonly y: number; readonly confirmInterrupt?: boolean }
  | { readonly type: "nav_cancel" }
  | { readonly type: "undo_outfit"; readonly personId: string; readonly expectedWardrobeEpoch?: number }
  | { readonly type: "dismiss_outfit_notice" }
  | { readonly type: "confirm_pending_interrupt" }
  | { readonly type: "dismiss_pending_interrupt" };

export function isRobotMappingMode(activeMode: string | undefined | null): boolean {
  const up = String(activeMode ?? "").trim().toUpperCase();
  if (!up || up.includes("MAPLESS")) return false;
  return up.includes("MAP") || up.includes("EXPLORE");
}

export function isRobotFollowMode(activeMode: string | undefined | null): boolean {
  const up = String(activeMode ?? "").trim().toUpperCase();
  if (!up) return false;
  return up === "FOLLOW" || up.includes("FOLLOW");
}

export function isRobotAutonomousDrivingMode(activeMode: string | undefined | null): boolean {
  const up = String(activeMode ?? "").trim().toUpperCase();
  if (!up) return false;
  return isRobotFollowMode(up) || isRobotMappingMode(up) || up.includes("NAV") || up.includes("ROAM");
}

const VOICE_ESTOP_RE =
  /(?:急停|紧急停止|立刻停|马上停|快停下|停下来|别动|emergency\s+stop|stop\s+now|e-?stop)/i;
const VOICE_ESTOP_EXACT_RE = /^(?:停|停下|停止|stop|halt)[!！。.,，\s]*$/i;

export function isVoiceEstopText(text: string): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 64) return false;
  return VOICE_ESTOP_RE.test(clean) || VOICE_ESTOP_EXACT_RE.test(clean);
}

export function normalizeSha256Hex(raw: string | undefined | null): string | undefined {
  const clean = String(raw ?? "").trim().replace(/[:-]/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? clean : undefined;
}

/** Normalize a user-entered Hub host/URL into a clean `ws://host:port/ws/hub/v1` without query params. */
const IPV4_LOOPBACK_RE = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

function isBareLoopbackHost(hostPort: string): boolean {
  const lower = hostPort.toLowerCase();
  if (lower.startsWith("[")) {
    return lower === "[::1]" || lower.startsWith("[::1]:");
  }
  if (lower === "::1") return true;
  const hostOnly = lower.split(":")[0] ?? "";
  return hostOnly === "localhost" || IPV4_LOOPBACK_RE.test(hostOnly);
}

function hasExplicitPort(hostPort: string): boolean {
  if (hostPort.startsWith("[")) {
    return /\]:\d+$/.test(hostPort);
  }
  return /:\d+$/.test(hostPort);
}

export function normalizeHubWsUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let candidate = (trimmed.split("#")[0] ?? "").split("?")[0] ?? "";
  if (!/^wss?:\/\//i.test(candidate)) {
    if (/^https?:\/\//i.test(candidate)) {
      candidate = candidate.replace(/^http/i, "ws");
    } else {
      let hostPart = candidate.split("/")[0] ?? "";
      if (hostPart === "::1") {
        candidate = `[::1]${candidate.slice(3)}`;
        hostPart = "[::1]";
      }
      const preferTls = /:18443$/i.test(hostPart) || (!hasExplicitPort(hostPart) && !isBareLoopbackHost(hostPart));
      candidate = preferTls ? `wss://${candidate}` : `ws://${candidate}`;
    }
  }
  const match = /^(wss?):\/\/([^/]+)(\/.*)?$/i.exec(candidate);
  if (!match) return "";
  const scheme = match[1]!.toLowerCase();
  const defaultPort = scheme === "wss" ? "18443" : "18100";
  const authority = hasExplicitPort(match[2]!) ? match[2]! : `${match[2]!}:${defaultPort}`;
  const pathPart = match[3] && match[3] !== "/" ? match[3] : "/ws/hub/v1";
  return `${scheme}://${authority}${pathPart}`;
}

export function withWsLane(baseWsUrl: string, lane: "ctrl" | "bulk"): string {
  const clean = normalizeHubWsUrl(baseWsUrl);
  if (!clean) return "";
  return `${clean}?lane=${lane}`;
}

export function buildCandidateWsUrls(profile: HubHostProfile): string[] {
  const raw = [profile.primaryWsUrl, ...profile.fallbackWsUrls];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const norm = normalizeHubWsUrl(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/** Derive `http://host:port/home-map` or `/cockpit` without any token or query string. */
export function deriveCompanionHttpUrl(wsUrl: string | null | undefined, target: HubQrTarget): string {
  if (!wsUrl) return "";
  const norm = normalizeHubWsUrl(wsUrl);
  const match = /^(wss?):\/\/([^/]+)/i.exec(norm);
  if (!match) return "";
  const httpScheme = match[1] === "wss" ? "https" : "http";
  const suffix = target === "cockpit" ? "/cockpit" : "/home-map";
  return `${httpScheme}://${match[2]!}${suffix}`;
}

export function getActiveRobot(state: DeepanoHubState): HubRobotSummary | null {
  if (state.activeRobotId) {
    const hit = state.robots.find((r) => r.id === state.activeRobotId);
    if (hit) return hit;
  }
  return state.robots.find((r) => r.isActive) ?? state.robots[0] ?? null;
}

export function getActiveFloorLabel(state: DeepanoHubState): string {
  const hit = state.maps.find((m) => m.mapUid === state.activeMapUid || m.isActive);
  return hit?.name || (state.activeMapUid ? state.activeMapUid.slice(0, 8) : "默认地图");
}

export function computeSnapshotFitSize(
  gridWidth: number,
  gridHeight: number,
  maxWidth: number,
  maxHeight: number,
): { readonly width: number; readonly height: number } {
  if (
    !Number.isFinite(gridWidth) ||
    !Number.isFinite(gridHeight) ||
    gridWidth <= 0 ||
    gridHeight <= 0 ||
    maxWidth <= 0 ||
    maxHeight <= 0
  ) {
    return { width: maxWidth, height: maxHeight };
  }
  const scale = Math.min(maxWidth / gridWidth, maxHeight / gridHeight);
  return {
    width: Math.max(1, Math.round(gridWidth * scale)),
    height: Math.max(1, Math.round(gridHeight * scale)),
  };
}

export function snapshotTapToWorld(
  snap: Pick<HubMapSnapshotView, "width" | "height" | "resolutionM" | "originXM" | "originYM" | "originYawRad">,
  localX: number,
  localY: number,
  displayWidth: number,
  displayHeight: number,
): { readonly x: number; readonly y: number } | null {
  if (
    !Number.isFinite(localX) ||
    !Number.isFinite(localY) ||
    !Number.isFinite(displayWidth) ||
    !Number.isFinite(displayHeight) ||
    displayWidth <= 0 ||
    displayHeight <= 0 ||
    snap.width <= 0 ||
    snap.height <= 0 ||
    snap.resolutionM <= 0
  ) {
    return null;
  }
  if (localX < 0 || localX > displayWidth || localY < 0 || localY > displayHeight) {
    return null;
  }
  const u = Math.max(0, Math.min(1, localX / displayWidth));
  const v = Math.max(0, Math.min(1, localY / displayHeight));
  const lx = u * snap.width * snap.resolutionM;
  const ly = (1 - v) * snap.height * snap.resolutionM;
  const yaw = Number.isFinite(snap.originYawRad) ? snap.originYawRad : 0;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const wx = snap.originXM + lx * c - ly * s;
  const wy = snap.originYM + lx * s + ly * c;
  return {
    x: Number(wx.toFixed(3)),
    y: Number(wy.toFixed(3)),
  };
}

export interface FloorplanCanvasFit {
  readonly midRx: number;
  readonly midRy: number;
  readonly scale: number;
  readonly cosA: number;
  readonly sinA: number;
  readonly alignRad: number;
  readonly width: number;
  readonly height: number;
}

/** Compute exact rigid fit for a Scheme C `HubFloorplanScene` inside a native `<Canvas>`. */
export function computeFloorplanFit(
  scene: HubFloorplanScene,
  canvasWidth: number,
  canvasHeight: number,
  pad = 14,
): FloorplanCanvasFit | null {
  if (canvasWidth <= 0 || canvasHeight <= 0 || scene.outer_polys.length === 0) return null;
  const alignRad = ((Number.isFinite(scene.align_deg) ? scene.align_deg : 0) * Math.PI) / 180;
  const cosA = Math.cos(alignRad);
  const sinA = Math.sin(alignRad);
  let minRx = Infinity;
  let maxRx = -Infinity;
  let minRy = Infinity;
  let maxRy = -Infinity;
  for (const poly of scene.outer_polys) {
    for (const [wx, wy] of poly) {
      const rx = wx * cosA + wy * sinA;
      const ry = wx * sinA - wy * cosA;
      if (rx < minRx) minRx = rx;
      if (rx > maxRx) maxRx = rx;
      if (ry < minRy) minRy = ry;
      if (ry > maxRy) maxRy = ry;
    }
  }
  if (!Number.isFinite(minRx) || !Number.isFinite(maxRx)) return null;
  const spanRx = Math.max(0.5, maxRx - minRx);
  const spanRy = Math.max(0.5, maxRy - minRy);
  const availW = Math.max(20, canvasWidth - pad * 2);
  const availH = Math.max(20, canvasHeight - pad * 2);
  const scale = Math.min(availW / spanRx, availH / spanRy);
  return {
    midRx: 0.5 * (minRx + maxRx),
    midRy: 0.5 * (minRy + maxRy),
    scale,
    cosA,
    sinA,
    alignRad,
    width: canvasWidth,
    height: canvasHeight,
  };
}

/** ROS world meters -> native `<Canvas>` points (aligned upright by `scene.align_deg`). */
export function floorplanWorldToCanvas(
  wx: number,
  wy: number,
  fit: FloorplanCanvasFit,
): { readonly x: number; readonly y: number } {
  const rx = wx * fit.cosA + wy * fit.sinA;
  const ry = wx * fit.sinA - wy * fit.cosA;
  return {
    x: fit.width * 0.5 + (rx - fit.midRx) * fit.scale,
    y: fit.height * 0.5 + (ry - fit.midRy) * fit.scale,
  };
}

/** Exact inverse: native `<Canvas>` tap points -> ROS world meters (self-inverse orthogonal matrix). */
export function floorplanTapToWorld(
  scene: HubFloorplanScene,
  localX: number,
  localY: number,
  canvasWidth: number,
  canvasHeight: number,
  pad = 14,
): { readonly x: number; readonly y: number } | null {
  if (!Number.isFinite(localX) || !Number.isFinite(localY)) return null;
  if (localX < 0 || localX > canvasWidth || localY < 0 || localY > canvasHeight) return null;
  const fit = computeFloorplanFit(scene, canvasWidth, canvasHeight, pad);
  if (!fit || fit.scale <= 0) return null;
  const rx = fit.midRx + (localX - fit.width * 0.5) / fit.scale;
  const ry = fit.midRy + (localY - fit.height * 0.5) / fit.scale;
  const wx = rx * fit.cosA + ry * fit.sinA;
  const wy = rx * fit.sinA - ry * fit.cosA;
  return { x: Number(wx.toFixed(3)), y: Number(wy.toFixed(3)) };
}

export function hitTestHubFloorplanRoom(
  wx: number,
  wy: number,
  scene: HubFloorplanScene | null | undefined,
): HubFloorplanRoom | null {
  if (!scene || scene.rooms.length === 0) return null;
  for (const rm of scene.rooms) {
    const poly = rm.poly;
    if (poly.length < 3) continue;
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i]![0];
      const yi = poly[i]![1];
      const xj = poly[j]![0];
      const yj = poly[j]![1];
      if ((yi > wy) !== (yj > wy) && wx < ((xj - xi) * (wy - yi)) / (yj - yi + 1e-18) + xi) {
        inside = !inside;
      }
    }
    if (inside) return rm;
  }
  return null;
}

export const STAGE_FLOORPLAN_PAD = 14;

export function parseHubFloorplanScene(raw: unknown): HubFloorplanScene | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (
    o.version !== 1 ||
    !Array.isArray(o.outer_polys) ||
    !Array.isArray(o.island_polys) ||
    !Array.isArray(o.rooms) ||
    !Array.isArray(o.seams)
  ) {
    return null;
  }
  return o as unknown as HubFloorplanScene;
}

/** Deterministic CJK/ASCII text width estimate at 9px font (avoids relying on unimplemented NSH `measureText`). */
export function estimateStageLabelWidthPx(text: string): number {
  let w = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    w += code > 0x2e7f ? 9.4 : 5.4;
  }
  return Math.ceil(w);
}

export interface StageRoomBadgeBox {
  readonly room: HubFloorplanRoom;
  readonly label: string;
  readonly cx: number;
  readonly cy: number;
  readonly bw: number;
  readonly bh: number;
}

/** Area-descending greedy AABB room badge placement with truncation and vertical nudge avoidance. */
export function layoutStageRoomBadges(
  rooms: readonly HubFloorplanRoom[],
  fit: FloorplanCanvasFit,
): StageRoomBadgeBox[] {
  const sorted = [...rooms].sort((a, b) => b.area_m2 - a.area_m2);
  const placed: Array<StageRoomBadgeBox & { readonly bx: number; readonly by: number }> = [];
  const bh = 15;
  const maxBw = 96;
  const gap = 3;
  const nudges = [0, -11, 11, -22, 22];

  const overlaps = (bx: number, by: number, bw: number): boolean => {
    for (const p of placed) {
      if (bx < p.bx + p.bw + gap && bx + bw + gap > p.bx && by < p.by + p.bh + gap && by + bh + gap > p.by) {
        return true;
      }
    }
    return false;
  };

  for (const rm of sorted) {
    const sp = floorplanWorldToCanvas(rm.label_world[0], rm.label_world[1], fit);
    const suffix = ` · ${rm.area_m2.toFixed(0)}m²`;
    let name = rm.name;
    let label = `${name}${suffix}`;
    while (name.length > 1 && estimateStageLabelWidthPx(label) + 10 > maxBw) {
      name = name.slice(0, -1);
      label = `${name}…${suffix}`;
    }
    const bw = Math.max(36, Math.min(maxBw, estimateStageLabelWidthPx(label) + 10));
    let chosenY: number | null = null;
    for (const dy of nudges) {
      const cy = sp.y + dy;
      const bx = sp.x - bw * 0.5;
      const by = cy - bh * 0.5;
      if (!overlaps(bx, by, bw)) {
        chosenY = cy;
        break;
      }
    }
    if (chosenY === null) continue;
    placed.push({
      room: rm,
      label,
      cx: sp.x,
      cy: chosenY,
      bw,
      bh,
      bx: sp.x - bw * 0.5,
      by: chosenY - bh * 0.5,
    });
  }
  return placed;
}
