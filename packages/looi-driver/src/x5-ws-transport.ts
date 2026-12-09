import {
  type CharacteristicKey,
  DOCK_STATUS_HEX,
  HEAD_MAX_DEGREES,
  HEAD_MIN_DEGREES,
  bytesToHex,
  hexToBytes,
} from "./constants.js";
import type {
  LooiBleTransport,
  LooiConnectTarget,
  LooiDeviceCandidate,
  LooiNotificationEvent,
  LooiTransportWriteOptions,
} from "./transport.js";

export const X5_DEFAULT_HOST = "192.168.43.100";
export const X5_DEFAULT_PORT = 18095;
export const X5_DRIVE_TTL_MS = 150;
export const X5_CLIFF_TRIGGERED_HEX = "0100000101";
export const X5_CLIFF_CLEAR_HEX = "0101010101";

const TRIG_LIFT = 1 << 0;
const TRIG_DTOF_AIRBORNE = 1 << 3;
const WS_READY_STATE_OPEN = 1;

export interface X5WebSocketEventLike {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
}

export interface X5WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "close" | "error" | "message",
    listener: (event: X5WebSocketEventLike) => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener?(
    type: "open" | "close" | "error" | "message",
    listener: (event: X5WebSocketEventLike) => void,
  ): void;
}

export type X5WebSocketFactory = (
  url: string,
  options?: { readonly headers?: Record<string, string> },
) => X5WebSocketLike;

export interface X5StateSnapshot {
  readonly protocol?: string;
  readonly ts_ms?: number;
  readonly stack_running?: boolean;
  readonly active_mode?: string;
  readonly guard_state?: string;
  readonly trigger_bits?: number;
  readonly companion_permitted?: boolean;
  readonly estop?: boolean;
  readonly human_preempted?: boolean;
  readonly battery_pct?: number;
  readonly low_battery_latched?: boolean;
  readonly cliff_blocking?: boolean;
  readonly near_obstacle_m?: number | null;
  readonly blocker?: string;
  readonly brake_events_count?: number;
  readonly vio_yaw?: number;
  readonly vio_yaw_valid?: boolean;
  readonly person_locked?: boolean;
  readonly person_id?: string;
  readonly person_name?: string;
  readonly chassis_online?: boolean;
}

export interface X5BodyEventMessage {
  readonly type: "event";
  readonly event: string;
  readonly ts_ms?: number;
  readonly data?: Record<string, unknown>;
}

export interface X5CalibrationInfo {
  readonly calibrated: true;
  readonly deadzone: number;
  readonly skipBaseCalibration: true;
  readonly capabilities: Record<string, unknown> | null;
}

export interface X5ProtocolAlignment {
  readonly protocol: string;
  readonly protocolVersion: number;
  readonly robotId: string;
  readonly hostname: string;
  readonly displayName: string;
  readonly wsPath: string;
  readonly capabilitiesHash: string;
}

export interface X5DiscoveredRobot {
  readonly host: string;
  readonly port: number;
  readonly robot_id: string;
  readonly hostname: string;
  readonly display_name: string;
  readonly model?: string;
  readonly protocol: string;
  readonly protocol_version: number;
  readonly ws_path?: string;
  readonly mcp_path?: string;
  readonly auth_required?: boolean;
  readonly calibrated?: boolean;
  readonly deadzone?: number;
  readonly stack_running?: boolean;
  readonly active_mode?: string;
  readonly guard_state?: string;
  readonly battery_pct?: number;
  readonly chassis_online?: boolean;
  readonly companion_permitted?: boolean;
  readonly capabilities_hash?: string;
  readonly rtt_ms?: number;
  readonly legacy_health_only?: boolean;
}

export interface X5WsTransportOptions {
  readonly host?: string;
  readonly port?: number;
  readonly wsPath?: string;
  readonly apiToken?: string;
  readonly connectTimeoutMs?: number;
  readonly driveTtlMs?: number;
  readonly webSocketFactory?: X5WebSocketFactory;
  readonly onCalibrationReady?: (info: X5CalibrationInfo) => void;
  readonly onProtocolAligned?: (alignment: X5ProtocolAlignment) => void;
  readonly onState?: (state: X5StateSnapshot) => void;
  readonly onBodyEvent?: (event: X5BodyEventMessage) => void;
}

