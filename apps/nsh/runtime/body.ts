import type { BodyActionLease, BodyPrimitive, BodyStopRequest, BodySupervisorState, SelfEventWindow, UserActionRef } from "@super-looi/contracts";
import {
  BodySupervisor,
  CrossPlatformBleTransport,
  HEAD_MAX_DEGREES,
  HEAD_MIN_DEGREES,
  HEAD_POSE_DEGREES,
  MOVE_HEARTBEAT_MS,
  SimulatedBleTransport,
  X5WsTransport,
  X5_DEFAULT_CLIENT_ID,
  X5_DEFAULT_HOST,
  X5_DEFAULT_PORT,
  normalizeX5ClientId,
  type CharacteristicKey,
  type HeadPayloadKey,
  type LooiConnectTarget,
  type LooiDeviceCandidate,
  type LooiPowerStatus,
  type NativeBleAdapter,
  type X5ControlLease,
  type X5DiscoveredRobot,
  type X5LeaseConflictInfo,
  type X5WebSocketFactory,
} from "../../../packages/looi-driver/src/index.js";
import type { Vault } from "./vault.js";
import type { BodyServoLease, EffectScope } from "./plugins/contracts.js";
import { PluginKernelError } from "./plugins/errors.js";
import type { BodyCliffState, BodySensorPacket } from "./plugins/shared-types.js";
import { resolveX5HttpTimeoutMs } from "./x5-mgmt-client.js";

/**
 * Parses a raw `FED9` cliff packet (`01 FL FR RL RR`, 5 bytes, active-low `00` = cliff triggered, `01` = safe surface).
 */
export function parseCliffPacket(rawHex: string, receivedAtMs = Date.now()): BodyCliffState | null {
  const cleanHex = rawHex.replace(/\s+/g, "").toLowerCase();
  if (cleanHex.length !== 10 || !cleanHex.startsWith("01") || !/^[0-9a-f]{10}$/.test(cleanHex)) {
    return null;
  }
  const fl = Number.parseInt(cleanHex.slice(2, 4), 16) === 0;
  const fr = Number.parseInt(cleanHex.slice(4, 6), 16) === 0;
  const rl = Number.parseInt(cleanHex.slice(6, 8), 16) === 0;
  const rr = Number.parseInt(cleanHex.slice(8, 10), 16) === 0;
  return {
    flTriggered: fl,
    frTriggered: fr,
    rlTriggered: rl,
    rrTriggered: rr,
    anyTriggered: fl || fr || rl || rr,
    receivedAtMs,
    rawHex: cleanHex,
  };
}

export type BodyServoPreemptReason =
  | "user_stop"
  | "user_panel"
  | "voice_command"
  | "undocked"
  | "higher_plugin";

interface ActivePluginServoState {
  readonly id: number;
  readonly pluginId: string;
  readonly priority: "foreground_stage" | "wake_orientation" | "background_companion";
  motorLease: BodyActionLease | null;
  renewTimer: ReturnType<typeof setInterval> | null;
  motion: BodyMotionVector;
  pendingMotion: BodyMotionVector | null;
  driveFlushPromise: Promise<void> | null;
  driveGeneration: number;
  preemptedReason: BodyServoPreemptReason | null;
  released: boolean;
  readonly preemptListeners: Set<(reason: BodyServoPreemptReason) => void>;
}

export type BodyConnectionMode = "disabled" | "real_ble" | "simulation" | "x5_ws";

export interface BodyConfiguration {
  mode: BodyConnectionMode;
  savedDeviceId: string;
  savedDeviceName: string;
  autoConnect: boolean;
  x5Host?: string;
  x5Port?: number;
  x5Token?: string;
  x5ClientId?: string;
}

export interface BodyX5LeaseConflict {
  readonly reasonCode: string;
  readonly holderClientId: string;
  readonly remainingSec: number;
  readonly atMs: number;
}

export interface BodyMotionVector {
  speed: number;
  turn: number;
}

export interface BodyHardwareCapabilities {
  chassisDrive: boolean;
  inPlaceSpin: boolean;
  lateralStrafe: boolean;
  headPitch: boolean;
  fillLight: boolean;
  mapBuilding: boolean;
  mapSnapshot: boolean;
}

export function defaultBodyHardwareCapabilities(
  mode: BodyConnectionMode,
): BodyHardwareCapabilities {
  if (mode === "x5_ws") {
    return {
      chassisDrive: true,
      inPlaceSpin: true,
      lateralStrafe: true,
      headPitch: false,
      fillLight: false,
      mapBuilding: true,
      mapSnapshot: true,
    };
  }
  if (mode === "real_ble" || mode === "simulation") {
    return {
      chassisDrive: true,
      inPlaceSpin: true,
      lateralStrafe: false,
      headPitch: true,
      fillLight: true,
      mapBuilding: false,
      mapSnapshot: false,
    };
  }
  return {
    chassisDrive: false,
    inPlaceSpin: false,
    lateralStrafe: false,
    headPitch: false,
    fillLight: false,
    mapBuilding: false,
    mapSnapshot: false,
  };
}

export function resolveBodyHardwareCapabilities(
  mode: BodyConnectionMode,
  rawCapabilities?: Record<string, unknown> | null,
): BodyHardwareCapabilities {
  const base = defaultBodyHardwareCapabilities(mode);
  if (mode !== "x5_ws" || !rawCapabilities || typeof rawCapabilities !== "object") {
    return base;
  }
  const nested =
    rawCapabilities.hardware_capabilities &&
    typeof rawCapabilities.hardware_capabilities === "object"
      ? (rawCapabilities.hardware_capabilities as Record<string, unknown>)
      : null;
  const pickBool = (
    nestedKey: string,
    legacyKey: string | null,
    fallback: boolean,
  ): boolean => {
    if (nested && typeof nested[nestedKey] === "boolean") {
      return nested[nestedKey] as boolean;
    }
    if (legacyKey && typeof rawCapabilities[legacyKey] === "boolean") {
      return rawCapabilities[legacyKey] as boolean;
    }
    return fallback;
  };
  return {
    chassisDrive: pickBool("chassis_drive", null, base.chassisDrive),
    inPlaceSpin: pickBool("in_place_spin", "can_spin_in_place", base.inPlaceSpin),
    lateralStrafe: pickBool("lateral_strafe", "can_strafe", base.lateralStrafe),
    headPitch: pickBool("head_pitch", "has_head_gimbal", base.headPitch),
    fillLight: pickBool("fill_light", "has_fill_light", base.fillLight),
    mapBuilding: pickBool("map_building", null, base.mapBuilding),
    mapSnapshot: pickBool("map_snapshot", null, base.mapSnapshot),
  };
}

export interface BodyStatusSnapshot {
  mode: BodyConnectionMode;
  simulation: boolean;
  permission: "granted" | "denied" | "undetermined" | "unavailable";
  supervisorState: BodySupervisorState;
  connected: boolean;
  isDocked: boolean;
  lightOn: boolean;
  lightBrightness: number;
  powerStatus: LooiPowerStatus | null;
  powerReading: boolean;
  motion: BodyMotionVector;
  headPose: HeadPayloadKey | "custom";
  headDegrees: number;
  hardwareCapabilities: BodyHardwareCapabilities;
  deviceId: string | null;
  deviceName: string;
  autoConnect: boolean;
  scanning: boolean;
  scanCompleted: boolean;
  connecting: boolean;
  candidates: LooiDeviceCandidate[];
  lastVerifiedAt: string | null;
  error: string | null;
  x5LeaseConflict?: BodyX5LeaseConflict | null;
}

export type BodyControlAction =
  | "head_up"
  | "head_center"
  | "head_down"
  | "head_set"
  | "forward"
  | "backward"
  | "turn_left"
  | "turn_right"
  | "move"
  | "light_on"
  | "light_off"
  | "light_set"
  | "read_power"
  | "stop";

export interface BodyControlInput {
  action: BodyControlAction;
  durationMs?: number;
  headDegrees?: number;
  brightness?: number;
  speed?: number;
  turn?: number;
}

export interface BodyActionReceipt {
  action: BodyControlAction;
  status: "verified" | "sent" | "rejected" | "failed";
  simulation: boolean;
  isDocked: boolean;
  headDegrees: number;
  lightOn: boolean;
  lightBrightness: number;
  powerStatus: LooiPowerStatus | null;
  speed?: number;
  turn?: number;
  durationMs: number | null;
  stopCommandAt: string | null;
  recordedAt: string;
  reason?: string;
}

function clampSignedAxis(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(-127, Math.min(127, Math.round(value)));
}

function dominantPrimitive(speed: number, turn: number): BodyPrimitive {
  if (Math.abs(speed) >= Math.abs(turn)) {
    return speed >= 0 ? "forward" : "backward";
  }
  return turn >= 0 ? "turn_left" : "turn_right";
}

function normalizeBodyErrorMessage(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "@looi:body_connect_failed";
  if (trimmed.startsWith("@looi:") || trimmed.startsWith("body_")) return trimmed;
  if (trimmed.includes("FED8") || trimmed.includes("battery percent")) {
    return "@looi:body_power_invalid";
  }
  if (trimmed.includes("lease mutex held") || trimmed.includes("Lease mismatch")) {
    return "@looi:body_write_busy";
  }
  if (
    trimmed.includes("activation is not complete") ||
    trimmed.includes("expected a connected state")
  ) {
    return "@looi:body_not_connected";
  }
  if (trimmed === "蓝牙特征值写入失败") return "@looi:body_write_failed";
  if (trimmed === "蓝牙特征值读取失败") return "@looi:body_read_failed";
  if (trimmed === "无法启动蓝牙扫描，请检查蓝牙与权限") {
    return "@looi:body_scan_failed";
  }
  if (trimmed.startsWith("蓝牙扫描失败")) {
    return trimmed;
  }
  if (
    trimmed === "无法连接到指定 LOOI 底座" ||
    trimmed === "无法连接到 LOOI 底座" ||
    trimmed === "蓝牙服务发现失败"
  ) {
    return "@looi:body_connect_failed";
  }
  if (trimmed === "底座通知订阅失败") return "@looi:body_subscribe_timeout";
  return trimmed;
}

export interface NativeBlePort {
  permission(): string;
  requestPermission(): string;
  startScan(): void;
  stopScan(): void;
  scannedDevices(): Array<{ id: string; name: string; rssi: number }>;
  connect(deviceId: string): void;
  disconnect(): void;
  subscribe(characteristic: string): void;
  write(characteristic: string, hexPayload: string, withResponse: boolean): void;
  read(characteristic: string): void;
  drainEvents(): Array<{ kind: string; characteristic: string; payload: string }>;
  status(): {
    state: string;
    permission: string;
    deviceId: string;
    deviceName: string;
    error: string;
  };
}

/**
 * Adapts the pollable Rust `LooiBle` native bridge to `@super-looi/looi-driver`'s `NativeBleAdapter`.
 */
