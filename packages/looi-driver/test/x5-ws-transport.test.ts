import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BodySupervisor,
  HEAD_PAYLOADS,
  INTERNAL_CHARACTERISTICS,
  MOVE_PAYLOADS,
  X5_CLIFF_CLEAR_HEX,
  X5_CLIFF_TRIGGERED_HEX,
  X5_DEFAULT_CLIENT_ID,
  X5WsTransport,
  buildX5WsUrl,
  decodeSignedDrivePayload,
  drivePayloadToX5Message,
  headDegreesToPayload,
  headPayloadToDegrees,
  motionToPayload,
  parsePowerStatus,
  type X5CalibrationInfo,
  type X5LeaseConflictInfo,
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
    assert.equal(createdSocket!.options?.headers?.["X-Client-Id"], X5_DEFAULT_CLIENT_ID);
    assert.equal(createdSocket!.options?.headers?.["X-EBC-Token"], "tok-123");
    assert.equal(supervisor.getState(), "ready");
    assert.equal(supervisor.getIsDocked(), true);
    assert.equal(calHints.length, 1);
    assert.equal(calHints[0]!.calibrated, true);
    assert.equal(calHints[0]!.skipBaseCalibration, true);

    // Handshake FEDA/FEF0 must NOT emit WS traffic; WS hello + initial 0000 drive frame are sent once.
    assert.equal(createdSocket!.parsedSent().length, 2);
    assert.deepEqual(createdSocket!.parsedSent()[0], {
      type: "hello",
      client_id: X5_DEFAULT_CLIENT_ID,
    });
    assert.deepEqual(createdSocket!.parsedSent()[1], {
      type: "drive",
      u_lin: 0,
      u_ang: 0,
      u_lat: 0,
      ttl_ms: 150,
      client_id: X5_DEFAULT_CLIENT_ID,
    });

    // Consecutive zero frames are deduplicated.
    await transport.write("drive", MOVE_PAYLOADS.stop);
    await transport.write("drive", MOVE_PAYLOADS.stop);
    assert.equal(createdSocket!.parsedSent().length, 2);

    // Non-zero drive sends frame, then single zero stop sends once, then repeated zero is deduped.
    await transport.write("drive", motionToPayload(64, 127));
    await transport.write("drive", MOVE_PAYLOADS.stop);
    await transport.write("drive", MOVE_PAYLOADS.stop);
    const sent = createdSocket!.parsedSent();
    assert.equal(sent.length, 4);
    assert.deepEqual(sent[2], {
      type: "drive",
      u_lin: 64 / 127,
      u_ang: 1,
      u_lat: 0,
      ttl_ms: 150,
      client_id: X5_DEFAULT_CLIENT_ID,
    });
    assert.deepEqual(sent[3], {
      type: "drive",
      u_lin: 0,
      u_ang: 0,
      u_lat: 0,
      ttl_ms: 150,
      client_id: X5_DEFAULT_CLIENT_ID,
    });

    // FED1 head writes map to gimbal_look with decoded pitch_deg and client_id.
    await supervisor.setHeadDegrees(75);
    const gimbalFrame = createdSocket!.parsedSent().at(-1);
    assert.equal(gimbalFrame?.type, "express");
    assert.equal(gimbalFrame?.op, "gimbal_look");
    assert.equal(gimbalFrame?.client_id, X5_DEFAULT_CLIENT_ID);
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

  it("propagates custom client_id across WS/REST, handles CONTROL_LEASE_HELD/409 + force_takeover, and keeps ESTOP unconditional", async () => {
    let createdSocket: MockX5WebSocket | null = null;
    const conflicts: X5LeaseConflictInfo[] = [];
    const httpCalls: Array<{
      url: string;
      method: string;
      headers?: Record<string, string>;
      body?: Record<string, unknown>;
    }> = [];

    let leaseHolder = "rdk-agent-hub";
    let leaseActive = true;

    const transport = new X5WsTransport({
      host: "192.168.2.37",
      port: 18095,
      clientId: "super-looi-iphone-1",
      webSocketFactory: (url, opts) => {
        createdSocket = new MockX5WebSocket(url, opts);
        return createdSocket;
      },
      fetchFn: async (url, init) => {
        const method = init?.method ?? "GET";
        const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        httpCalls.push({ url, method, headers: init?.headers, body });

        if (url.endsWith("/api/mgmt/v1/lease/acquire")) {
          const reqClient = String(body?.client_id ?? "");
          const forceTakeover = body?.force_takeover === true;
          if (leaseActive && leaseHolder !== reqClient && !forceTakeover) {
            return {
              ok: false,
              status: 409,
              text: async () =>
                JSON.stringify({
                  ok: false,
                  reason_code: "CONTROL_LEASE_HELD",
                  lease: {
                    active: true,
                    holder_client_id: leaseHolder,
                    remaining_sec: 12.5,
                    ttl_sec: 15,
                  },
                }),
            };
          }
          const preempted = leaseActive && leaseHolder !== reqClient;
          leaseHolder = reqClient;
          leaseActive = true;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                reason_code: preempted ? "LEASE_PREEMPTED" : "LEASE_ACQUIRED",
                lease: {
                  active: true,
                  holder_client_id: leaseHolder,
                  remaining_sec: 15,
                  ttl_sec: 15,
                },
              }),
          };
        }

        if (url.endsWith("/api/mgmt/v1/lease/release")) {
          leaseActive = false;
          leaseHolder = "";
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                lease: { active: false, holder_client_id: "", remaining_sec: 0, ttl_sec: 15 },
              }),
          };
        }

        if (url.endsWith("/api/ebc/v1/estop")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ accepted: true, estop: true }),
          };
        }

        return { ok: false, status: 404, text: async () => "{}" };
      },
      onLeaseConflict: (info) => conflicts.push(info),
    });

    await transport.connect();
    assert.ok(createdSocket !== null);
    assert.equal(transport.getClientId(), "super-looi-iphone-1");
    assert.equal(createdSocket!.options?.headers?.["X-Client-Id"], "super-looi-iphone-1");

    // WS hello, express, intent, step_move all include client_id (with bounded step_move).
    transport.sendExpress({ op: "wiggle", intensity: 0.5 });
    transport.sendIntent({ intent: "goto_place", place: "客厅" });
    transport.sendStepMove({ dist_m: 0.9, lateral_m: -0.5, ttl_ms: 9000 });

    const sent = createdSocket!.parsedSent();
    assert.deepEqual(sent[0], { type: "hello", client_id: "super-looi-iphone-1" });
    assert.deepEqual(sent[1], {
      type: "express",
      op: "wiggle",
      intensity: 0.5,
      client_id: "super-looi-iphone-1",
    });
    assert.deepEqual(sent[2], {
      type: "intent",
      intent: "goto_place",
      place: "客厅",
      client_id: "super-looi-iphone-1",
    });
    assert.deepEqual(sent[3], {
      type: "step_move",
      dist_m: 0.5,
      lateral_m: -0.35,
      ttl_ms: 3000,
      client_id: "super-looi-iphone-1",
    });

    // WS CONTROL_LEASE_HELD ack surfaces conflict cleanly without crashing or dropping socket.
    createdSocket!.pushServerJson({
      type: "ack",
      accepted: false,
      reason_code: "CONTROL_LEASE_HELD",
      lease: { active: true, holder_client_id: "rdk-agent-hub", remaining_sec: 11, ttl_sec: 15 },
    });
    assert.equal(transport.isConnected(), true);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.holder_client_id, "rdk-agent-hub");

    // REST acquireLease without force_takeover returns 409 cleanly without throwing.
    const heldRes = await transport.acquireLease();
    assert.equal(heldRes.ok, false);
    assert.equal(heldRes.status, 409);
    assert.equal(heldRes.reason_code, "CONTROL_LEASE_HELD");
    assert.equal(heldRes.lease?.holder_client_id, "rdk-agent-hub");
    assert.equal(httpCalls.at(-1)?.headers?.["X-Client-Id"], "super-looi-iphone-1");

    // ESTOP is ALWAYS unconditional even when lease is held by another client.
    const estopRes = await transport.triggerEstop();
    assert.equal(estopRes.accepted, true);
    assert.ok(createdSocket!.parsedSent().some((m) => m.type === "estop"));
    assert.ok(httpCalls.some((c) => c.url.endsWith("/api/ebc/v1/estop")));

    // Explicit force_takeover: true preempts lease and clears conflict.
    const takeoverRes = await transport.acquireLease({ forceTakeover: true });
    assert.equal(takeoverRes.ok, true);
    assert.equal(takeoverRes.reason_code, "LEASE_PREEMPTED");
    assert.equal(takeoverRes.lease?.holder_client_id, "super-looi-iphone-1");
    assert.equal(transport.getLastLeaseConflict(), null);
    assert.deepEqual(httpCalls.at(-1)?.body, {
      client_id: "super-looi-iphone-1",
      force_takeover: true,
    });

    // Release lease cleanly.
    const releaseRes = await transport.releaseLease();
    assert.equal(releaseRes.ok, true);
    assert.equal(releaseRes.lease?.active, false);

    await transport.disconnect();
  });

  it("routes user_panel joystick to type:teleop (bit0) in VIO_LOST HOLD/RELOC_ONLY while keeping plugins on type:drive (bit4) and locking physical LIFT", async () => {
    let createdSocket: MockX5WebSocket | null = null;
    const transport = new X5WsTransport({
      host: "127.0.0.1",
      port: 18095,
      webSocketFactory: (url, opts) => {
        createdSocket = new MockX5WebSocket(url, opts);
        return createdSocket;
      },
    });
    const supervisor = new BodySupervisor(transport);
    await supervisor.connect();
    assert.ok(createdSocket !== null);

    // 1. VIO_LOST HOLD (trigger_bits=2, teleop_permitted=true) keeps supervisor docked so user joystick works!
    createdSocket!.pushServerJson({
      type: "state",
      data: {
        active_mode: "LIFELONG_EXPLORE_REIMPL",
        guard_state: "HOLD",
        trigger_bits: 2,
        teleop_permitted: true,
        companion_permitted: false,
        estop: false,
      },
    });
    assert.equal(supervisor.getIsDocked(), true);

    const userLease = await supervisor.acquireLease({
      holder: "user_panel",
      primitive: "forward",
      durationMs: 1500,
    });
    await supervisor.setMotion(userLease, 64, -32);
    const teleopMsg = createdSocket!.parsedSent().at(-1);
    assert.equal(teleopMsg?.type, "teleop");
    assert.equal(teleopMsg?.u_lin, 64 / 127);
    assert.equal(teleopMsg?.u_ang, -32 / 127);

    // Server echoing human_preempted=true caused by our own active joystick MUST NOT undock or revoke user_panel lease!
    createdSocket!.pushServerJson({
      type: "state",
      data: {
        active_mode: "MANUAL_MAP",
        guard_state: "HOLD",
        trigger_bits: 2,
        teleop_permitted: true,
        human_preempted: true,
        estop: false,
      },
    });
    assert.equal(supervisor.getIsDocked(), true);
    assert.equal(supervisor.getActiveLease()?.holder, "user_panel");

    await supervisor.stop("user_stop", { immediate: true });
    const teleopStopMsg = createdSocket!.parsedSent().at(-1);
    assert.equal(teleopStopMsg?.type, "teleop");
    assert.equal(teleopStopMsg?.u_lin, 0);
    assert.equal(teleopStopMsg?.u_ang, 0);

    // 2. Plugin servo stays on type:"drive" (bit4 SRC_COMPANION).
    const pluginLease = await supervisor.acquireLease({
      holder: "plugin:vision-person-tracker",
      primitive: "turn_left",
      durationMs: 1000,
    });
    await supervisor.setMotion(pluginLease, 0, 50);
    const driveMsg = createdSocket!.parsedSent().at(-1);
    assert.equal(driveMsg?.type, "drive");
    assert.equal(driveMsg?.u_ang, 50 / 127);

    // 3. Physical LIFT (trigger_bits=1) immediately undocks and revokes active lease.
    createdSocket!.pushServerJson({
      type: "state",
      data: {
        active_mode: "MANUAL_MAP",
        guard_state: "HOLD",
        trigger_bits: 1,
        teleop_permitted: false,
        estop: false,
      },
    });
    assert.equal(supervisor.getIsDocked(), false);
    assert.equal(supervisor.getActiveLease(), null);

    // 4. Landing into RELOC_ONLY (trigger_bits=0, teleop_permitted=true) restores docked so human can steer!
    createdSocket!.pushServerJson({
      type: "state",
      data: {
        active_mode: "MANUAL_MAP",
        guard_state: "RELOC_ONLY",
        trigger_bits: 0,
        teleop_permitted: true,
        estop: false,
      },
    });
    assert.equal(supervisor.getIsDocked(), true);

    await supervisor.disconnect();
  });
});