export interface X5DriveFrame {
  readonly type: "drive";
  readonly u_lin: number;
  readonly u_ang: number;
  readonly u_lat: 0;
  readonly ttl_ms: number;
}

export interface X5GimbalLookFrame {
  readonly type: "express";
  readonly op: "gimbal_look";
  readonly pitch_deg: number;
}

/** Build the EBC-v1 WebSocket URL (embedding `?token=` when apiToken is configured). */
export function buildX5WsUrl(
  host: string,
  port: number,
  apiToken?: string,
  wsPath = "/ws/ebc/v1",
): string {
  const cleanHost = host.trim() || X5_DEFAULT_HOST;
  const cleanPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : X5_DEFAULT_PORT;
  const normalizedPath = wsPath.trim().startsWith("/") ? wsPath.trim() : "/ws/ebc/v1";
  const base = `ws://${cleanHost}:${cleanPort}${normalizedPath}`;
  const tok = (apiToken ?? "").trim();
  return tok ? `${base}?token=${encodeURIComponent(tok)}` : base;
}

/** Decode a 2-byte FED0 payload into signed `speed` and `turn` in [-127, 127]. */
export function decodeSignedDrivePayload(payloadHex: string): { speed: number; turn: number } {
  const bytes = hexToBytes(payloadHex, 2);
  const toSigned = (raw: number): number => {
    const signed = raw >= 128 ? raw - 256 : raw;
    return Math.max(-127, Math.min(127, signed));
  };
  return {
    speed: toSigned(bytes[0]!),
    turn: toSigned(bytes[1]!),
  };
}

/** Convert a 2-byte FED0 BLE payload to an EBC-v1 bounded reflex `drive` frame. */
export function drivePayloadToX5Message(
  payloadHex: string,
  ttlMs: number = X5_DRIVE_TTL_MS,
): X5DriveFrame {
  const { speed, turn } = decodeSignedDrivePayload(payloadHex);
  return {
    type: "drive",
    u_lin: speed === 0 ? 0 : speed / 127,
    // LOOI FED0 turn > 0 (007f) is left/CCW, matching ROS REP-103 positive angular.z.
    u_ang: turn === 0 ? 0 : turn / 127,
    u_lat: 0,
    ttl_ms: Math.max(30, Math.min(150, Math.round(ttlMs))),
  };
}

/** Invert `headDegreesToPayload` to recover pitch degrees in [25, 85] from a 1-byte FED1 payload. */
export function headPayloadToDegrees(payloadHex: string): number {
  const bytes = hexToBytes(payloadHex, 1);
  const b = bytes[0]!;
  const rawDeg =
    b <= 0x87
      ? HEAD_MAX_DEGREES - (b * (HEAD_MAX_DEGREES - 55)) / 0x87
      : 55 - ((b - 0x87) * (55 - HEAD_MIN_DEGREES)) / (0xff - 0x87);
  const clamped = Math.max(HEAD_MIN_DEGREES, Math.min(HEAD_MAX_DEGREES, rawDeg));
  return Math.round(clamped * 10) / 10;
}

/** Encode battery percentage (0..100) and external-power flag as a 2-byte FED8 payload. */
export function encodePowerStatusBytes(
  batteryPercent: number,
  externalPower = false,
): Uint8Array {
  const pct = Number.isFinite(batteryPercent)
    ? Math.max(0, Math.min(100, Math.round(batteryPercent)))
    : 100;
  return new Uint8Array([pct, externalPower ? 1 : 0]);
}

function defaultWebSocketFactory(url: string): X5WebSocketLike {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => X5WebSocketLike }).WebSocket;
  if (typeof Ctor !== "function") {
    throw new Error("Global WebSocket is unavailable; pass webSocketFactory to X5WsTransport");
  }
  return new Ctor(url);
}

