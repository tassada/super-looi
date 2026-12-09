import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BodySupervisor,
  HEAD_PAYLOADS,
  INTERNAL_CHARACTERISTICS,
  MOVE_PAYLOADS,
  X5_CLIFF_CLEAR_HEX,
  X5_CLIFF_TRIGGERED_HEX,
  X5WsTransport,
  buildX5WsUrl,
  decodeSignedDrivePayload,
  drivePayloadToX5Message,
  headDegreesToPayload,
  headPayloadToDegrees,
  motionToPayload,
  parsePowerStatus,
  type X5CalibrationInfo,
  type X5WebSocketEventLike,
  type X5WebSocketLike,
} from "../src/index.js";

class MockX5WebSocket implements X5WebSocketLike {
  public readyState = 0; // CONNECTING
  public readonly sent: string[] = [];
  public closed = false;
  public closeCode?: number;
  public closeReason?: string;
  private readonly listeners = new Map<
    string,
    Array<{ fn: (event: X5WebSocketEventLike) => void; once: boolean }>
  >();

  constructor(
    public readonly url: string,
    public readonly options?: { readonly headers?: Record<string, string> },
    autoOpen = true,
  ) {
    if (autoOpen) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.readyState = 1;
          this.emit("open", {});
        }
      });
    }
  }

  public addEventListener(
    type: "open" | "close" | "error" | "message",
    listener: (event: X5WebSocketEventLike) => void,
    options?: { once?: boolean },
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn: listener, once: options?.once === true });
    this.listeners.set(type, list);
  }

  public send(data: string): void {
    if (this.readyState !== 1) throw new Error("MockX5WebSocket not open");
    this.sent.push(data);
  }

  public close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit("close", { code, reason });
  }

  public pushServerJson(payload: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  public simulateUnexpectedDrop(): void {
    this.readyState = 3;
    this.closed = true;
    this.emit("close", { code: 1006, reason: "network_lost" });
  }

  public parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }

  private emit(type: string, event: X5WebSocketEventLike): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const remaining: typeof list = [];
    for (const item of list) {
      if (!item.once) remaining.push(item);
      item.fn(event);
    }
    this.listeners.set(type, remaining);
  }
}