export class NshNativeBleAdapter implements NativeBleAdapter {
  private readonly disconnectListeners = new Set<() => void>();
  private readonly notificationListeners = new Map<CharacteristicKey, Set<(hex: string) => void>>();
  private readonly lastNotification = new Map<CharacteristicKey, string>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private connectedFlag = false;
  private scanGeneration = 0;
  private activeScanGeneration: number | null = null;
  private connectionGeneration = 0;
  private pendingWrite: {
    characteristic: CharacteristicKey;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private pendingSubscription: {
    characteristic: CharacteristicKey;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private pendingRead: {
    characteristic: CharacteristicKey;
    resolve: (hex: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(private readonly port: NativeBlePort) {}

  public isConnected(): boolean {
    this.pumpEvents();
    return this.connectedFlag && this.port.status().state === "connected";
  }

  private async ensurePermission(
    isCancelled?: () => boolean,
    timeoutMs = 15_000,
  ): Promise<boolean> {
    let permission = this.port.permission();
    if (permission !== "granted") {
      permission = this.port.requestPermission();
      const deadline = Date.now() + Math.max(200, timeoutMs);
      while (permission === "undetermined") {
        if (isCancelled?.()) return false;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error("body_ble_permission_timeout");
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
        if (isCancelled?.()) return false;
        permission = this.port.permission();
      }
      if (permission !== "granted") {
        throw new Error(permission === "denied" ? "body_ble_permission_denied" : "body_ble_unavailable");
      }
    }
    return !isCancelled?.();
  }

  public async scanCandidates(
    _serviceUuid: string,
    timeoutMs = 8000,
    concurrentConnection = false,
    onProgress?: (candidates: LooiDeviceCandidate[]) => void,
  ): Promise<LooiDeviceCandidate[]> {
    const generation = ++this.scanGeneration;
    const ready = await this.ensurePermission(() => generation !== this.scanGeneration);
    if (!ready || generation !== this.scanGeneration) return [];
    this.port.startScan();
    this.activeScanGeneration = generation;
    let lastReportKey = "";
    const mapDevices = (): LooiDeviceCandidate[] =>
      this.port.scannedDevices().map((d) => ({
        id: d.id,
        name: d.name || "LOOI 桌面底座",
        rssi: typeof d.rssi === "number" ? d.rssi : null,
      }));
    try {
      const deadline = Date.now() + Math.max(100, timeoutMs);
      while (Date.now() < deadline && generation === this.scanGeneration) {
        const nativeStatus = this.port.status();
        if (!concurrentConnection && nativeStatus.state === "error") {
          throw new Error(normalizeBodyErrorMessage(nativeStatus.error || "@looi:body_scan_failed"));
        }
        if (onProgress) {
          const current = mapDevices();
          const key = current.map((d) => `${d.id}:${d.rssi ?? ""}`).join("|");
          if (key !== lastReportKey) {
            lastReportKey = key;
            onProgress(current);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now())));
      }
      if (generation !== this.scanGeneration) return [];
      const nativeStatus = this.port.status();
      if (!concurrentConnection && nativeStatus.state === "error") {
        throw new Error(normalizeBodyErrorMessage(nativeStatus.error || "@looi:body_scan_failed"));
      }
      return mapDevices();
    } finally {
      if (this.activeScanGeneration === generation) {
        this.activeScanGeneration = null;
        this.port.stopScan();
      }
    }
  }

  public cancelScan(): void {
    ++this.scanGeneration;
    if (this.activeScanGeneration !== null) {
      this.activeScanGeneration = null;
      this.port.stopScan();
    }
  }

  /**
   * Silently scans up to `timeoutMs` for a specific paired `deviceId` without triggering OS permission dialogs,
   * stopping immediately as soon as the peripheral is seen.
   */
  public async waitForDevice(
    deviceId: string,
    timeoutMs = 2200,
  ): Promise<LooiDeviceCandidate | null> {
    const wanted = deviceId.trim().toLowerCase();
    if (!wanted || this.port.permission() !== "granted") {
      return null;
    }
    const generation = ++this.scanGeneration;
    try {
      this.port.startScan();
    } catch {
      return null;
    }
    this.activeScanGeneration = generation;
    try {
      const deadline = Date.now() + Math.max(80, timeoutMs);
      while (generation === this.scanGeneration) {
        const hit = this.port
          .scannedDevices()
          .find((item) => item.id.trim().toLowerCase() === wanted);
        if (hit) {
          return {
            id: hit.id,
            name: hit.name || "LOOI 桌面底座",
            rssi: typeof hit.rssi === "number" ? hit.rssi : null,
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
      }
      return null;
    } finally {
      if (this.activeScanGeneration === generation) {
        this.activeScanGeneration = null;
        this.port.stopScan();
      }
    }
  }

  public async scanAndConnect(serviceUuid: string, target?: LooiConnectTarget): Promise<void> {
    const generation = ++this.connectionGeneration;
    if (target?.silent) {
      if (this.port.permission() !== "granted") {
        throw new Error("body_ble_permission_denied");
      }
    } else {
      const ready = await this.ensurePermission(() => generation !== this.connectionGeneration);
      if (!ready) throw new Error("BLE connection cancelled");
    }
    if (generation !== this.connectionGeneration) throw new Error("BLE connection cancelled");
    let deviceId = target?.deviceId?.trim() ?? "";
    if (!deviceId) {
      if (target?.silent) {
        throw new Error("@looi:body_no_dock_found");
      }
      const found = await this.scanCandidates(serviceUuid, 8000);
      found.sort((a, b) => (b.rssi ?? -100) - (a.rssi ?? -100));
      deviceId = found[0]?.id ?? "";
    }
    if (!deviceId) {
      throw new Error("@looi:body_no_dock_found");
    }

    if (generation !== this.connectionGeneration) throw new Error("BLE connection cancelled");
    this.port.connect(deviceId);
    this.startPolling();

    const connectTimeoutMs = Math.max(150, target?.timeoutMs ?? (target?.silent ? 4500 : 12000));
    const deadline = Date.now() + connectTimeoutMs;
    while (Date.now() < deadline) {
      if (generation !== this.connectionGeneration) throw new Error("BLE connection cancelled");
      this.pumpEvents();
      const st = this.port.status();
      if (this.connectedFlag || st.state === "connected") {
        this.connectedFlag = true;
        return;
      }
      if (st.state === "error" || (st.state === "disconnected" && st.error)) {
        this.stopPolling();
        throw new Error(normalizeBodyErrorMessage(st.error || "@looi:body_connect_failed"));
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    this.port.disconnect();
    this.stopPolling();
    throw new Error("@looi:body_connect_timeout");
  }

  public async disconnect(): Promise<void> {
    ++this.connectionGeneration;
    this.finishPendingWrite(new Error("BLE transport disconnected"));
    this.finishPendingRead(new Error("BLE transport disconnected"));
    this.finishPendingSubscription(new Error("BLE transport disconnected"));
    this.connectedFlag = false;
    this.lastNotification.clear();
    this.stopPolling();
    this.port.disconnect();
    this.port.drainEvents();
  }

  public async writeCharacteristicWithResponse(
    charKey: CharacteristicKey,
    hexPayload: string,
  ): Promise<void> {
    this.pumpEvents();
    if (this.pendingWrite) throw new Error("@looi:body_write_busy");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finishPendingWrite(new Error("@looi:body_write_timeout"));
      }, 3000);
      this.pendingWrite = { characteristic: charKey, resolve, reject, timer };
      try {
        this.port.write(charKey, hexPayload, true);
        this.pumpEvents();
      } catch (error) {
        this.finishPendingWrite(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  public async writeCharacteristicWithoutResponse(
    charKey: CharacteristicKey,
    hexPayload: string,
  ): Promise<void> {
    this.port.write(charKey, hexPayload, false);
    this.pumpEvents();
  }

  public async readCharacteristic(charKey: CharacteristicKey): Promise<string> {
    this.pumpEvents();
    if (this.pendingRead) throw new Error("@looi:body_read_busy");
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => this.finishPendingRead(new Error("@looi:body_read_timeout")), 3000);
      this.pendingRead = { characteristic: charKey, resolve, reject, timer };
      try {
        this.port.read(charKey);
        this.pumpEvents();
      } catch (error) {
        this.finishPendingRead(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  public async monitorCharacteristic(
    charKey: CharacteristicKey,
    onData: (hexPayload: string) => void,
  ): Promise<() => void> {
    if (this.pendingSubscription) throw new Error("@looi:body_subscribe_busy");
    let set = this.notificationListeners.get(charKey);
    if (!set) {
      set = new Set();
      this.notificationListeners.set(charKey, set);
    }
    set.add(onData);
    try {
      const cached = this.lastNotification.get(charKey);
      if (cached !== undefined) onData(cached);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.finishPendingSubscription(new Error("@looi:body_subscribe_timeout"));
        }, 3000);
        this.pendingSubscription = { characteristic: charKey, resolve, reject, timer };
        try {
          this.port.subscribe(charKey);
          this.pumpEvents();
        } catch (error) {
          this.finishPendingSubscription(error instanceof Error ? error : new Error(String(error)));
        }
      });
      this.startPolling();
    } catch (error) {
      set.delete(onData);
      throw error;
    }
    return () => {
      set?.delete(onData);
    };
  }

  public onDisconnected(callback: () => void): () => void {
    this.disconnectListeners.add(callback);
    return () => {
      this.disconnectListeners.delete(callback);
    };
  }

  public dispose(): void {
    this.finishPendingWrite(new Error("BLE transport disposed"));
    this.finishPendingRead(new Error("BLE transport disposed"));
    this.finishPendingSubscription(new Error("BLE transport disposed"));
    this.stopPolling();
    this.lastNotification.clear();
    this.notificationListeners.clear();
    this.disconnectListeners.clear();
  }

  public pumpEvents(): void {
    const events = this.port.drainEvents();
    for (const ev of events) {
      if (ev.kind === "connected") {
        this.connectedFlag = true;
      } else if (ev.kind === "disconnected") {
        this.finishPendingWrite(new Error(ev.payload || "BLE transport disconnected"));
        this.finishPendingRead(new Error(ev.payload || "BLE transport disconnected"));
        this.finishPendingSubscription(new Error(ev.payload || "BLE transport disconnected"));
        const wasConnected = this.connectedFlag;
        this.connectedFlag = false;
        this.lastNotification.clear();
        this.stopPolling();
        if (wasConnected) {
          for (const listener of this.disconnectListeners) {
            listener();
          }
        }
      } else if (ev.kind === "notification") {
        const key = ev.characteristic as CharacteristicKey;
        this.lastNotification.set(key, ev.payload);
        const listeners = this.notificationListeners.get(key);
        if (listeners) {
          for (const cb of listeners) {
            cb(ev.payload);
          }
        }
      } else if (ev.kind === "write_ack" && ev.characteristic === this.pendingWrite?.characteristic) {
        this.finishPendingWrite();
      } else if (ev.kind === "read_result" && ev.characteristic === this.pendingRead?.characteristic) {
        this.finishPendingRead(undefined, ev.payload);
      } else if (ev.kind === "notify_ack" && ev.characteristic === this.pendingSubscription?.characteristic) {
        this.finishPendingSubscription();
      } else if (ev.kind === "error") {
        const error = new Error(ev.payload || "BLE operation failed");
        this.finishPendingWrite(error);
        this.finishPendingRead(error);
        this.finishPendingSubscription(error);
      }
    }
  }

  private finishPendingWrite(error?: Error): void {
    const pending = this.pendingWrite;
    if (!pending) return;
    this.pendingWrite = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve();
  }

  private finishPendingRead(error?: Error, hex = ""): void {
    const pending = this.pendingRead;
    if (!pending) return;
    this.pendingRead = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(hex);
  }

  private finishPendingSubscription(error?: Error): void {
    const pending = this.pendingSubscription;
    if (!pending) return;
    this.pendingSubscription = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve();
  }

  private startPolling(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = setInterval(() => {
      this.pumpEvents();
    }, 30);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}

const DEFAULT_SIM_CANDIDATES: LooiDeviceCandidate[] = [
  { id: "sim-looi-dock-01", name: "LOOI 桌面底座", rssi: -42 },
  { id: "sim-looi-bedroom-02", name: "卧室的 LOOI", rssi: -65 },
];

export interface BodyRuntimeOptions {
  vault: Vault;
  nativePort?: NativeBlePort | null;
  assertUiAction?: (action?: UserActionRef) => void;
  reconnectBackoffMs?: readonly number[];
  silentConnectTimeoutMs?: number;
  silentScanWindowMs?: number;
  dockGreetingLeadMs?: number;
  dockGreetingSettleMs?: number;
  x5WebSocketFactory?: X5WebSocketFactory;
  discoverX5Robots?: (port: number, hintHost: string, timeoutMs: number) => Promise<string>;
}

const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [1200, 2500, 4500];
const DOCK_GREETING_PERK_DEGREES = 67;
const DOCK_GREETING_REST_DEGREES = 55;
const TOOL_HEAD_STEP_DEGREES = 5;

function parseX5WsDeviceId(raw: string): { host: string; port: number } | null {
  const m = /^x5-ws:\/\/([^:/\s]+)(?::(\d+))?$/i.exec(raw.trim());
  if (!m || !m[1]) return null;
  const port = m[2] ? Number.parseInt(m[2], 10) : X5_DEFAULT_PORT;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: m[1].trim(), port };
}

export class BodyRuntime {
  private config: BodyConfiguration = {
    mode: "x5_ws",
    savedDeviceId: "",
    savedDeviceName: "PetRobot X5",
    autoConnect: true,
    x5Host: X5_DEFAULT_HOST,
    x5Port: X5_DEFAULT_PORT,
    x5Token: "",
    x5ClientId: X5_DEFAULT_CLIENT_ID,
  };
  private nativePort: NativeBlePort | null = null;
  private nativeAdapter: NshNativeBleAdapter | null = null;
  private bleTransport: CrossPlatformBleTransport | null = null;
  private simTransport: SimulatedBleTransport | null = null;
  private x5Transport: X5WsTransport | null = null;
  private x5Capabilities: Record<string, unknown> | null = null;
  private x5LeaseConflict: BodyX5LeaseConflict | null = null;
  private x5WsPath = "/ws/ebc/v1";
  private readonly discoveredX5 = new Map<string, X5DiscoveredRobot>();
  private readonly x5WebSocketFactory?: X5WebSocketFactory;
  private readonly discoverX5Robots?: (
    port: number,
    hintHost: string,
    timeoutMs: number,
  ) => Promise<string>;
  private supervisor: BodySupervisor;
  private candidates: LooiDeviceCandidate[] = [];
  private scanning = false;
  private scanCompleted = false;
  private connecting = false;
  private silentConnecting = false;
  private foregroundActive = true;
  private manualDisconnectHold = false;
  private closed = false;
  private autoReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private autoReconnectAttempt = 0;
  private activeSilentConnect: Promise<void> | null = null;
  private greetedInCurrentDockSession = false;
  private headCommandEpoch = 0;
  private voiceHeadCommandEpoch?: number;
  private dockGreetingTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnectBackoffMs: readonly number[];
  private readonly silentConnectTimeoutMs: number;
  private readonly silentScanWindowMs: number;
  private readonly dockGreetingLeadMs: number;
  private readonly dockGreetingSettleMs: number;
  private scanRequest = 0;
  private activeScan: Promise<BodyStatusSnapshot> | null = null;
  private connectionRequest = 0;
  private activeConnect: Promise<void> | null = null;
  private activeDisconnect: Promise<void> | null = null;
  private connectedDeviceId: string | null = null;
  private connectedDeviceName = "LOOI 桌面底座";
  private lastError: string | null = null;
  private heldDrive: BodyActionLease | null = null;
  private heldDriveRenewTimer: ReturnType<typeof setInterval> | null = null;
  private driveGeneration = 0;
  private desiredMotion: BodyMotionVector = { speed: 0, turn: 0 };
  private activeMotion: BodyMotionVector = { speed: 0, turn: 0 };
  private pendingDriveWrite = false;
  private driveFlushPromise: Promise<void> | null = null;
  private activeStop: Promise<void> | null = null;
  private inFlightPowerRead: Promise<LooiPowerStatus> | null = null;
  private readonly selfEventListeners = new Set<(window: SelfEventWindow) => void>();
  private readonly statusListeners = new Set<(status: BodyStatusSnapshot) => void>();
  private readonly sensorPacketListeners = new Set<(packet: BodySensorPacket) => void>();
  private readonly sensorPackets: BodySensorPacket[] = [];
  private latestCliff: BodyCliffState | null = null;
  private activePluginServo: ActivePluginServoState | null = null;
  private nextServoId = 1;
  private servoClaimEpoch = 0;

  constructor(options: BodyRuntimeOptions) {
    this.vault = options.vault;
    this.assertUiAction = options.assertUiAction;
    this.reconnectBackoffMs =
      options.reconnectBackoffMs && options.reconnectBackoffMs.length > 0
        ? options.reconnectBackoffMs
        : DEFAULT_RECONNECT_BACKOFF_MS;
    this.silentConnectTimeoutMs = options.silentConnectTimeoutMs ?? 4500;
    this.silentScanWindowMs = options.silentScanWindowMs ?? 2200;
    this.dockGreetingLeadMs = options.dockGreetingLeadMs ?? 40;
    this.dockGreetingSettleMs = options.dockGreetingSettleMs ?? 240;
    this.x5WebSocketFactory = options.x5WebSocketFactory;
    this.discoverX5Robots = options.discoverX5Robots;
    this.loadVault();
    if (options.nativePort) {
      this.nativePort = options.nativePort;
    }
    this.supervisor = this.buildSupervisorForMode(this.config.mode);
    if (this.config.mode === "simulation") {
      this.candidates = [...DEFAULT_SIM_CANDIDATES];
      void this.connect({
        deviceId: this.config.savedDeviceId || DEFAULT_SIM_CANDIDATES[0].id,
        deviceName: this.config.savedDeviceName || DEFAULT_SIM_CANDIDATES[0].name,
      }).then(() => {
        this.setSimulatedDock(true);
      });
    } else if (this.config.mode === "x5_ws") {
      const host = (this.config.x5Host ?? X5_DEFAULT_HOST).trim() || X5_DEFAULT_HOST;
      const port = this.resolveX5Port();
      this.candidates = [
        {
          id: `x5-ws://${host}:${port}`,
          name: `PetRobot X5 (${host})`,
          rssi: 0,
        },
      ];
      this.scanCompleted = true;
      if (this.config.autoConnect && this.config.savedDeviceId) {
        void this.connect({
          deviceId: this.candidates[0]!.id,
          deviceName: this.candidates[0]!.name,
        }).catch(() => {});
      }
    } else if (this.config.mode === "real_ble" && this.nativePort) {
      this.scheduleAutoReconnect(true);
    }
  }

  private readonly vault: Vault;
  private readonly assertUiAction?: (action?: UserActionRef) => void;

  private loadVault(): void {
    try {
      const raw = this.vault.get("body");
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (
        parsed?.mode === "disabled" ||
        parsed?.mode === "real_ble" ||
        parsed?.mode === "simulation" ||
        parsed?.mode === "x5_ws"
      ) {
        this.config.mode = parsed.mode;
      }
      if (typeof parsed?.savedDeviceId === "string") {
        this.config.savedDeviceId = parsed.savedDeviceId.trim();
      }
      if (typeof parsed?.savedDeviceName === "string" && parsed.savedDeviceName.trim()) {
        this.config.savedDeviceName = parsed.savedDeviceName.trim();
        this.connectedDeviceName = this.config.savedDeviceName;
      }
      if (typeof parsed?.autoConnect === "boolean") {
        this.config.autoConnect = parsed.autoConnect;
      }
      if (typeof parsed?.x5Host === "string" && parsed.x5Host.trim()) {
        this.config.x5Host = parsed.x5Host.trim();
      }
      if (
        typeof parsed?.x5Port === "number" &&
        Number.isInteger(parsed.x5Port) &&
        parsed.x5Port > 0 &&
        parsed.x5Port <= 65535
      ) {
        this.config.x5Port = parsed.x5Port;
      }
      if (typeof parsed?.x5Token === "string") {
        this.config.x5Token = parsed.x5Token.trim();
      }
      if (typeof parsed?.x5ClientId === "string" && parsed.x5ClientId.trim()) {
        this.config.x5ClientId = normalizeX5ClientId(parsed.x5ClientId);
      }
    } catch {
      // Ignore malformed stored body configuration.
    }
  }

  private saveVault(): void {
    try {
      this.vault.set("body", JSON.stringify(this.config));
    } catch {
      // Ignore vault persistence error when running in restricted environments.
    }
  }

  private stopHeldDriveRenewTimer(): void {
    if (this.heldDriveRenewTimer !== null) {
      clearInterval(this.heldDriveRenewTimer);
      this.heldDriveRenewTimer = null;
    }
  }

  private clearHeldDriveState(): void {
    this.stopHeldDriveRenewTimer();
    this.heldDrive = null;
    this.pendingDriveWrite = false;
    this.desiredMotion = { speed: 0, turn: 0 };
    this.activeMotion = { speed: 0, turn: 0 };
  }

  private ensureHeldDriveRenewTimer(generation: number): void {
    if (this.heldDriveRenewTimer !== null) return;
    const timer = setInterval(() => {
      if (generation !== this.driveGeneration || !this.heldDrive) {
        this.stopHeldDriveRenewTimer();
        return;
      }
      try {
        this.supervisor.renewLease(this.heldDrive, 1500);
      } catch {
        this.clearHeldDriveState();
      }
    }, 450);
    (timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
    this.heldDriveRenewTimer = timer;
  }

  private clearAutoReconnectTimer(): void {
    if (this.autoReconnectTimer !== null) {
      clearTimeout(this.autoReconnectTimer);
      this.autoReconnectTimer = null;
    }
  }

  private cancelDockGreeting(): number {
    ++this.headCommandEpoch;
    if (this.dockGreetingTimer !== null) {
      clearTimeout(this.dockGreetingTimer);
      this.dockGreetingTimer = null;
    }
    return this.headCommandEpoch;
  }

  private maybeTriggerDockGreeting(): void {
    if (
      this.greetedInCurrentDockSession ||
      this.closed ||
      !this.foregroundActive ||
      this.config.mode === "disabled" ||
      !this.hardwareCapabilities().headPitch
    ) {
      return;
    }
    const snap = this.supervisor.getSnapshot();
    if (
      !snap.isDocked ||
      snap.state !== "ready" ||
      snap.activeLease !== null
    ) {
      return;
    }
    this.greetedInCurrentDockSession = true;
    this.cancelDockGreeting();
    const epoch = this.headCommandEpoch;
    const leadTimer = setTimeout(() => {
      if (this.dockGreetingTimer === leadTimer) {
        this.dockGreetingTimer = null;
      }
      if (
        epoch !== this.headCommandEpoch ||
        this.closed ||
        !this.foregroundActive
      ) {
        return;
      }
      const current = this.supervisor.getSnapshot();
      if (
        !current.isDocked ||
        current.state === "disconnected" ||
        current.state === "fault" ||
        current.activeLease !== null
      ) {
        return;
      }
      void this.supervisor
        .setHeadDegrees(DOCK_GREETING_PERK_DEGREES)
        .then(() => {
          if (
            epoch !== this.headCommandEpoch ||
            this.closed ||
            !this.foregroundActive
          ) {
            return;
          }
          const settleTimer = setTimeout(() => {
            if (this.dockGreetingTimer === settleTimer) {
              this.dockGreetingTimer = null;
            }
            if (
              epoch !== this.headCommandEpoch ||
              this.closed ||
              !this.foregroundActive
            ) {
              return;
            }
            const afterSnap = this.supervisor.getSnapshot();
            if (
              !afterSnap.isDocked ||
              afterSnap.state === "disconnected" ||
              afterSnap.state === "fault" ||
              afterSnap.activeLease !== null
            ) {
              return;
            }
            void this.supervisor
              .setHeadDegrees(DOCK_GREETING_REST_DEGREES)
              .catch(() => {});
          }, this.dockGreetingSettleMs);
          (settleTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
          this.dockGreetingTimer = settleTimer;
        })
        .catch(() => {});
    }, this.dockGreetingLeadMs);
    (leadTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    this.dockGreetingTimer = leadTimer;
  }

  private canRunAutoWatch(ignoreSilentFlag = false): boolean {
    if (
      this.closed ||
      !this.foregroundActive ||
      !this.config.autoConnect ||
      !this.config.savedDeviceId ||
      this.manualDisconnectHold
    ) {
      return false;
    }
    if (this.config.mode === "real_ble") {
      if (!this.nativePort || !this.nativeAdapter) {
        return false;
      }
      if (this.nativePort.permission() !== "granted") {
        return false;
      }
    } else if (this.config.mode !== "x5_ws") {
      return false;
    }
    const snap = this.supervisor.getSnapshot();
    const isConnected = snap.state !== "disconnected" && snap.state !== "fault";
    if (isConnected || this.connecting || this.scanning) {
      return false;
    }
    return ignoreSilentFlag || !this.silentConnecting;
  }

  private scheduleAutoReconnect(immediate = false): void {
    this.clearAutoReconnectTimer();
    if (!this.canRunAutoWatch()) {
      return;
    }
    const backoffIdx = Math.min(
      this.autoReconnectAttempt,
      this.reconnectBackoffMs.length - 1,
    );
    const delayMs = immediate ? 0 : this.reconnectBackoffMs[backoffIdx]!;
    const timer = setTimeout(() => {
      if (this.autoReconnectTimer === timer) {
        this.autoReconnectTimer = null;
      }
      void this.runSilentReconnect();
    }, delayMs);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    this.autoReconnectTimer = timer;
  }

  private async runSilentReconnect(): Promise<void> {
    if (!this.canRunAutoWatch()) return;
    const savedId = this.config.savedDeviceId;
    const savedName = this.config.savedDeviceName || "LOOI 桌面底座";
    const attempt = this.autoReconnectAttempt++;
    const request = ++this.connectionRequest;
    const pendingDisconnect = this.activeDisconnect;
    this.silentConnecting = true;
    const task = (async () => {
      try {
        await pendingDisconnect;
        if (request !== this.connectionRequest || !this.canRunAutoWatch(true)) {
          return;
        }
        let resolvedName = savedName;
        if (this.config.mode === "real_ble" && attempt % 2 === 1 && this.nativeAdapter) {
          const found = await this.nativeAdapter.waitForDevice(
            savedId,
            this.silentScanWindowMs,
          );
          if (request !== this.connectionRequest || !this.canRunAutoWatch(true)) {
            return;
          }
          if (!found) {
            return;
          }
          resolvedName = found.name || savedName;
        }
        await this.supervisor.connect(new Date(), 0, {
          deviceId: savedId,
          deviceName: resolvedName,
          timeoutMs: this.silentConnectTimeoutMs,
          silent: true,
        });
        if (request !== this.connectionRequest) return;
        const nativeStatus = this.config.mode === "real_ble" ? this.nativePort?.status() : null;
        this.connectedDeviceId = nativeStatus?.deviceId || savedId;
        this.connectedDeviceName =
          nativeStatus?.deviceName ||
          (this.config.mode === "x5_ws" ? this.connectedDeviceName || resolvedName : resolvedName);
        this.config.savedDeviceId = this.connectedDeviceId;
        this.config.savedDeviceName = this.connectedDeviceName;
        this.saveVault();
        this.autoReconnectAttempt = 0;
        this.lastError = null;
        this.x5LeaseConflict = null;
        this.notifyStatusListeners();
        void this.readPowerStatus().catch(() => {});
      } catch {
        // Silent background watch intentionally suppresses transient errors/timeouts,
        // while releasing any half-open GATT session that faulted mid-handshake.
        if (
          request === this.connectionRequest &&
          this.supervisor.getState() !== "disconnected"
        ) {
          await this.supervisor.disconnect().catch(() => {});
        }
      } finally {
        if (request === this.connectionRequest) {
          this.silentConnecting = false;
        }
      }
    })();
    this.activeSilentConnect = task;
    await task;
    if (this.activeSilentConnect === task) {
      this.activeSilentConnect = null;
    }
    if (request === this.connectionRequest && !this.status().connected) {
      this.scheduleAutoReconnect(false);
    }
  }

  private async abortSilentReconnect(): Promise<void> {
    this.clearAutoReconnectTimer();
    if (!this.silentConnecting) return;
    ++this.connectionRequest;
    this.silentConnecting = false;
    const previousSilent = this.activeSilentConnect;
    const pendingDisconnect = this.activeDisconnect;
    this.nativeAdapter?.cancelScan();
    const task = (async () => {
      await pendingDisconnect;
      await this.supervisor.disconnect().catch(() => {});
      await previousSilent?.catch(() => {});
    })();
    this.activeDisconnect = task;
    await task;
    if (this.activeDisconnect === task) {
      this.activeDisconnect = null;
    }
  }

  public setForegroundActive(active: boolean): BodyStatusSnapshot {
    const next = Boolean(active);
    if (this.foregroundActive === next) {
      return this.status();
    }
    this.foregroundActive = next;
    if (!next) {
      this.cancelDockGreeting();
      void this.abortSilentReconnect();
    } else {
      this.autoReconnectAttempt = 0;
      this.scheduleAutoReconnect(true);
    }
    return this.status();
  }

  private buildSupervisorForMode(mode: BodyConnectionMode): BodySupervisor {
    this.clearHeldDriveState();
    this.cancelDockGreeting();
    this.greetedInCurrentDockSession = false;
    this.inFlightPowerRead = null;
    this.bleTransport?.dispose();
    this.bleTransport = null;
    this.nativeAdapter?.dispose();
    this.nativeAdapter = null;
    this.simTransport = null;
    if (this.x5Transport) {
      void this.x5Transport.disconnect().catch(() => {});
      this.x5Transport = null;
    }

    const events = {
      onStateChange: (state: BodySupervisorState) => {
        if (state === "disconnected" || state === "fault") {
          void this.preemptActiveServo("undocked", false);
          this.clearHeldDriveState();
          this.cancelDockGreeting();
          this.greetedInCurrentDockSession = false;
          if (!this.connecting && !this.silentConnecting && state === "disconnected") {
            this.connectedDeviceId = null;
            this.scheduleAutoReconnect(false);
          }
        } else if (state === "ready") {
          this.lastError = null;
          this.maybeTriggerDockGreeting();
        }
        this.notifyStatusListeners();
      },
      onDockChange: (docked: boolean) => {
        if (docked) {
          this.maybeTriggerDockGreeting();
        } else {
          void this.preemptActiveServo("undocked", false);
          this.cancelDockGreeting();
          this.greetedInCurrentDockSession = false;
        }
        this.notifyStatusListeners();
      },
      onStop: (req: BodyStopRequest) => {
        if (req.reason === "user_stop" || req.reason === "lease_expired") {
          if (this.heldDrive !== null && this.heldDrive.lease_epoch <= req.revoke_through_lease_epoch) {
            this.clearHeldDriveState();
          }
          if (
            req.reason === "lease_expired" &&
            this.activePluginServo?.motorLease &&
            this.activePluginServo.motorLease.lease_epoch <= req.revoke_through_lease_epoch
          ) {
            if (this.activePluginServo.renewTimer !== null) {
              clearInterval(this.activePluginServo.renewTimer);
              this.activePluginServo.renewTimer = null;
            }
            this.activePluginServo.motorLease = null;
            this.activePluginServo.motion = { speed: 0, turn: 0 };
          }
          this.notifyStatusListeners();
          return;
        }
        if (req.reason === "undocked" || req.reason === "fault") {
          void this.preemptActiveServo("undocked", false);
        }
        ++this.driveGeneration;
        this.driveFlushPromise = null;
        this.clearHeldDriveState();
        this.notifyStatusListeners();
      },
      onRawNotification: (characteristicUuid: string, hex: string, receivedAtMs: number) => {
        this.handleRawBleNotification(characteristicUuid, hex, receivedAtMs);
      },
      onSelfEvent: (win: SelfEventWindow) => {
        for (const listener of this.selfEventListeners) listener(win);
      },
      onError: (err: Error) => {
        if (!this.silentConnecting) {
          this.lastError = normalizeBodyErrorMessage(err.message);
        }
      },
    };

    if (mode === "real_ble" && this.nativePort) {
      this.nativeAdapter = new NshNativeBleAdapter(this.nativePort);
      this.bleTransport = new CrossPlatformBleTransport(this.nativeAdapter);
      return new BodySupervisor(this.bleTransport, events);
    }

    if (mode === "x5_ws") {
      const host = (this.config.x5Host ?? X5_DEFAULT_HOST).trim() || X5_DEFAULT_HOST;
      const port = this.resolveX5Port();
      const clientId = this.resolveX5ClientId();
      this.x5Capabilities = null;
      this.x5LeaseConflict = null;
      const x5 = new X5WsTransport({
        host,
        port,
        wsPath: this.x5WsPath,
        apiToken: this.config.x5Token ?? "",
        clientId,
        webSocketFactory: this.x5WebSocketFactory,
        onCalibrationReady: (info) => {
          if (info.capabilities && typeof info.capabilities === "object") {
            this.x5Capabilities = info.capabilities;
            this.notifyStatusListeners();
          }
        },
        onProtocolAligned: (alignment) => {
          if (alignment.displayName) {
            this.connectedDeviceName = alignment.displayName;
            this.notifyStatusListeners();
          }
        },
        onLeaseChange: (lease: X5ControlLease | null) => {
          if (!lease || !lease.active || lease.holder_client_id === this.resolveX5ClientId()) {
            if (this.x5LeaseConflict !== null) {
              this.x5LeaseConflict = null;
              this.notifyStatusListeners();
            }
          }
        },
        onLeaseConflict: (info: X5LeaseConflictInfo) => {
          const holder =
            (info.holder_client_id || info.lease?.holder_client_id || "").trim() || "other-client";
          const rem =
            typeof info.lease?.remaining_sec === "number" && Number.isFinite(info.lease.remaining_sec)
              ? Math.max(0, info.lease.remaining_sec)
              : 0;
          this.x5LeaseConflict = {
            reasonCode: info.reason_code || "CONTROL_LEASE_HELD",
            holderClientId: holder,
            remainingSec: rem,
            atMs: Date.now(),
          };
          this.notifyStatusListeners();
        },
      });
      this.x5Transport = x5;
      return new BodySupervisor(x5, events);
    }

    const sim = new SimulatedBleTransport();
    sim.candidates = [...DEFAULT_SIM_CANDIDATES];
    sim.readValues.set("power", "6401");
    this.simTransport = sim;
    return new BodySupervisor(sim, events);
  }

  private resolveX5Port(): number {
    const raw = this.config.x5Port;
    return typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw <= 65535
      ? raw
      : X5_DEFAULT_PORT;
  }

  private resolveX5ClientId(): string {
    return normalizeX5ClientId(this.config.x5ClientId);
  }

  public isTransportCalibrated(): boolean {
    return this.supervisor.isTransportCalibrated();
  }

  private async scanX5Candidates(timeoutMs: number): Promise<LooiDeviceCandidate[]> {
    const port = this.resolveX5Port();
    const hintHost = (this.config.x5Host ?? X5_DEFAULT_HOST).trim() || X5_DEFAULT_HOST;
    if (!this.discoverX5Robots) {
      return this.x5Transport ? this.x5Transport.scanCandidates(timeoutMs) : [];
    }
    const safeTimeoutMs =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : 5000;
    const raw = await this.discoverX5Robots(
      port,
      hintHost,
      Math.max(2000, Math.min(7500, Math.round(safeTimeoutMs))),
    );
    const parsed = JSON.parse(raw) as {
      ok?: boolean;
      local_ip?: string;
      subnets?: string[];
      scanned?: number;
      robots?: X5DiscoveredRobot[];
    };
    const robots = Array.isArray(parsed?.robots) ? parsed.robots : [];
    this.discoveredX5.clear();
    const out: LooiDeviceCandidate[] = [];
    for (const robot of robots) {
      if (!robot || typeof robot.host !== "string" || !robot.host.trim()) continue;
      const rHost = robot.host.trim();
      const rPort =
        typeof robot.port === "number" && Number.isInteger(robot.port) && robot.port > 0
          ? robot.port
          : port;
      const id = `x5-ws://${rHost}:${rPort}`;
      this.discoveredX5.set(id, robot);
      const baseName = (robot.display_name || `PetRobot X5 (${rHost})`).trim();
      const modeTag =
        robot.active_mode && robot.active_mode !== "UNKNOWN" ? ` · ${robot.active_mode}` : "";
      const batTag =
        typeof robot.battery_pct === "number" && robot.battery_pct >= 0
          ? ` · ${robot.battery_pct}%`
          : "";
      const label = baseName.includes(rHost)
        ? `${baseName}${modeTag}${batTag}`
        : `${baseName} (${rHost})${modeTag}${batTag}`;
      const rtt = typeof robot.rtt_ms === "number" && Number.isFinite(robot.rtt_ms) ? robot.rtt_ms : 25;
      const rssi = rtt <= 20 ? -42 : rtt <= 60 ? -55 : rtt <= 150 ? -68 : -78;
      out.push({ id, name: label, rssi });
    }
    if (out.length === 0) {
      const subnets = Array.isArray(parsed?.subnets) ? parsed.subnets.filter(Boolean) : [];
      const scannedCount = typeof parsed?.scanned === "number" ? parsed.scanned : 0;
      if (subnets.length === 0) {
        const localIp = parsed?.local_ip || "unknown";
        this.lastError = `未检测到局域网 Wi-Fi（本机 ${localIp}），请确认手机与 X5 连接同一 Wi-Fi`;
      } else {
        this.lastError = `已扫描 ${subnets.join("、")}（${scannedCount} 个地址）未发现 X5，请确认 X5 已通电且手机允许本地网络权限`;
      }
    }
    return out;
  }

  private alignX5TargetBeforeConnect(
    host: string,
    port: number,
    meta?: X5DiscoveredRobot,
  ): string | null {
    let nextWsPath = "/ws/ebc/v1";
    if (meta) {
      const proto = String(meta.protocol ?? "ebc/1").trim().toLowerCase();
      const ver = Number(meta.protocol_version ?? 1);
      if (proto !== "ebc/1" || ver !== 1) {
        return `协议不兼容：车端为 ${proto || "unknown"} (v${ver})，App 仅支持 ebc/1 (v1)`;
      }
      if (meta.auth_required === true && !(this.config.x5Token ?? "").trim()) {
        return "该 X5 已启用访问令牌鉴权，请先在下方填写访问令牌后再连接";
      }
      if (typeof meta.ws_path === "string" && meta.ws_path.trim().startsWith("/")) {
        nextWsPath = meta.ws_path.trim();
      }
    }
    const needsRebuild =
      !this.x5Transport ||
      host !== ((this.config.x5Host ?? X5_DEFAULT_HOST).trim() || X5_DEFAULT_HOST) ||
      port !== this.resolveX5Port() ||
      nextWsPath !== this.x5WsPath;
    if (needsRebuild) {
      this.config.x5Host = host;
      this.config.x5Port = port;
      this.x5WsPath = nextWsPath;
      this.supervisor = this.buildSupervisorForMode("x5_ws");
    }
    return null;
  }

  public attachNativeBle(port: NativeBlePort | null): BodyStatusSnapshot {
    this.clearAutoReconnectTimer();
    this.nativePort = port;
    this.manualDisconnectHold = false;
    this.autoReconnectAttempt = 0;
    if (this.config.mode === "real_ble") {
      this.supervisor = this.buildSupervisorForMode("real_ble");
      if (port && this.config.autoConnect && this.config.savedDeviceId) {
        this.scheduleAutoReconnect(true);
      }
    }
    return this.status();
  }

  public onSelfEvent(listener: (window: SelfEventWindow) => void): () => void {
    this.selfEventListeners.add(listener);
    return () => {
      this.selfEventListeners.delete(listener);
    };
  }

  public latestCliffState(): BodyCliffState | null {
    return this.latestCliff ? { ...this.latestCliff } : null;
  }

  public recentSensorPackets(): readonly BodySensorPacket[] {
    return [...this.sensorPackets];
  }

  public subscribeSensorPackets(listener: (packet: BodySensorPacket) => void): () => void {
    this.sensorPacketListeners.add(listener);
    return () => {
      this.sensorPacketListeners.delete(listener);
    };
  }

  private handleRawBleNotification(
    characteristicUuid: string,
    hex: string,
    receivedAtMs: number,
  ): void {
    const cleanHex = hex.replace(/\s+/g, "").toLowerCase();
    const cliff = parseCliffPacket(cleanHex, receivedAtMs);
    let packet: BodySensorPacket;
    if (cliff) {
      this.latestCliff = cliff;
      packet = {
        kind: "cliff",
        characteristicUuid,
        rawHex: cleanHex,
        receivedAtMs,
        cliff,
      };
    } else if (cleanHex === "05" || cleanHex === "06") {
      packet = {
        kind: "dock",
        characteristicUuid,
        rawHex: cleanHex,
        receivedAtMs,
        docked: cleanHex === "05",
      };
    } else {
      packet = {
        kind: "raw",
        characteristicUuid,
        rawHex: cleanHex,
        receivedAtMs,
      };
    }
    this.sensorPackets.push(packet);
    if (this.sensorPackets.length > 32) {
      this.sensorPackets.shift();
    }
    for (const listener of this.sensorPacketListeners) {
      try {
        listener(packet);
      } catch {
        // Isolate subscriber exceptions from hardware notification processing.
      }
    }
  }

  public subscribeStatus(listener: (status: BodyStatusSnapshot) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public getX5Endpoint(): {
    readonly host: string;
    readonly port: number;
    readonly token?: string;
    readonly clientId: string;
    readonly mode: BodyConnectionMode;
    readonly connected: boolean;
  } | null {
    const rawHost = (this.config.x5Host ?? "").trim();
    const port = this.resolveX5Port();
    const isX5Mode = this.config.mode === "x5_ws";
    const connected = isX5Mode && this.status().connected;
    if (!isX5Mode && (!rawHost || rawHost === X5_DEFAULT_HOST)) {
      return null;
    }
    const host = rawHost || X5_DEFAULT_HOST;
    const token = (this.config.x5Token ?? "").trim();
    return {
      host,
      port,
      ...(token ? { token } : {}),
      clientId: this.resolveX5ClientId(),
      mode: this.config.mode,
      connected,
    };
  }

  public async discoverX5Endpoints(timeoutMs = 5000): Promise<
    readonly {
      readonly host: string;
      readonly port: number;
      readonly name: string;
      readonly robotId?: string;
      readonly activeMode?: string;
      readonly batteryPct?: number;
      readonly authRequired?: boolean;
    }[]
  > {
    const candidates = await this.scanX5Candidates(timeoutMs);
    const out: Array<{
      readonly host: string;
      readonly port: number;
      readonly name: string;
      readonly robotId?: string;
      readonly activeMode?: string;
      readonly batteryPct?: number;
      readonly authRequired?: boolean;
    }> = [];
    for (const candidate of candidates) {
      const meta = this.discoveredX5.get(candidate.id);
      const parsed = candidate.id.match(/^x5-ws:\/\/([^:/]+):(\d+)$/i);
      const host = meta?.host?.trim() || parsed?.[1] || "";
      const port =
        typeof meta?.port === "number" && Number.isInteger(meta.port) && meta.port > 0
          ? meta.port
          : parsed?.[2]
            ? Number.parseInt(parsed[2], 10)
            : this.resolveX5Port();
      if (!host) continue;
      out.push({
        host,
        port,
        name: (meta?.display_name || candidate.name || `DeepanoBot (${host})`).trim(),
        ...(meta?.robot_id ? { robotId: meta.robot_id } : {}),
        ...(meta?.active_mode ? { activeMode: meta.active_mode } : {}),
        ...(typeof meta?.battery_pct === "number" ? { batteryPct: meta.battery_pct } : {}),
        ...(typeof meta?.auth_required === "boolean" ? { authRequired: meta.auth_required } : {}),
      });
    }
    return out;
  }

  private notifyStatusListeners(): void {
    if (this.closed || this.statusListeners.size === 0) return;
    const snap = this.status();
    for (const listener of this.statusListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber exceptions so hardware state propagation never halts.
      }
    }
  }

  private async preemptActiveServo(
    reason: BodyServoPreemptReason,
    stopSupervisorLease: boolean,
    preserveClaimEpoch = false,
  ): Promise<void> {
    if (!preserveClaimEpoch) {
      ++this.servoClaimEpoch;
    }
    const current = this.activePluginServo;
    if (!current) return;
    this.activePluginServo = null;
    current.pendingMotion = null;
    current.driveGeneration += 1;
    if (current.renewTimer !== null) {
      clearInterval(current.renewTimer);
      current.renewTimer = null;
    }
    const heldMotorLease = current.motorLease;
    current.motorLease = null;
    current.motion = { speed: 0, turn: 0 };
    current.preemptedReason = reason;
    current.released = true;

    if (stopSupervisorLease && heldMotorLease) {
      const active = this.supervisor.getActiveLease();
      if (active && active.lease_id === heldMotorLease.lease_id) {
        await this.supervisor.stop("lease_expired").catch(() => {});
      }
    }

    const listeners = [...current.preemptListeners];
    current.preemptListeners.clear();
    for (const listener of listeners) {
      try {
        listener(reason);
      } catch {
        // Isolate plugin preemption callback errors.
      }
    }
    this.notifyStatusListeners();
  }

  public configuration(): BodyConfiguration {
    return { ...this.config };
  }

  public async requestX5Http<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; data: T | null }> {
    const host = (this.config.x5Host || X5_DEFAULT_HOST).trim() || X5_DEFAULT_HOST;
    const port = this.resolveX5Port();
    const token = (this.config.x5Token || "").trim();
    const url = `http://${host}:${port}${path.startsWith("/") ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Client-Id": this.resolveX5ClientId(),
      ...(token ? { "X-EBC-Token": token } : {}),
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
    };
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeoutMs = resolveX5HttpTimeoutMs(method, path);
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      if (typeof globalThis.fetch !== "function") {
        return { ok: false, status: 0, data: null };
      }
      const res = await globalThis.fetch(url, {
        method,
        headers,
        ...(controller ? { signal: controller.signal } : {}),
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      });
      if (res.status === 304) {
        await res.body?.cancel().catch(() => {});
        return { ok: true, status: 304, data: null };
      }
      const text = await res.text();
      let data: T | null = null;
      if (text.trim()) {
        try {
          data = JSON.parse(text) as T;
        } catch {
          data = null;
        }
      }
      return { ok: res.ok, status: res.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public hardwareCapabilities(): BodyHardwareCapabilities {
    const rawCaps =
      this.x5Capabilities ?? this.x5Transport?.getCalibrationInfo().capabilities ?? null;
    return resolveBodyHardwareCapabilities(this.config.mode, rawCaps);
  }

  public status(): BodyStatusSnapshot {
    this.nativeAdapter?.pumpEvents();
    const snap = this.supervisor.getSnapshot();
    const connected =
      this.config.mode !== "disabled" &&
      !this.connecting &&
      !this.silentConnecting &&
      snap.state !== "disconnected" &&
      snap.state !== "fault";
    const permission =
      this.config.mode === "simulation" || this.config.mode === "x5_ws"
        ? "granted"
        : ((this.nativePort?.permission() as BodyStatusSnapshot["permission"]) ?? "unavailable");

    return {
      mode: this.config.mode,
      simulation: this.config.mode === "simulation",
      permission,
      supervisorState: snap.state,
      connected,
      isDocked: connected && snap.isDocked,
      lightOn: connected && snap.lightOn,
      lightBrightness: connected ? snap.lightBrightness : 0,
      powerStatus: connected ? snap.powerStatus : null,
      powerReading: connected && this.inFlightPowerRead !== null,
      motion:
        connected && this.heldDrive
          ? { ...this.activeMotion }
          : connected && this.activePluginServo?.motorLease
            ? { ...this.activePluginServo.motion }
            : { speed: 0, turn: 0 },
      headPose: snap.headPose,
      headDegrees: snap.headDegrees,
      hardwareCapabilities: this.hardwareCapabilities(),
      deviceId: connected ? this.connectedDeviceId : (this.config.savedDeviceId || null),
      deviceName: this.connectedDeviceName || this.config.savedDeviceName || "LOOI 桌面底座",
      autoConnect: this.config.autoConnect,
      scanning: this.scanning,
      scanCompleted: this.scanCompleted,
      connecting: this.connecting,
      candidates: [...this.candidates],
      lastVerifiedAt: snap.lastVerifiedAt,
      error: this.scanning || this.connecting ? null : this.lastError,
      x5LeaseConflict: connected && this.config.mode === "x5_ws" ? this.x5LeaseConflict : null,
    };
  }

  public async configure(
    patch: Partial<BodyConfiguration>,
    action?: UserActionRef,
  ): Promise<BodyStatusSnapshot> {
    this.assertUiAction?.(action);
    const modeChanged = patch.mode !== undefined && patch.mode !== this.config.mode;
    let x5ConfigChanged = false;
    if (patch.x5Host !== undefined) {
      const nextHost = patch.x5Host.trim() || X5_DEFAULT_HOST;
      if (nextHost !== (this.config.x5Host ?? X5_DEFAULT_HOST)) {
        this.config.x5Host = nextHost;
        x5ConfigChanged = true;
      }
    }
    if (patch.x5Port !== undefined) {
      const nextPort =
        Number.isInteger(patch.x5Port) && patch.x5Port > 0 && patch.x5Port <= 65535
          ? patch.x5Port
          : X5_DEFAULT_PORT;
      if (nextPort !== this.resolveX5Port()) {
        this.config.x5Port = nextPort;
        x5ConfigChanged = true;
      }
    }
    if (patch.x5Token !== undefined) {
      const nextToken = patch.x5Token.trim();
      if (nextToken !== (this.config.x5Token ?? "")) {
        this.config.x5Token = nextToken;
        x5ConfigChanged = true;
      }
    }
    if (patch.x5ClientId !== undefined) {
      const nextClientId = normalizeX5ClientId(patch.x5ClientId);
      if (nextClientId !== this.resolveX5ClientId()) {
        this.config.x5ClientId = nextClientId;
        x5ConfigChanged = true;
      }
    }
    if (modeChanged || (this.config.mode === "x5_ws" && x5ConfigChanged)) {
      await this.disconnectInternal(false);
      if (modeChanged) {
        this.config.mode = patch.mode!;
      }
    }
    if (patch.savedDeviceId !== undefined) {
      this.config.savedDeviceId = patch.savedDeviceId.trim();
    }
    if (patch.savedDeviceName !== undefined && patch.savedDeviceName.trim()) {
      this.config.savedDeviceName = patch.savedDeviceName.trim();
      this.connectedDeviceName = this.config.savedDeviceName;
    }
    if (patch.autoConnect !== undefined) {
      this.config.autoConnect = Boolean(patch.autoConnect);
      if (this.config.autoConnect) {
        this.manualDisconnectHold = false;
        this.autoReconnectAttempt = 0;
      }
    }
    if (!this.config.autoConnect || !this.config.savedDeviceId) {
      await this.abortSilentReconnect();
    }
    this.saveVault();

    if (
      modeChanged ||
      (this.config.mode === "x5_ws" && x5ConfigChanged) ||
      (this.config.mode === "simulation" && !this.status().connected)
    ) {
      this.lastError = null;
      this.manualDisconnectHold = false;
      this.autoReconnectAttempt = 0;
      const x5Host = (this.config.x5Host ?? X5_DEFAULT_HOST).trim() || X5_DEFAULT_HOST;
      const x5Port = this.resolveX5Port();
      this.candidates =
        this.config.mode === "simulation"
          ? [...DEFAULT_SIM_CANDIDATES]
          : this.config.mode === "x5_ws"
            ? [{ id: `x5-ws://${x5Host}:${x5Port}`, name: `PetRobot X5 (${x5Host})`, rssi: 0 }]
            : [];
      this.scanCompleted =
        this.config.mode === "simulation" || this.config.mode === "x5_ws";
      this.supervisor = this.buildSupervisorForMode(this.config.mode);
      if (this.config.mode === "simulation") {
        await this.connect({
          deviceId: DEFAULT_SIM_CANDIDATES[0].id,
          deviceName: DEFAULT_SIM_CANDIDATES[0].name,
        });
        this.setSimulatedDock(true);
      } else if (this.config.mode === "x5_ws") {
        this.connectedDeviceName = `PetRobot X5 (${x5Host})`;
        if (modeChanged && this.discoverX5Robots) {
          void this.scan(5000);
        } else if (this.config.autoConnect && this.config.savedDeviceId) {
          this.scheduleAutoReconnect(true);
        }
      } else if (
        this.config.mode === "real_ble" &&
        this.config.autoConnect &&
        this.config.savedDeviceId &&
        this.nativePort
      ) {
        this.scheduleAutoReconnect(true);
      }
    } else if (
      this.config.autoConnect &&
      this.config.savedDeviceId &&
      (this.config.mode === "x5_ws" || (this.config.mode === "real_ble" && this.nativePort))
    ) {
      this.scheduleAutoReconnect(true);
    }
    return this.status();
  }

  public async scan(timeoutMs = 8000): Promise<BodyStatusSnapshot> {
    if (this.config.mode === "disabled") {
      return this.status();
    }
    if (this.scanning && this.activeScan) {
      return this.activeScan;
    }
    this.clearAutoReconnectTimer();
    if (this.silentConnecting) {
      await this.abortSilentReconnect();
    }
    const request = ++this.scanRequest;
    this.lastError = null;
    this.scanning = true;
    this.scanCompleted = false;
    this.notifyStatusListeners();
    const task = (async () => {
      try {
        if (this.config.mode === "simulation") {
          if (request === this.scanRequest) {
            this.candidates = [...DEFAULT_SIM_CANDIDATES];
            this.scanCompleted = true;
          }
        } else if (this.config.mode === "x5_ws" && this.x5Transport) {
          const candidates = await this.scanX5Candidates(timeoutMs);
          if (request === this.scanRequest) {
            this.candidates = candidates;
            this.scanCompleted = true;
          }
        } else if (!this.nativeAdapter) {
          if (request === this.scanRequest) this.lastError = "@looi:body_scan_unavailable";
        } else {
          const candidates = await this.nativeAdapter.scanCandidates(
            "",
            timeoutMs,
            this.connecting,
            (liveCandidates) => {
              if (request === this.scanRequest) {
                this.candidates = liveCandidates;
                this.notifyStatusListeners();
              }
            },
          );
          if (request === this.scanRequest) {
            this.candidates = candidates;
            this.scanCompleted = true;
          }
        }
      } catch (error) {
        if (request === this.scanRequest) {
          this.lastError = normalizeBodyErrorMessage(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (request === this.scanRequest) {
          this.scanning = false;
          this.scheduleAutoReconnect(false);
          this.notifyStatusListeners();
        }
      }
      return this.status();
    })();
    this.activeScan = task;
    try {
      return await task;
    } finally {
      if (this.activeScan === task) {
        this.activeScan = null;
      }
    }
  }

  public async connect(target?: {
    deviceId?: string;
    deviceName?: string;
  }): Promise<BodyStatusSnapshot> {
    if (this.config.mode === "disabled") {
      await this.configure({ mode: "real_ble" });
    }
    this.clearAutoReconnectTimer();
    this.manualDisconnectHold = false;
    this.lastError = null;
    const candidate =
      (target?.deviceId
        ? this.candidates.find((c) => c.id === target.deviceId)
        : undefined) ?? this.candidates[0];
    const x5Host = (this.config.x5Host ?? X5_DEFAULT_HOST).trim() || X5_DEFAULT_HOST;
    const x5Port = this.resolveX5Port();
    let activeX5Host = x5Host;
    let activeX5Port = x5Port;
    if (this.config.mode === "x5_ws" && target?.deviceId) {
      const parsedTarget = parseX5WsDeviceId(target.deviceId);
      if (parsedTarget) {
        activeX5Host = parsedTarget.host;
        activeX5Port = parsedTarget.port;
      }
    }
    const resolvedId =
      target?.deviceId?.trim() ||
      (this.config.mode === "x5_ws" ? `x5-ws://${activeX5Host}:${activeX5Port}` : "") ||
      this.config.savedDeviceId ||
      candidate?.id ||
      (this.config.mode === "simulation" ? DEFAULT_SIM_CANDIDATES[0].id : "");
    const discoveredMeta =
      this.config.mode === "x5_ws" ? this.discoveredX5.get(resolvedId) : undefined;
    const resolvedName =
      target?.deviceName?.trim() ||
      (discoveredMeta?.display_name ? discoveredMeta.display_name : "") ||
      (this.config.mode === "x5_ws" ? `PetRobot X5 (${activeX5Host})` : "") ||
      candidate?.name ||
      this.config.savedDeviceName ||
      "LOOI 桌面底座";

    const request = ++this.connectionRequest;
    const previous = this.activeConnect;
    const previousSilent = this.activeSilentConnect;
    const pendingDisconnect = this.activeDisconnect;
    this.silentConnecting = false;
    this.connecting = true;
    ++this.scanRequest;
    this.scanning = false;
    this.nativeAdapter?.cancelScan();
    this.notifyStatusListeners();
    const task = (async () => {
      try {
        await pendingDisconnect;
        if (previous || previousSilent) {
          await this.supervisor.disconnect();
          await previous;
          await previousSilent;
        }
        if (request !== this.connectionRequest) return;
        if (this.config.mode === "real_ble" && !this.nativeAdapter) {
          this.lastError = "@looi:body_ble_device_unavailable";
          return;
        }
        if (this.config.mode === "x5_ws") {
          const alignmentError = this.alignX5TargetBeforeConnect(
            activeX5Host,
            activeX5Port,
            discoveredMeta,
          );
          if (alignmentError) {
            this.lastError = alignmentError;
            return;
          }
        }
        const snap = this.supervisor.getSnapshot();
        if (snap.state !== "disconnected" && snap.state !== "fault") {
          await this.supervisor.disconnect();
        }
        if (request !== this.connectionRequest) return;
        await this.supervisor.connect(new Date(), 2, {
          deviceId: resolvedId || undefined,
          deviceName: resolvedName,
        });
        if (request !== this.connectionRequest) return;
        if (this.config.mode === "real_ble") {
          const nativeStatus = this.nativePort?.status();
          this.connectedDeviceId =
            nativeStatus?.deviceId || resolvedId || "looi-dock";
          this.connectedDeviceName =
            nativeStatus?.deviceName || resolvedName || "LOOI 桌面底座";
          this.config.savedDeviceId = this.connectedDeviceId;
          this.config.savedDeviceName = this.connectedDeviceName;
          this.saveVault();
          this.autoReconnectAttempt = 0;
        } else if (this.config.mode === "x5_ws") {
          this.lastError = null;
          const aligned = this.x5Transport?.getProtocolAlignment();
          this.connectedDeviceId = resolvedId || `x5-ws://${activeX5Host}:${activeX5Port}`;
          this.connectedDeviceName =
            aligned?.displayName || resolvedName || `PetRobot X5 (${activeX5Host})`;
          this.config.x5Host = activeX5Host;
          this.config.x5Port = activeX5Port;
          this.config.savedDeviceId = this.connectedDeviceId;
          this.config.savedDeviceName = this.connectedDeviceName;
          this.saveVault();
        } else {
          this.connectedDeviceId = resolvedId || DEFAULT_SIM_CANDIDATES[0].id;
          this.connectedDeviceName =
            resolvedName || DEFAULT_SIM_CANDIDATES[0].name;
        }
        if (this.config.mode === "simulation" && !this.supervisor.getIsDocked()) {
          this.simTransport?.readValues.set("power", "6401");
          this.simTransport?.simulateDock(true);
        }
        void this.readPowerStatus().catch(() => {});
      } catch (error) {
        if (request === this.connectionRequest) {
          this.lastError = normalizeBodyErrorMessage(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (request === this.connectionRequest) {
          this.connecting = false;
          if (!this.status().connected) {
            this.scheduleAutoReconnect(false);
          }
          this.notifyStatusListeners();
        }
      }
    })();
    this.activeConnect = task;
    await task;
    if (this.activeConnect === task) this.activeConnect = null;
    return this.status();
  }

  public async disconnect(): Promise<BodyStatusSnapshot> {
    return this.disconnectInternal(true);
  }

  private async disconnectInternal(holdAutoConnect: boolean): Promise<BodyStatusSnapshot> {
    this.clearAutoReconnectTimer();
    if (holdAutoConnect) {
      this.manualDisconnectHold = true;
    }
    void this.preemptActiveServo("undocked", false);
    this.cancelDockGreeting();
    this.greetedInCurrentDockSession = false;
    ++this.driveGeneration;
    this.clearHeldDriveState();
    this.inFlightPowerRead = null;
    const request = ++this.connectionRequest;
    this.silentConnecting = false;
    this.lastError = null;
    const previous = this.activeConnect;
    const previousSilent = this.activeSilentConnect;
    const pendingDisconnect = this.activeDisconnect;
    this.nativeAdapter?.cancelScan();
    const task = (async () => {
      try {
        await pendingDisconnect;
        await this.supervisor.disconnect();
        await previous;
        await previousSilent;
      } catch {
        // Ignore disconnect errors during teardown
      }
      if (request === this.connectionRequest) {
        this.connectedDeviceId = null;
        this.connecting = false;
        this.notifyStatusListeners();
      }
    })();
    this.activeDisconnect = task;
    await task;
    if (this.activeDisconnect === task) this.activeDisconnect = null;
    return this.status();
  }

  public async forgetSavedDock(): Promise<BodyStatusSnapshot> {
    this.manualDisconnectHold = false;
    this.clearAutoReconnectTimer();
    const disconnecting = this.disconnectInternal(false);
    this.config.savedDeviceId = "";
    this.config.savedDeviceName = "LOOI 桌面底座";
    this.connectedDeviceName = "LOOI 桌面底座";
    this.saveVault();
    return disconnecting;
  }

  public setSimulatedDock(docked: boolean): BodyStatusSnapshot {
    if (this.config.mode === "simulation" && this.simTransport) {
      this.simTransport.readValues.set("power", docked ? "6401" : "6400");
      this.simTransport.simulateDock(docked);
      void this.readPowerStatus().catch(() => {});
    }
    return this.status();
  }

  private performPowerRead(): Promise<LooiPowerStatus> {
    if (this.inFlightPowerRead) return this.inFlightPowerRead;
    const task = this.supervisor.readPowerStatus().finally(() => {
      if (this.inFlightPowerRead === task) {
        this.inFlightPowerRead = null;
      }
    });
    this.inFlightPowerRead = task;
    return task;
  }

  public async readPowerStatus(): Promise<BodyStatusSnapshot> {
    if (this.config.mode === "disabled") return this.status();
    const snap = this.supervisor.getSnapshot();
    if (snap.state === "disconnected" || snap.state === "fault") {
      return this.status();
    }
    try {
      await this.performPowerRead();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !message.includes("cancelled") &&
        !message.includes("disconnected") &&
        !message.includes("not complete")
      ) {
        this.lastError = normalizeBodyErrorMessage(message);
      }
    }
    return this.status();
  }

  public async stop(reason: BodyStopRequest["reason"] = "user_stop"): Promise<BodyStatusSnapshot> {
    ++this.servoClaimEpoch;
    void this.preemptActiveServo(reason === "undocked" ? "undocked" : "user_stop", false, true);
    const stopGeneration = ++this.driveGeneration;
    this.driveFlushPromise = null;
    this.clearHeldDriveState();
    const previousStop = this.activeStop;
    let task!: Promise<void>;
    const rawStop =
      previousStop === null
        ? this.supervisor.stop(reason)
        : previousStop.then(async () => {
            if (stopGeneration === this.driveGeneration) {
              await this.supervisor.stop(reason);
            }
          });
    task = rawStop.finally(() => {
      if (this.activeStop === task) {
        this.activeStop = null;
      }
    });
    this.activeStop = task;
    await task;
    return this.status();
  }

  /**
   * Stops transient voice/pulse motion on automatic VAD interruption or idle voice teardown
   * without preempting an unrelated active plugin `BodyServoLease`.
   */
  public async stopNonPluginMotion(): Promise<BodyStatusSnapshot> {
    if (this.voiceHeadCommandEpoch === this.headCommandEpoch) {
      this.cancelDockGreeting();
    }
    if (this.activePluginServo?.priority === "wake_orientation") {
      await this.preemptActiveServo("voice_command", true, true);
      return this.status();
    }
    if (this.activePluginServo !== null || this.heldDrive !== null) {
      return this.status();
    }
    const activeLease = this.supervisor.getActiveLease();
    if (!activeLease || activeLease.holder.startsWith("plugin:")) {
      return this.status();
    }
    return this.stop("lease_expired");
  }

  /**
   * Stepless 2D continuous drive session: acquires/renews a single motor lease,
   * coalesces high-frequency joystick updates to the latest signed `(speed, turn)`,
   * and maintains lease renewal while the thumb holds a non-zero vector.
   */
  public async setDriveVector(speed: number, turn: number): Promise<BodyStatusSnapshot> {
    ++this.servoClaimEpoch;
    if (this.activePluginServo !== null) {
      await this.preemptActiveServo("user_panel", true, true);
    }
    const nextSpeed = clampSignedAxis(speed);
    const nextTurn = clampSignedAxis(turn);

    if (nextSpeed === 0 && nextTurn === 0 && !this.heldDrive && !this.driveFlushPromise) {
      this.desiredMotion = { speed: 0, turn: 0 };
      return this.status();
    }

    if (this.activeStop !== null && !this.driveFlushPromise) {
      ++this.driveGeneration;
    }

    this.desiredMotion = { speed: nextSpeed, turn: nextTurn };
    const generation = this.driveGeneration;
    this.pendingDriveWrite = true;

    if (!this.driveFlushPromise) {
      let run!: Promise<void>;
      run = (async () => {
        try {
          while (this.pendingDriveWrite && generation === this.driveGeneration) {
            if (this.activeStop) {
              await this.activeStop;
              if (generation !== this.driveGeneration) return;
            }
            this.pendingDriveWrite = false;
            const target = { ...this.desiredMotion };
            const snap = this.supervisor.getSnapshot();
            if (
              this.config.mode === "disabled" ||
              snap.state === "disconnected" ||
              snap.state === "fault"
            ) {
              this.clearHeldDriveState();
              throw new Error("@looi:body_not_connected");
            }

            const activeLease = this.supervisor.getActiveLease();
            const hasValidHeldLease =
              this.heldDrive !== null &&
              activeLease !== null &&
              activeLease.lease_id === this.heldDrive.lease_id &&
              activeLease.lease_epoch === this.heldDrive.lease_epoch;

            if (!hasValidHeldLease) {
              this.stopHeldDriveRenewTimer();
              this.heldDrive = null;
              if (target.speed === 0 && target.turn === 0) {
                this.activeMotion = { speed: 0, turn: 0 };
                break;
              }
              const lease = await this.supervisor.acquireLease({
                holder: "user_panel",
                primitive: dominantPrimitive(target.speed, target.turn),
                durationMs: 1500,
              });
              if (generation !== this.driveGeneration) {
                if (this.supervisor.getActiveLease()?.lease_id === lease.lease_id) {
                  await this.supervisor.stop("user_stop");
                }
                return;
              }
              this.heldDrive = lease;
            } else {
              this.supervisor.renewLease(this.heldDrive!, 1500);
            }

            await this.supervisor.setMotion(this.heldDrive!, target.speed, target.turn);
            if (generation !== this.driveGeneration) return;
            this.activeMotion = target;
            if (target.speed === 0 && target.turn === 0) {
              this.stopHeldDriveRenewTimer();
            } else {
              this.ensureHeldDriveRenewTimer(generation);
            }
          }
        } catch (error) {
          if (generation === this.driveGeneration) {
            this.clearHeldDriveState();
          }
          const rawMessage = error instanceof Error ? error.message : String(error);
          const normalized = normalizeBodyErrorMessage(rawMessage);
          if (
            !rawMessage.includes("cancelled") &&
            !rawMessage.includes("disconnected")
          ) {
            this.lastError = normalized;
          }
          throw new Error(normalized);
        } finally {
          if (this.driveFlushPromise === run) {
            this.driveFlushPromise = null;
          }
        }
      })();
      this.driveFlushPromise = run;
    }

    await this.driveFlushPromise;
    return this.status();
  }

  public async startDrive(action: "forward" | "backward" | "turn_left" | "turn_right"): Promise<BodyStatusSnapshot> {
    switch (action) {
      case "forward":
        return this.setDriveVector(127, 0);
      case "backward":
        return this.setDriveVector(-127, 0);
      case "turn_left":
        return this.setDriveVector(0, 127);
      case "turn_right":
        return this.setDriveVector(0, -127);
    }
  }

  public renewDrive(): boolean {
    if (!this.heldDrive) return false;
    try {
      this.supervisor.renewLease(this.heldDrive, 1500);
      return true;
    } catch {
      this.clearHeldDriveState();
      return false;
    }
  }

  private buildReceipt(
    action: BodyControlAction,
    status: BodyActionReceipt["status"],
    recordedAt: string,
    extra: {
      simulation?: boolean;
      isDocked?: boolean;
      durationMs?: number | null;
      stopCommandAt?: string | null;
      speed?: number;
      turn?: number;
      reason?: string;
    } = {},
  ): BodyActionReceipt {
    const snap = this.supervisor.getSnapshot();
    return {
      action,
      status,
      simulation: extra.simulation ?? (this.config.mode === "simulation"),
      isDocked: extra.isDocked ?? snap.isDocked,
      headDegrees: snap.headDegrees,
      lightOn: snap.lightOn,
      lightBrightness: snap.lightBrightness,
      powerStatus: snap.powerStatus,
      ...(extra.speed !== undefined ? { speed: extra.speed } : {}),
      ...(extra.turn !== undefined ? { turn: extra.turn } : {}),
      durationMs: extra.durationMs ?? null,
      stopCommandAt: extra.stopCommandAt ?? null,
      recordedAt,
      ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
    };
  }

  private async moveHeadFromTool(degrees: number, commandEpoch: number): Promise<boolean> {
    const start = this.supervisor.getHeadDegrees();
    const target = Math.max(HEAD_MIN_DEGREES, Math.min(HEAD_MAX_DEGREES, degrees));
    const steps = Math.max(1, Math.ceil(Math.abs(target - start) / TOOL_HEAD_STEP_DEGREES));
    for (let step = 1; step <= steps; step++) {
      if (step > 1) {
        // Give the drive heartbeat a write slot between pitch commands.
        await new Promise<void>((resolve) => setTimeout(resolve, MOVE_HEARTBEAT_MS * 2));
      }
      if (commandEpoch !== this.headCommandEpoch) return false;
      await this.supervisor.setHeadDegrees(start + ((target - start) * step) / steps);
    }
    return commandEpoch === this.headCommandEpoch;
  }

  public async control(
    input: BodyControlInput,
    holder = "user_panel",
  ): Promise<BodyActionReceipt> {
    this.nativeAdapter?.pumpEvents();
    const recordedAt = new Date().toISOString();
    const action = input.action;
    const fromVoice = holder === "voice_realtime" || holder === "voice_tool";
    const fromTool = fromVoice || holder === "pi_agent";

    if (this.config.mode === "disabled") {
      return this.buildReceipt(action, "rejected", recordedAt, {
        simulation: false,
        isDocked: false,
        reason: "@looi:body_disabled",
      });
    }

    if (action === "stop") {
      if (fromTool || holder === "user_panel") this.cancelDockGreeting();
      if (this.activePluginServo !== null) {
        if (fromTool) {
          await this.preemptActiveServo("voice_command", false);
        } else if (holder === "user_panel") {
          await this.preemptActiveServo("user_panel", false);
        } else if (holder.startsWith("plugin:")) {
          const callerPluginId = holder.slice("plugin:".length);
          if (callerPluginId !== this.activePluginServo.pluginId) {
            return this.buildReceipt(
              action,
              "rejected",
              recordedAt,
              {
                reason:
                  this.activePluginServo.priority === "foreground_stage"
                    ? "ERR_BODY_SERVO_BUSY_FOREGROUND"
                    : "ERR_BODY_SERVO_BUSY_COMPANION",
              },
            );
          }
          await this.preemptActiveServo("user_stop", true);
          return this.buildReceipt(action, "verified", recordedAt, {
            durationMs: 0,
            stopCommandAt: new Date().toISOString(),
          });
        }
      }
      await this.stop("user_stop");
      return this.buildReceipt(action, "verified", recordedAt, {
        durationMs: 0,
        stopCommandAt: new Date().toISOString(),
      });
    }

    const isHeadAction = action === "head_set" || action === "head_up" || action === "head_center" || action === "head_down";
    const isLightAction = action === "light_on" || action === "light_off" || action === "light_set";
    const hwCaps = this.hardwareCapabilities();
    if (isHeadAction && !hwCaps.headPitch) {
      return this.buildReceipt(action, "rejected", recordedAt, {
        reason: "HARDWARE_CAPABILITY_UNSUPPORTED: 当前底盘不支持抬头/俯仰控制",
      });
    }
    if (isLightAction && !hwCaps.fillLight) {
      return this.buildReceipt(action, "rejected", recordedAt, {
        reason: "HARDWARE_CAPABILITY_UNSUPPORTED: 当前底盘无补光灯硬件",
      });
    }
    const degrees = isHeadAction
      ? action === "head_set" ? input.headDegrees
        : action === "head_up" ? HEAD_POSE_DEGREES.up
        : action === "head_down" ? HEAD_POSE_DEGREES.down
        : HEAD_POSE_DEGREES.center
      : undefined;
    const toolHeadEpoch = fromTool && this.config.mode === "real_ble" && Number.isFinite(degrees)
      ? this.cancelDockGreeting()
      : undefined;
    if (fromVoice && toolHeadEpoch !== undefined) this.voiceHeadCommandEpoch = toolHeadEpoch;

    try {
      if (this.activeStop) {
        await this.activeStop;
      }

      const snap = this.supervisor.getSnapshot();
      if (snap.state === "disconnected" || snap.state === "fault") {
        return this.buildReceipt(action, "rejected", recordedAt, {
          isDocked: false,
          reason: "@looi:body_not_connected",
        });
      }

      if (action !== "read_power" && this.activePluginServo !== null) {
        if (holder === "user_panel") {
          await this.preemptActiveServo("user_panel", true);
        } else if (fromTool) {
          await this.preemptActiveServo("voice_command", true);
        } else if (holder.startsWith("plugin:")) {
          const callerPluginId = holder.slice("plugin:".length);
          if (callerPluginId === this.activePluginServo.pluginId) {
            if (
              this.activePluginServo.motorLease &&
              (action === "forward" ||
                action === "backward" ||
                action === "turn_left" ||
                action === "turn_right" ||
                action === "move")
            ) {
              if (this.activePluginServo.renewTimer !== null) {
                clearInterval(this.activePluginServo.renewTimer);
                this.activePluginServo.renewTimer = null;
              }
              const held = this.activePluginServo.motorLease;
              this.activePluginServo.motorLease = null;
              this.activePluginServo.motion = { speed: 0, turn: 0 };
              if (this.supervisor.getActiveLease()?.lease_id === held.lease_id) {
                await this.supervisor.stop("lease_expired").catch(() => {});
              }
            }
          } else {
            return this.buildReceipt(action, "rejected", recordedAt, {
              reason:
                this.activePluginServo.priority === "foreground_stage"
                  ? "ERR_BODY_SERVO_BUSY_FOREGROUND"
                  : "ERR_BODY_SERVO_BUSY_COMPANION",
            });
          }
        }
      }

      if (action === "read_power") {
        await this.performPowerRead();
        return this.buildReceipt(action, "verified", recordedAt);
      }

      if (action === "light_on") {
        if (typeof input.brightness === "number" && Number.isFinite(input.brightness)) {
          await this.supervisor.setLightBrightness(Math.max(1, Math.min(255, Math.round(input.brightness))));
        } else {
          await this.supervisor.setLight(true);
        }
        return this.buildReceipt(action, "verified", recordedAt);
      }

      if (action === "light_off") {
        await this.supervisor.setLight(false);
        return this.buildReceipt(action, "verified", recordedAt);
      }

      if (action === "light_set") {
        if (typeof input.brightness !== "number" || !Number.isFinite(input.brightness)) {
          throw new Error("@looi:body_light_invalid");
        }
        await this.supervisor.setLightBrightness(input.brightness);
        return this.buildReceipt(action, "verified", recordedAt);
      }

      if (isHeadAction) {
        if (typeof degrees !== "number" || !Number.isFinite(degrees)) {
          throw new Error("@looi:body_head_invalid");
        }
        if (toolHeadEpoch !== undefined) {
          if (await this.moveHeadFromTool(degrees, toolHeadEpoch)) {
            return this.buildReceipt(action, "sent", recordedAt);
          }
          return this.buildReceipt(action, "rejected", recordedAt, {
            reason: "Head pitch command was interrupted before completion",
          });
        }
        this.cancelDockGreeting();
        await this.supervisor.setHeadDegrees(degrees);
        return this.buildReceipt(action, "verified", recordedAt);
      }

      const boundedDuration = Math.max(
        50,
        Math.min(typeof input.durationMs === "number" ? Math.round(input.durationMs) : 350, 1200),
      );

      if (action === "move") {
        const speed = clampSignedAxis(input.speed);
        const turn = clampSignedAxis(input.turn);
        if (speed === 0 && turn === 0) {
          await this.stop("user_stop");
          return this.buildReceipt(action, "verified", recordedAt, {
            speed: 0,
            turn: 0,
            durationMs: 0,
            stopCommandAt: new Date().toISOString(),
          });
        }
        const obs = await this.supervisor.executePulse(
          {
            holder,
            primitive: dominantPrimitive(speed, turn),
            durationMs: boundedDuration,
          },
          60,
          { speed, turn },
        );
        return this.buildReceipt(action, "verified", recordedAt, {
          speed,
          turn,
          durationMs: boundedDuration,
          stopCommandAt: obs.stop_command_at,
        });
      }

      const obs = await this.supervisor.executePulse(
        {
          holder,
          primitive: action,
          durationMs: boundedDuration,
        },
        60,
      );
      return this.buildReceipt(action, "verified", recordedAt, {
        durationMs: boundedDuration,
        stopCommandAt: obs.stop_command_at,
      });
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = normalizeBodyErrorMessage(rawMessage);
      if (rawMessage !== "Pulse preempted by stop: user_stop") this.lastError = message;
      return this.buildReceipt(action, "failed", recordedAt, { reason: message });
    } finally {
      if (toolHeadEpoch !== undefined && this.voiceHeadCommandEpoch === toolHeadEpoch) {
        this.voiceHeadCommandEpoch = undefined;
      }
      this.notifyStatusListeners();
    }
  }

  /**
   * Acquires a continuous preemptible servo lease for visual tracking or game choreography.
   * Priority hierarchy: `user_stop > undocked > user_panel > voice_command > foreground_stage > wake_orientation > background_companion`.
   */
  public async acquireServo(options: {
    pluginId: string;
    priority: "foreground_stage" | "background_companion";
    scope?: EffectScope;
  }): Promise<BodyServoLease> {
    return this.acquireServoWithPriority(options);
  }

  /**
   * Acquires the host-level `wake_orientation` servo lease (sits below `foreground_stage` and above `background_companion`).
   */
  public async acquireHostServo(options: {
    holderId: string;
    priority: "wake_orientation";
    scope?: EffectScope;
  }): Promise<BodyServoLease> {
    return this.acquireServoWithPriority({
      pluginId: options.holderId,
      priority: options.priority,
      scope: options.scope,
    });
  }

  private async acquireServoWithPriority(options: {
    pluginId: string;
    priority: "foreground_stage" | "wake_orientation" | "background_companion";
    scope?: EffectScope;
  }): Promise<BodyServoLease> {
    const assertEligibility = () => {
      if (this.closed || this.config.mode === "disabled") {
        throw new PluginKernelError({
          stage: "body.servo.acquire",
          code: "ERR_BODY_DISABLED",
          pluginId: options.pluginId,
          reason: "@looi:body_disabled",
        });
      }
      const currentStatus = this.status();
      if (!currentStatus.connected) {
        throw new PluginKernelError({
          stage: "body.servo.acquire",
          code: "ERR_BODY_NOT_CONNECTED",
          pluginId: options.pluginId,
          reason: "@looi:body_not_connected",
        });
      }
      if (!currentStatus.isDocked) {
        throw new PluginKernelError({
          stage: "body.servo.acquire",
          code: "ERR_BODY_NOT_DOCKED",
          pluginId: options.pluginId,
          reason: "@looi:body_not_docked",
        });
      }
      if (
        this.heldDrive !== null &&
        (this.activeMotion.speed !== 0 ||
          this.activeMotion.turn !== 0 ||
          this.pendingDriveWrite)
      ) {
        throw new PluginKernelError({
          stage: "body.servo.acquire",
          code: "ERR_BODY_USER_DRIVING",
          pluginId: options.pluginId,
          reason: "@looi:body_write_busy",
        });
      }
      if (this.activePluginServo !== null && this.activePluginServo.pluginId !== options.pluginId) {
        if (this.activePluginServo.priority === "foreground_stage") {
          throw new PluginKernelError({
            stage: "body.servo.acquire",
            code: "ERR_BODY_SERVO_BUSY_FOREGROUND",
            pluginId: options.pluginId,
            reason: `Foreground stage plugin "${this.activePluginServo.pluginId}" holds body servo lease`,
          });
        }
        if (
          this.activePluginServo.priority === "wake_orientation" &&
          options.priority === "background_companion"
        ) {
          throw new PluginKernelError({
            stage: "body.servo.acquire",
            code: "ERR_BODY_SERVO_BUSY_WAKE_ORIENTATION",
            pluginId: options.pluginId,
            reason: "Host wake orientation holds body servo lease",
          });
        }
        if (options.priority === "background_companion") {
          throw new PluginKernelError({
            stage: "body.servo.acquire",
            code: "ERR_BODY_SERVO_BUSY_COMPANION",
            pluginId: options.pluginId,
            reason: `Companion plugin "${this.activePluginServo.pluginId}" already holds body servo lease`,
          });
        }
      }
    };

    if (this.activeStop) {
      await this.activeStop;
    }
    assertEligibility();

    const claimEpoch = ++this.servoClaimEpoch;

    if (this.heldDrive !== null) {
      const held = this.heldDrive;
      this.clearHeldDriveState();
      if (this.supervisor.getActiveLease()?.lease_id === held.lease_id) {
        await this.supervisor.stop("lease_expired").catch(() => {});
      }
    }

    if (this.activePluginServo !== null) {
      assertEligibility();
      if (this.activePluginServo.pluginId === options.pluginId) {
        const previous = this.activePluginServo;
        this.activePluginServo = null;
        previous.released = true;
        if (previous.renewTimer !== null) {
          clearInterval(previous.renewTimer);
          previous.renewTimer = null;
        }
        const held = previous.motorLease;
        previous.motorLease = null;
        previous.motion = { speed: 0, turn: 0 };
        previous.preemptListeners.clear();
        if (held && this.supervisor.getActiveLease()?.lease_id === held.lease_id) {
          await this.supervisor.stop("lease_expired").catch(() => {});
        }
      } else {
        await this.preemptActiveServo("higher_plugin", true, true);
      }
    }

    assertEligibility();
    if (claimEpoch !== this.servoClaimEpoch) {
      throw new PluginKernelError({
        stage: "body.servo.acquire",
        code: "ERR_BODY_SERVO_PREEMPTED",
        pluginId: options.pluginId,
        reason: "Body servo acquisition was preempted by a concurrent command",
      });
    }

    const servoState: ActivePluginServoState = {
      id: this.nextServoId++,
      pluginId: options.pluginId,
      priority: options.priority,
      motorLease: null,
      renewTimer: null,
      motion: { speed: 0, turn: 0 },
      pendingMotion: null,
      driveFlushPromise: null,
      driveGeneration: 0,
      preemptedReason: null,
      released: false,
      preemptListeners: new Set(),
    };
    this.activePluginServo = servoState;

    const ensureActive = (stage: string) => {
      if (servoState.preemptedReason !== null) {
        throw new PluginKernelError({
          stage,
          code: "ERR_BODY_SERVO_PREEMPTED",
          pluginId: options.pluginId,
          reason: `Body servo lease preempted by ${servoState.preemptedReason}`,
        });
      }
      if (servoState.released || this.activePluginServo !== servoState) {
        throw new PluginKernelError({
          stage,
          code: "ERR_BODY_SERVO_RELEASED",
          pluginId: options.pluginId,
          reason: "Body servo lease has already been released",
        });
      }
      const snap = this.supervisor.getSnapshot();
      if (snap.state === "disconnected" || snap.state === "fault" || !snap.isDocked) {
        void this.preemptActiveServo("undocked", false);
        throw new PluginKernelError({
          stage,
          code: "ERR_BODY_SERVO_PREEMPTED",
          pluginId: options.pluginId,
          reason: "Body servo lease preempted by undocked",
        });
      }
    };

    const ensureServoRenewTimer = () => {
      if (servoState.renewTimer !== null) return;
      const timer = setInterval(() => {
        if (
          servoState.released ||
          this.activePluginServo !== servoState ||
          !servoState.motorLease
        ) {
          if (servoState.renewTimer !== null) {
            clearInterval(servoState.renewTimer);
            servoState.renewTimer = null;
          }
          return;
        }
        try {
          this.supervisor.renewLease(servoState.motorLease, 1500);
        } catch {
          if (servoState.renewTimer !== null) {
            clearInterval(servoState.renewTimer);
            servoState.renewTimer = null;
          }
          servoState.motorLease = null;
          servoState.motion = { speed: 0, turn: 0 };
          this.notifyStatusListeners();
        }
      }, 450);
      (timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
      servoState.renewTimer = timer;
    };

    const revokeAndStopMotorLease = async (): Promise<void> => {
      if (servoState.renewTimer !== null) {
        clearInterval(servoState.renewTimer);
        servoState.renewTimer = null;
      }
      const held = servoState.motorLease;
      servoState.motorLease = null;
      servoState.motion = { speed: 0, turn: 0 };
      if (held && this.supervisor.getActiveLease()?.lease_id === held.lease_id) {
        await this.supervisor.stop("lease_expired", { throwOnError: true, immediate: true });
      }
    };

    const lease: BodyServoLease = {
      setDriveVector: async (speed, turn) => {
        ensureActive("body.servo.setDriveVector");
        servoState.pendingMotion = {
          speed: clampSignedAxis(speed),
          turn: clampSignedAxis(turn),
        };
        const generation = servoState.driveGeneration;
        if (servoState.driveFlushPromise === null) {
          const run: Promise<void> = Promise.resolve().then(async () => {
            try {
              while (servoState.pendingMotion !== null) {
                if (
                  servoState.driveGeneration !== generation ||
                  servoState.released ||
                  this.activePluginServo !== servoState
                ) {
                  ensureActive("body.servo.setDriveVector");
                  break;
                }
                ensureActive("body.servo.setDriveVector");
                const target = servoState.pendingMotion;
                servoState.pendingMotion = null;

                if (target.speed === 0 && target.turn === 0) {
                  await revokeAndStopMotorLease();
                  this.notifyStatusListeners();
                  continue;
                }

                const activeLease = this.supervisor.getActiveLease();
                const hasValidLease =
                  servoState.motorLease !== null &&
                  activeLease !== null &&
                  activeLease.lease_id === servoState.motorLease.lease_id &&
                  activeLease.lease_epoch === servoState.motorLease.lease_epoch;

                if (!hasValidLease) {
                  if (servoState.renewTimer !== null) {
                    clearInterval(servoState.renewTimer);
                    servoState.renewTimer = null;
                  }
                  servoState.motorLease = null;
                  const acquired = await this.supervisor.acquireLease({
                    holder: `plugin:${options.pluginId}`,
                    primitive: dominantPrimitive(target.speed, target.turn),
                    durationMs: 1500,
                  });
                  if (
                    servoState.driveGeneration !== generation ||
                    servoState.released ||
                    this.activePluginServo !== servoState
                  ) {
                    if (this.supervisor.getActiveLease()?.lease_id === acquired.lease_id) {
                      await this.supervisor.stop("lease_expired").catch(() => {});
                    }
                    ensureActive("body.servo.setDriveVector");
                    break;
                  }
                  servoState.motorLease = acquired;
                } else {
                  this.supervisor.renewLease(servoState.motorLease!, 1500);
                }

                await this.supervisor.setMotion(servoState.motorLease!, target.speed, target.turn);
                if (
                  servoState.driveGeneration !== generation ||
                  servoState.released ||
                  this.activePluginServo !== servoState
                ) {
                  ensureActive("body.servo.setDriveVector");
                  break;
                }
                ensureActive("body.servo.setDriveVector");
                servoState.motion = target;
                ensureServoRenewTimer();
                this.notifyStatusListeners();
              }
            } catch (error) {
              servoState.pendingMotion = null;
              throw error;
            } finally {
              if (servoState.driveFlushPromise === run) {
                servoState.driveFlushPromise = null;
              }
            }
          });
          servoState.driveFlushPromise = run;
        }
        await servoState.driveFlushPromise;
      },

      stopNow: async () => {
        ensureActive("body.servo.stopNow");
        servoState.pendingMotion = null;
        servoState.driveGeneration += 1;
        servoState.driveFlushPromise = null;
        await revokeAndStopMotorLease();
        this.notifyStatusListeners();
      },

      setHeadDegrees: async (degrees) => {
        ensureActive("body.servo.setHeadDegrees");
        if (typeof degrees !== "number" || !Number.isFinite(degrees)) {
          throw new PluginKernelError({
            stage: "body.servo.setHeadDegrees",
            code: "ERR_BODY_HEAD_INVALID",
            pluginId: options.pluginId,
            reason: "@looi:body_head_invalid",
          });
        }
        this.cancelDockGreeting();
        await this.supervisor.setHeadDegrees(degrees);
        this.notifyStatusListeners();
      },

      setLight: async (on, brightness) => {
        ensureActive("body.servo.setLight");
        if (!on) {
          await this.supervisor.setLight(false);
        } else if (typeof brightness === "number" && Number.isFinite(brightness)) {
          await this.supervisor.setLightBrightness(Math.max(1, Math.min(255, Math.round(brightness))));
        } else {
          await this.supervisor.setLight(true);
        }
        this.notifyStatusListeners();
      },

      onPreempted: (listener) => {
        if (servoState.preemptedReason !== null) {
          try {
            listener(servoState.preemptedReason);
          } catch {
            // Isolate listener errors.
          }
          return () => {};
        }
        servoState.preemptListeners.add(listener);
        return () => {
          servoState.preemptListeners.delete(listener);
        };
      },

      release: async () => {
        if (servoState.released) return;
        servoState.released = true;
        servoState.pendingMotion = null;
        servoState.driveGeneration += 1;
        if (this.activePluginServo === servoState) {
          this.activePluginServo = null;
        }
        if (servoState.renewTimer !== null) {
          clearInterval(servoState.renewTimer);
          servoState.renewTimer = null;
        }
        servoState.preemptListeners.clear();
        let releaseErr: unknown = null;
        try {
          await servoState.driveFlushPromise;
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          if (code !== "ERR_BODY_SERVO_RELEASED" && code !== "ERR_BODY_SERVO_PREEMPTED") {
            releaseErr = err;
          }
        }
        const held = servoState.motorLease;
        servoState.motorLease = null;
        servoState.motion = { speed: 0, turn: 0 };
        if (held && this.supervisor.getActiveLease()?.lease_id === held.lease_id) {
          try {
            await this.supervisor.stop("lease_expired", { throwOnError: true, immediate: true });
          } catch (err) {
            releaseErr ??= err;
          }
        }
        this.notifyStatusListeners();
        if (releaseErr !== null) {
          throw releaseErr;
        }
      },
    };

    if (options.scope) {
      options.scope.onDispose(() => lease.release());
    }

    return lease;
  }

  public close(): void {
    this.closed = true;
    void this.preemptActiveServo("undocked", false);
    this.clearAutoReconnectTimer();
    this.cancelDockGreeting();
    ++this.driveGeneration;
    this.clearHeldDriveState();
    void this.disconnectInternal(false);
    this.bleTransport?.dispose();
    this.nativeAdapter?.dispose();
    this.latestCliff = null;
    this.sensorPackets.length = 0;
    this.sensorPacketListeners.clear();
    this.selfEventListeners.clear();
    this.statusListeners.clear();
  }
}