function isLiftedOrBlockedDock(state: X5StateSnapshot): boolean {
  const trig = Number(state.trigger_bits ?? 0);
  if ((trig & (TRIG_LIFT | TRIG_DTOF_AIRBORNE)) !== 0) return true;
  if (state.estop === true) return true;
  if (state.human_preempted === true) return true;
  return false;
}

function isObstacleOrCliffActive(state: X5StateSnapshot): boolean {
  if (state.cliff_blocking === true) return true;
  const blocker = String(state.blocker ?? "").trim().toLowerCase();
  return blocker === "cliff_bumper" || blocker === "virtual_bumper";
}

/**
 * Native WebSocket transport implementing `LooiBleTransport` over Pet Robot X5 EBC-v1 (`:18095/ws/ebc/v1`).
 *
 * Enables zero-BLE integration with `BodySupervisor` (30ms reflex heartbeat, Hey LOOI DoA turns,
 * and `attachBodyHazardGuard` cliff/undock safety interrupts) while skipping BLE scan and
 * `calibrateBase` blind-pulse probing.
 */
export class X5WsTransport implements LooiBleTransport {
  private readonly host: string;
  private readonly port: number;
  private readonly wsPath: string;
  private readonly apiToken: string;
  private readonly connectTimeoutMs: number;
  private readonly driveTtlMs: number;
  private readonly wsFactory: X5WebSocketFactory;
  private readonly onCalibrationReady?: (info: X5CalibrationInfo) => void;
  private readonly onProtocolAligned?: (alignment: X5ProtocolAlignment) => void;
  private readonly onState?: (state: X5StateSnapshot) => void;
  private readonly onBodyEvent?: (event: X5BodyEventMessage) => void;

  private ws: X5WebSocketLike | null = null;
  private connected = false;
  private intentionalDisconnect = false;
  private lastDriveWasZero = false;
  private deadzone = 0;
  private batteryPercent = 100;
  private externalPower = false;
  private docked = true;
  private cliffActive = false;
  private lastState: X5StateSnapshot | null = null;
  private lastCapabilities: Record<string, unknown> | null = null;
  private lastAlignment: X5ProtocolAlignment | null = null;

  private readonly notificationListeners = new Map<
    CharacteristicKey,
    (event: LooiNotificationEvent) => void
  >();
  private readonly disconnectListeners = new Set<() => void>();

  constructor(options: X5WsTransportOptions = {}) {
    this.host = (options.host ?? X5_DEFAULT_HOST).trim() || X5_DEFAULT_HOST;
    this.port =
      typeof options.port === "number" && Number.isInteger(options.port) && options.port > 0
        ? options.port
        : X5_DEFAULT_PORT;
    const rawPath = (options.wsPath ?? "/ws/ebc/v1").trim();
    this.wsPath = rawPath.startsWith("/") ? rawPath : "/ws/ebc/v1";
    this.apiToken = (options.apiToken ?? "").trim();
    this.connectTimeoutMs = Math.max(200, options.connectTimeoutMs ?? 5000);
    this.driveTtlMs = Math.max(30, Math.min(150, options.driveTtlMs ?? X5_DRIVE_TTL_MS));
    this.wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.onCalibrationReady = options.onCalibrationReady;
    this.onProtocolAligned = options.onProtocolAligned;
    this.onState = options.onState;
    this.onBodyEvent = options.onBodyEvent;
  }

  public getProtocolAlignment(): X5ProtocolAlignment | null {
    return this.lastAlignment ? { ...this.lastAlignment } : null;
  }

  /** X5 chassis runs closed-loop VIO yaw & breakaway shaping; skip LOOI base blind calibration. */
  public isCalibrated(): true {
    return true;
  }

  public getCalibrationInfo(): X5CalibrationInfo {
    return {
      calibrated: true,
      deadzone: this.deadzone,
      skipBaseCalibration: true,
      capabilities: this.lastCapabilities ? { ...this.lastCapabilities } : null,
    };
  }

