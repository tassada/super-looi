// Shared pure types and helpers for the `deepanobot-hub` thin companion plugin.
// Imported by both `runtime/` and `ui/` so `ui/` never performs non-type `runtime/` imports.

export const DEEPANOBOT_HUB_PLUGIN_ID = "deepanobot-hub";
export const DEEPANOBOT_HUB_VERSION = "0.1.6";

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
}

export interface HubPersonSummary {
  readonly id: string;
  readonly name: string;
  readonly anchorCount: number;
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

export interface HubMapSnapshotView {
  readonly crc: string;
  readonly dataUri: string | null;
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
  readonly pendingProposal: HubNewAreaProposal | null;
  readonly mapSnapshot: HubMapSnapshotView | null;
  readonly qrTarget: HubQrTarget;
  readonly lastEstopMs: number | null;
  readonly preemptionNotice: string | null;
  readonly preemptResetSeq: number;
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
  | { readonly type: "set_mode"; readonly mode: string; readonly strategy?: string }
  | { readonly type: "set_speed"; readonly gear: HubSpeedGear }
  | { readonly type: "follow_person"; readonly personId: string; readonly personName: string }
  | { readonly type: "teleop_vector"; readonly speed: number; readonly turn: number }
  | { readonly type: "teleop_release" }
  | { readonly type: "refresh_snapshot"; readonly force?: boolean }
  | { readonly type: "refresh_maps" }
  | { readonly type: "switch_map"; readonly mapUid: string }
  | { readonly type: "expansion_action"; readonly action: "confirm" | "dismiss" | "commit" | "abort"; readonly proposalId?: string }
  | { readonly type: "nav_goto"; readonly x: number; readonly y: number }
  | { readonly type: "nav_cancel" };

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