describe("X5WsTransport (Phase 2 zero-BLE EBC-v1 WebSocket transport)", () => {
  it("builds WS URL with optional token and converts FED0/FED1 payloads accurately", () => {
    assert.equal(buildX5WsUrl("192.168.43.100", 18095), "ws://192.168.43.100:18095/ws/ebc/v1");
    assert.equal(
      buildX5WsUrl("10.0.0.5", 18095, "sec ret"),
      "ws://10.0.0.5:18095/ws/ebc/v1?token=sec%20ret",
    );

    assert.deepEqual(decodeSignedDrivePayload(MOVE_PAYLOADS.forward), { speed: 127, turn: 0 });
    assert.deepEqual(decodeSignedDrivePayload(MOVE_PAYLOADS.back), { speed: -127, turn: 0 });
    assert.deepEqual(decodeSignedDrivePayload(MOVE_PAYLOADS.left), { speed: 0, turn: 127 });
    assert.deepEqual(decodeSignedDrivePayload(MOVE_PAYLOADS.right), { speed: 0, turn: -127 });

    assert.deepEqual(drivePayloadToX5Message(motionToPayload(127, -64)), {
      type: "drive",
      u_lin: 1,
      u_ang: -64 / 127,
      u_lat: 0,
      ttl_ms: 150,
    });
    assert.deepEqual(drivePayloadToX5Message(MOVE_PAYLOADS.left), {
      type: "drive",
      u_lin: 0,
      u_ang: 1,
      u_lat: 0,
      ttl_ms: 150,
    });
    assert.deepEqual(drivePayloadToX5Message(MOVE_PAYLOADS.right), {
      type: "drive",
      u_lin: 0,
      u_ang: -1,
      u_lat: 0,
      ttl_ms: 150,
    });
    assert.deepEqual(drivePayloadToX5Message(MOVE_PAYLOADS.back), {
      type: "drive",
      u_lin: -1,
      u_ang: 0,
      u_lat: 0,
      ttl_ms: 150,
    });
    assert.deepEqual(drivePayloadToX5Message(MOVE_PAYLOADS.stop), {
      type: "drive",
      u_lin: 0,
      u_ang: 0,
      u_lat: 0,
      ttl_ms: 150,
    });

    assert.equal(headPayloadToDegrees(HEAD_PAYLOADS.up), 85);
    assert.equal(headPayloadToDegrees(HEAD_PAYLOADS.center), 55);
    assert.equal(headPayloadToDegrees(HEAD_PAYLOADS.down), 25);
    assert.ok(Math.abs(headPayloadToDegrees(headDegreesToPayload(70)) - 70) <= 0.3);
  });

  it("skips BLE scan, resolves FEDA/FEF0 handshake immediately, reports isCalibrated=true, and deduplicates zero drive frames", async () => {
    let createdSocket: MockX5WebSocket | null = null;
    const calHints: X5CalibrationInfo[] = [];

    const transport = new X5WsTransport({
      host: "192.168.43.100",
      port: 18095,
      apiToken: "tok-123",
      webSocketFactory: (url, opts) => {
        createdSocket = new MockX5WebSocket(url, opts);
        return createdSocket;
      },
      onCalibrationReady: (info) => calHints.push(info),
    });

    assert.equal(transport.isCalibrated(), true);
    const candidates = await transport.scanCandidates();
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]!.id, "x5-ws://192.168.43.100:18095");

    const supervisor = new BodySupervisor(transport);
    assert.equal(supervisor.isTransportCalibrated(), true);

    await supervisor.connect();
    assert.ok(createdSocket !== null);
    assert.equal(
      createdSocket!.url,
      "ws://192.168.43.100:18095/ws/ebc/v1?token=tok-123",
    );
    assert.equal(supervisor.getState(), "ready");
    assert.equal(supervisor.getIsDocked(), true);
    assert.equal(calHints.length, 1);
    assert.equal(calHints[0]!.calibrated, true);
    assert.equal(calHints[0]!.skipBaseCalibration, true);

    // Handshake FEDA/FEF0 must NOT emit WS traffic; only initial 0000 drive frame is sent once.
    assert.equal(createdSocket!.parsedSent().length, 1);
    assert.deepEqual(createdSocket!.parsedSent()[0], {
      type: "drive",
      u_lin: 0,
      u_ang: 0,
      u_lat: 0,
      ttl_ms: 150,
    });

    // Consecutive zero frames are deduplicated.
    await transport.write("drive", MOVE_PAYLOADS.stop);
    await transport.write("drive", MOVE_PAYLOADS.stop);
    assert.equal(createdSocket!.parsedSent().length, 1);

    // Non-zero drive sends frame, then single zero stop sends once, then repeated zero is deduped.
    await transport.write("drive", motionToPayload(64, 127));
    await transport.write("drive", MOVE_PAYLOADS.stop);
    await transport.write("drive", MOVE_PAYLOADS.stop);
    const sent = createdSocket!.parsedSent();
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[1], {
      type: "drive",
      u_lin: 64 / 127,
      u_ang: 1,
      u_lat: 0,
      ttl_ms: 150,
    });
    assert.deepEqual(sent[2], {
      type: "drive",
      u_lin: 0,
      u_ang: 0,
      u_lat: 0,
      ttl_ms: 150,
    });

    // FED1 head writes map to gimbal_look with decoded pitch_deg.
    await supervisor.setHeadDegrees(75);
    const gimbalFrame = createdSocket!.parsedSent().at(-1);
    assert.equal(gimbalFrame?.type, "express");
    assert.equal(gimbalFrame?.op, "gimbal_look");
    assert.ok(Math.abs(Number(gimbalFrame?.pitch_deg) - 75) <= 0.3);

    await supervisor.disconnect();
  });

  it("translates X5 hello/state/BodyEvent into FED8 battery and FED9 cliff/undock notifications for BodySupervisor & attachBodyHazardGuard", async () => {
    let createdSocket: MockX5WebSocket | null = null;
    const rawNotifications: Array<{ uuid: string; hex: string }> = [];
    const stops: string[] = [];

    const transport = new X5WsTransport({
      host: "127.0.0.1",
      port: 18095,
      webSocketFactory: (url, opts) => {
        createdSocket = new MockX5WebSocket(url, opts);
        return createdSocket;
      },
    });

    const supervisor = new BodySupervisor(transport, {
      onRawNotification: (uuid, hex) => rawNotifications.push({ uuid, hex }),
      onStop: (req) => stops.push(req.reason),
    });

    await supervisor.connect();
    assert.ok(createdSocket !== null);

    // 1. Server hello updates FED8 battery.
    createdSocket!.pushServerJson({
      type: "hello",
      protocol: "ebc/1",
      calibrated: true,
      deadzone: 0,
      capabilities: { chassis_type: "mecanum", can_spin_in_place: true },
      state: {
        active_mode: "COMPANION_INTERACT",
        guard_state: "NORMAL",
        battery_pct: 78,
        estop: false,
        cliff_blocking: false,
      },
    });
    const power = await supervisor.readPowerStatus();
    assert.deepEqual(power, { batteryPercent: 78, externalPower: false });

    // 2. VITALS_LOW_BATTERY updates FED8 and notifies power subscribers.
    const powerEvents: number[] = [];
    await transport.startNotifications("power", (ev) => {
      powerEvents.push(parsePowerStatus(ev.bytes).batteryPercent);
    });
    createdSocket!.pushServerJson({
      type: "event",
      event: "VITALS_LOW_BATTERY",
      data: { battery_pct: 14, latched: true },
    });
    assert.equal(powerEvents.at(-1), 14);
    assert.equal((await supervisor.readPowerStatus()).batteryPercent, 14);

    // 3. SOMATIC_OBSTACLE_STOP translates to FED9 cliff trigger packet (0100000101) for attachBodyHazardGuard.
    createdSocket!.pushServerJson({
      type: "event",
      event: "SOMATIC_OBSTACLE_STOP",
      data: { blocker: "cliff_bumper", near_obstacle_m: 0.18 },
    });
    assert.ok(
      rawNotifications.some(
        (n) => n.uuid === INTERNAL_CHARACTERISTICS.dockNotify && n.hex === X5_CLIFF_TRIGGERED_HEX,
      ),
    );

    // 4. SOMATIC_LIFTED translates to FED9 undock ("06") and immediately revokes active lease + stops supervisor.
    const lease = await supervisor.acquireLease({
      holder: "test_doa",
      primitive: "turn_left",
      durationMs: 1000,
    });
    assert.equal(supervisor.getActiveLease()?.lease_id, lease.lease_id);

    createdSocket!.pushServerJson({
      type: "event",
      event: "SOMATIC_LIFTED",
      data: { trigger_bits: 1, guard_state: "HOLD" },
    });
    assert.equal(supervisor.getIsDocked(), false);
    assert.equal(supervisor.getActiveLease(), null);
    assert.ok(stops.includes("undocked"));

    // 5. SOMATIC_RECOVERED clears cliff (0101010101) and restores docked ("05") -> ready.
    createdSocket!.pushServerJson({
      type: "event",
      event: "SOMATIC_RECOVERED",
      data: { prev_guard_state: "HOLD" },
    });
    assert.ok(
      rawNotifications.some(
        (n) => n.uuid === INTERNAL_CHARACTERISTICS.dockNotify && n.hex === X5_CLIFF_CLEAR_HEX,
      ),
    );
    assert.equal(supervisor.getIsDocked(), true);
    assert.equal(supervisor.getState(), "ready");

    // 6. Unexpected WS drop transitions BodySupervisor to disconnected.
    createdSocket!.simulateUnexpectedDrop();
    assert.equal(supervisor.getState(), "disconnected");
  });
});