  public getLatestState(): X5StateSnapshot | null {
    return this.lastState ? { ...this.lastState } : null;
  }

  public isConnected(): boolean {
    return this.connected && this.ws !== null && this.ws.readyState === WS_READY_STATE_OPEN;
  }

  /** Skip BLE scanning and expose the configured X5 WebSocket endpoint directly. */
  public async scanCandidates(_timeoutMs?: number): Promise<LooiDeviceCandidate[]> {
    return [
      {
        id: `x5-ws://${this.host}:${this.port}`,
        name: `PetRobot X5 (${this.host})`,
        rssi: 0,
      },
    ];
  }

  public async connect(target?: LooiConnectTarget): Promise<void> {
    if (this.isConnected()) return;
    this.intentionalDisconnect = false;
    this.lastDriveWasZero = false;
    this.docked = true;
    this.cliffActive = false;

    const url = buildX5WsUrl(this.host, this.port, this.apiToken, this.wsPath);
    const headers: Record<string, string> = {};
    if (this.apiToken) {
      headers["X-EBC-Token"] = this.apiToken;
      headers["Authorization"] = `Bearer ${this.apiToken}`;
    }

    const socket = this.wsFactory(url, Object.keys(headers).length > 0 ? { headers } : undefined);
    this.ws = socket;

    const timeoutMs = Math.max(200, target?.timeoutMs ?? this.connectTimeoutMs);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this.connected = false;
          if (this.ws === socket) this.ws = null;
          try {
            socket.close(1000, "connect_failed");
          } catch {
            // ignore close errors on failed open
          }
          reject(err);
        } else {
          this.connected = true;
          resolve();
        }
      };

      const timer = setTimeout(() => {
        finish(new Error(`X5 WebSocket connect timed out after ${timeoutMs}ms (${url})`));
      }, timeoutMs);
      (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();

      socket.addEventListener(
        "open",
        () => {
          finish();
        },
        { once: true },
      );

      socket.addEventListener(
        "error",
        () => {
          finish(new Error(`X5 WebSocket connection failed (${url})`));
        },
        { once: true },
      );

      socket.addEventListener("message", (evt) => {
        if (this.ws !== socket) return;
        this.handleInboundMessage(evt.data);
      });

      socket.addEventListener("close", () => {
        if (!settled) {
          finish(new Error(`X5 WebSocket closed before open (${url})`));
          return;
        }
        if (this.ws !== socket) return;
        this.ws = null;
        this.connected = false;
        this.lastDriveWasZero = false;
        if (!this.intentionalDisconnect) {
          for (const listener of this.disconnectListeners) {
            try {
              listener();
            } catch {
              // isolate listener exceptions
            }
          }
        }
      });

      // Handle synchronous mocks that are already open when constructed.
      if (socket.readyState === WS_READY_STATE_OPEN) {
        finish();
      }
    });

    // Notify upper layers on connect that X5 is pre-calibrated (skip calibrateBase 24..78 pulses).
    this.onCalibrationReady?.(this.getCalibrationInfo());
  }

  public async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    const socket = this.ws;
    this.ws = null;
    this.connected = false;
    this.lastDriveWasZero = false;
    this.notificationListeners.clear();
    if (socket) {
      try {
        socket.close(1000, "client_disconnect");
      } catch {
        // ignore close errors
      }
    }
  }

  public async write(
    characteristic: CharacteristicKey,
    payloadHex: string,
    _options?: LooiTransportWriteOptions,
  ): Promise<void> {
    if (!this.isConnected() || !this.ws) {
      throw new Error("X5 WebSocket transport disconnected");
    }

    // FEDA / FEF0 BLE handshake writes succeed immediately on X5 WS.
    if (characteristic === "handshakeControl" || characteristic === "handshakeData") {
      return;
    }

    // FED2 light has no hardware equivalent on X5; succeed cleanly.
    if (characteristic === "light") {
      return;
    }

    if (characteristic === "drive") {
      const msg = drivePayloadToX5Message(payloadHex, this.driveTtlMs);
      const isZero = msg.u_lin === 0 && msg.u_ang === 0;
      if (isZero && this.lastDriveWasZero) {
        return;
      }
      this.ws.send(JSON.stringify(msg));
      this.lastDriveWasZero = isZero;
      return;
    }

    if (characteristic === "head") {
      const pitchDeg = headPayloadToDegrees(payloadHex);
      const frame: X5GimbalLookFrame = {
        type: "express",
        op: "gimbal_look",
        pitch_deg: pitchDeg,
      };
      this.ws.send(JSON.stringify(frame));
      return;
    }
  }

  public async read(characteristic: CharacteristicKey): Promise<Uint8Array> {
    if (!this.isConnected()) {
      throw new Error("X5 WebSocket transport disconnected");
    }
    if (characteristic === "power") {
      return encodePowerStatusBytes(this.batteryPercent, this.externalPower);
    }
    if (characteristic === "dockNotify") {
      return hexToBytes(this.docked ? DOCK_STATUS_HEX.docked : DOCK_STATUS_HEX.undocked);
    }
    throw new Error(`Unsupported X5WsTransport read characteristic: ${characteristic}`);
  }

  public async startNotifications(
    characteristic: CharacteristicKey,
    onValue: (event: LooiNotificationEvent) => void,
  ): Promise<void> {
    if (!this.isConnected()) {
      throw new Error("X5 WebSocket transport disconnected");
    }
    this.notificationListeners.set(characteristic, onValue);

    if (characteristic === "dockNotify") {
      this.emitNotification(
        "dockNotify",
        this.docked ? DOCK_STATUS_HEX.docked : DOCK_STATUS_HEX.undocked,
      );
      if (this.cliffActive) {
        this.emitNotification("dockNotify", X5_CLIFF_TRIGGERED_HEX);
      }
    } else if (characteristic === "power") {
      const bytes = encodePowerStatusBytes(this.batteryPercent, this.externalPower);
      this.emitNotification("power", bytesToHex(bytes));
    }
  }

  public onDisconnected(callback: () => void): () => void {
    this.disconnectListeners.add(callback);
    return () => {
      this.disconnectListeners.delete(callback);
    };
  }

  private emitNotification(characteristic: CharacteristicKey, hex: string): void {
    const listener = this.notificationListeners.get(characteristic);
    if (!listener) return;
    listener({
      characteristic,
      hex,
      bytes: hexToBytes(hex),
    });
  }

  private updateBattery(rawPct: unknown, forceNotify = false): void {
    if (typeof rawPct !== "number" || !Number.isFinite(rawPct) || rawPct < 0) {
      return;
    }
    const clamped = Math.max(0, Math.min(100, Math.round(rawPct)));
    const changed = clamped !== this.batteryPercent;
    this.batteryPercent = clamped;
    if (changed || forceNotify) {
      const bytes = encodePowerStatusBytes(this.batteryPercent, this.externalPower);
      this.emitNotification("power", bytesToHex(bytes));
    }
  }

  private setDockedState(nextDocked: boolean, forceEmit = false): void {
    if (nextDocked === this.docked && !forceEmit) return;
    this.docked = nextDocked;
    this.emitNotification(
      "dockNotify",
      nextDocked ? DOCK_STATUS_HEX.docked : DOCK_STATUS_HEX.undocked,
    );
  }

  private setCliffState(nextCliff: boolean, forceEmit = false): void {
    if (nextCliff === this.cliffActive && !forceEmit) return;
    this.cliffActive = nextCliff;
    const hex = nextCliff ? X5_CLIFF_TRIGGERED_HEX : X5_CLIFF_CLEAR_HEX;
    this.emitNotification("dockNotify", hex);
    this.emitNotification("sensorNotify", hex);
  }

  private applyStateSnapshot(state: X5StateSnapshot): void {
    this.lastState = { ...state };
    this.updateBattery(state.battery_pct);

    const blockedDock = isLiftedOrBlockedDock(state);
    if (blockedDock) {
      this.setDockedState(false);
    } else if (String(state.guard_state ?? "").toUpperCase() === "NORMAL") {
      this.setDockedState(true);
    }

    const obstacleNow = isObstacleOrCliffActive(state);
    if (obstacleNow) {
      this.setCliffState(true);
    } else if (this.cliffActive) {
      this.setCliffState(false);
    }

    this.onState?.(this.lastState);
  }

  private handleBodyEvent(msg: X5BodyEventMessage): void {
    const eventName = String(msg.event ?? "").trim().toUpperCase();
    const data = msg.data ?? {};

    switch (eventName) {
      case "SOMATIC_LIFTED":
      case "ESTOP_LATCHED":
      case "CONTROL_PREEMPTED_BY_HUMAN":
        this.setDockedState(false, true);
        break;
      case "SOMATIC_OBSTACLE_STOP":
      case "SOMATIC_HARD_BRAKE":
        this.setCliffState(true, true);
        break;
      case "SOMATIC_RECOVERED":
        if (this.cliffActive) {
          this.setCliffState(false, true);
        }
        this.setDockedState(true);
        break;
      case "VITALS_LOW_BATTERY":
        this.updateBattery(data.battery_pct, true);
        break;
      default:
        break;
    }

    this.onBodyEvent?.(msg);
  }

  private handleInboundMessage(raw: unknown): void {
    if (typeof raw !== "string" || raw.trim().length === 0) return;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(raw);
      if (!value || typeof value !== "object") return;
      parsed = value as Record<string, unknown>;
    } catch {
      return;
    }

    const msgType = String(parsed.type ?? "").trim().toLowerCase();
    if (msgType === "hello") {
      if (typeof parsed.deadzone === "number" && Number.isFinite(parsed.deadzone)) {
        this.deadzone = Math.max(0, Math.round(parsed.deadzone));
      }
      if (parsed.capabilities && typeof parsed.capabilities === "object") {
        this.lastCapabilities = parsed.capabilities as Record<string, unknown>;
      }
      const alignment: X5ProtocolAlignment = {
        protocol: typeof parsed.protocol === "string" ? parsed.protocol : "ebc/1",
        protocolVersion:
          typeof parsed.protocol_version === "number" && Number.isInteger(parsed.protocol_version)
            ? parsed.protocol_version
            : 1,
        robotId: typeof parsed.robot_id === "string" ? parsed.robot_id : "",
        hostname: typeof parsed.hostname === "string" ? parsed.hostname : this.host,
        displayName:
          typeof parsed.display_name === "string"
            ? parsed.display_name
            : `PetRobot X5 (${this.host})`,
        wsPath: typeof parsed.ws_path === "string" ? parsed.ws_path : this.wsPath,
        capabilitiesHash:
          typeof parsed.capabilities_hash === "string" ? parsed.capabilities_hash : "",
      };
      this.lastAlignment = alignment;
      this.onProtocolAligned?.(alignment);
      if (parsed.state && typeof parsed.state === "object") {
        this.applyStateSnapshot(parsed.state as X5StateSnapshot);
      }
      this.onCalibrationReady?.(this.getCalibrationInfo());
      return;
    }

    if (msgType === "state") {
      const data =
        parsed.data && typeof parsed.data === "object"
          ? (parsed.data as X5StateSnapshot)
          : parsed.state && typeof parsed.state === "object"
            ? (parsed.state as X5StateSnapshot)
            : null;
      if (data) {
        this.applyStateSnapshot(data);
      }
      return;
    }

    if (msgType === "event" && typeof parsed.event === "string") {
      this.handleBodyEvent({
        type: "event",
        event: parsed.event,
        ts_ms: typeof parsed.ts_ms === "number" ? parsed.ts_ms : undefined,
        data:
          parsed.data && typeof parsed.data === "object"
            ? (parsed.data as Record<string, unknown>)
            : undefined,
      });
    }
  }
}
