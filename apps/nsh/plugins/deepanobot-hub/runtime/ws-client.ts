// Dual-lane `deepano.ws/1` WebSocket client tailored for NSH 0.9.0 QuickJS runtime limits:
// - Explicit 4000 ms Promise.race connect timeout (NSH connect_async has no timeout)
// - Non-blocking `read()` loop decoupled from handlers via a bounded dispatch queue
// - 8 s application-level `sys.ping` keepalive (NSH swallows RFC Pong)
// - 12 Hz (83 ms) teleop keepalive timer to stay well inside Hub 350 ms dead-man switch
// - Tolerates close code 1005 (NSH strips close codes) and stops only on explicit 4401/4403

import type {
  EffectScope,
  PluginNetworkCapability,
  PluginWebSocketConnection,
} from "../../../runtime/plugins/contracts.js";
import { normalizeSha256Hex, withWsLane, type HubConnectionState } from "../contracts.js";
import { computeWsHandshakeProof } from "./hmac.js";

export const DEFAULT_CONNECT_TIMEOUT_MS = 4_000;
export const DEFAULT_TELEOP_KEEPALIVE_MS = 83; // ~12 Hz
export const DEFAULT_APP_PING_MS = 8_000;
export const DEFAULT_BULK_IDLE_MS = 8_000;
export const DEFAULT_COMMIT_RPC_TIMEOUT_MS = 105_000;
const MAX_DISPATCH_QUEUE = 128;

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface PendingPairAuth {
  readonly scheme: "auto" | "pair-code-v1" | "claim-code-v1";
  readonly code: string;
  readonly joinPin?: string;
  readonly deviceName?: string;
}

export interface DeepanoHubWsClientOptions {
  readonly scope: EffectScope;
  readonly network: PluginNetworkCapability;
  readonly deviceId: string;
  readonly connectTimeoutMs?: number;
  readonly teleopKeepaliveMs?: number;
  readonly appPingMs?: number;
  readonly bulkIdleMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly reconnectBaseMs?: number;
  readonly onConnectionChange: (state: HubConnectionState, meta?: { url?: string | null; error?: string | null; rttMs?: number | null }) => void;
  readonly onBulkChange: (connected: boolean) => void;
  readonly onWelcome: (msg: Record<string, unknown>) => void;
  readonly onEvent: (topic: string, data: Record<string, unknown>, raw: Record<string, unknown>) => void;
  readonly onTlsPeerSha256?: (sha256: string) => void;
}

function connectWithTimeout(
  network: PluginNetworkCapability,
  url: string,
  timeoutMs: number,
  tlsPinnedSha256?: string,
): Promise<PluginWebSocketConnection> {
  return new Promise<PluginWebSocketConnection>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`WS connect timeout (${timeoutMs}ms): ${url}`));
      }
    }, timeoutMs);
    const isWss = url.toLowerCase().startsWith("wss://");
    const wsOpts = isWss
      ? {
          ...(tlsPinnedSha256 ? { tlsPinnedSha256 } : {}),
          tlsTofu: !tlsPinnedSha256,
        }
      : undefined;
    network
      .connectWebSocket(url, wsOpts)
      .then((conn) => {
        if (settled) {
          void conn.close(1000, "late_connect").catch(() => {});
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(conn);
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
  });
}

function decodeWsChunk(chunk: string | Uint8Array): string {
  if (typeof chunk === "string") return chunk;
  return new TextDecoder().decode(chunk);
}

export class DeepanoHubWsClient {
  private readonly connectTimeoutMs: number;
  private readonly teleopKeepaliveMs: number;
  private readonly appPingMs: number;
  private readonly bulkIdleMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly reconnectBaseMs: number;

  private deviceId: string;
  private candidateUrls: string[] = [];
  private candidateIdx = 0;
  private token = "";
  private tlsPinnedSha256: string | undefined;
  private pendingPairAuth: PendingPairAuth | null = null;
  private activeUrl: string | null = null;
  private foreground = true;
  private stopped = true;
  private attempt = 0;
  private generation = 0;

  private ctrlWs: PluginWebSocketConnection | null = null;
  private ctrlAuthed = false;
  private bulkWs: PluginWebSocketConnection | null = null;
  private bulkAuthed = false;
  private bulkConnecting: Promise<PluginWebSocketConnection> | null = null;
  private bulkIdleTimer: ReturnType<typeof setTimeout> | null = null;

  private epoch: string | null = null;
  private scopedClientId: string | null = null;
  private lastSeq = 0;
  private seqCounter = 0;
  private streamSeq = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private missedPings = 0;

  private teleopTimer: ReturnType<typeof setInterval> | null = null;
  private teleopVec: { target?: string; uLin: number; uAng: number; op: "robot.teleop" | "robot.drive" } | null = null;

  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly dispatchQueue: Array<{ lane: "ctrl" | "bulk"; text: string }> = [];
  private dispatchScheduled = false;

  constructor(private readonly opts: DeepanoHubWsClientOptions) {
    this.deviceId = opts.deviceId;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.teleopKeepaliveMs = opts.teleopKeepaliveMs ?? DEFAULT_TELEOP_KEEPALIVE_MS;
    this.appPingMs = opts.appPingMs ?? DEFAULT_APP_PING_MS;
    this.bulkIdleMs = opts.bulkIdleMs ?? DEFAULT_BULK_IDLE_MS;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 5_000;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 300;

    opts.scope.onDispose(() => {
      void this.stop();
    });
  }

  public getEpoch(): string | null {
    return this.epoch;
  }

  public getScopedClientId(): string | null {
    return this.scopedClientId;
  }

  public isTeleopActive(): boolean {
    return this.teleopTimer !== null;
  }

  public getLastSeq(): number {
    return this.lastSeq;
  }

  public isCtrlConnected(): boolean {
    return this.ctrlWs !== null && this.ctrlAuthed;
  }

  public isBulkConnected(): boolean {
    return this.bulkWs !== null && this.bulkAuthed;
  }

  public setToken(token: string): void {
    this.token = token.trim();
  }

  public setDeviceId(deviceId: string): void {
    const clean = deviceId.trim();
    if (clean) this.deviceId = clean;
  }

  public setTlsPinnedSha256(sha256: string | undefined): void {
    this.tlsPinnedSha256 = normalizeSha256Hex(sha256);
  }

  public configure(
    candidateUrls: readonly string[],
    token: string,
    resetSession = true,
    opts?: {
      readonly tlsPinnedSha256?: string;
      readonly pendingPairAuth?: PendingPairAuth | null;
      readonly deviceId?: string;
    },
  ): void {
    this.candidateUrls = [...candidateUrls];
    this.candidateIdx = 0;
    this.token = token.trim();
    if (opts?.deviceId?.trim()) this.deviceId = opts.deviceId.trim();
    this.tlsPinnedSha256 = normalizeSha256Hex(opts?.tlsPinnedSha256);
    this.pendingPairAuth = opts?.pendingPairAuth ?? null;
    if (resetSession) {
      this.epoch = null;
      this.scopedClientId = null;
      this.lastSeq = 0;
      this.activeUrl = null;
    }
  }

  public start(): void {
    if (this.candidateUrls.length === 0) {
      this.opts.onConnectionChange("unpaired", { url: null, error: null });
      return;
    }
    this.stopped = false;
    this.attempt = 0;
    if (this.foreground) {
      this.scheduleConnect(0);
    } else {
      this.opts.onConnectionChange("backgrounded", { url: this.activeUrl, error: null });
    }
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.generation += 1;
    this.stopTeleop(true);
    this.clearTimers();
    this.rejectAllRpcs("WS client stopped");
    await Promise.all([this.closeCtrl(1000, "stop"), this.closeBulk(1000, "stop")]);
    this.opts.onConnectionChange(this.candidateUrls.length ? "disconnected" : "unpaired", {
      url: null,
      error: null,
      rttMs: null,
    });
  }

  public async setForeground(active: boolean): Promise<void> {
    if (this.foreground === active) return;
    this.foreground = active;
    if (!active) {
      this.stopTeleop(true);
      this.generation += 1;
      this.clearTimers();
      await Promise.all([this.closeBulk(1000, "background"), this.closeCtrl(1000, "background")]);
      if (!this.stopped) {
        this.opts.onConnectionChange("backgrounded", { url: null, error: null, rttMs: null });
      }
    } else if (!this.stopped && this.candidateUrls.length > 0) {
      this.attempt = 0;
      this.scheduleConnect(0);
    }
  }

  /** Fire-and-forget ESTOP bypassing RPC queue wait for < 20 ms reflex delivery. */
  public triggerEstopFast(target?: string, reason = "voice_reflex"): boolean {
    this.stopTeleop(false);
    const ws = this.ctrlAuthed ? this.ctrlWs : this.bulkAuthed ? this.bulkWs : null;
    if (!ws) return false;
    const frame = JSON.stringify({
      v: "1.0",
      type: "rpc.req",
      id: `estop-${++this.seqCounter}`,
      op: "robot.estop",
      ...(target ? { target } : {}),
      params: { reason },
    });
    void ws.write(frame).catch(() => {});
    return true;
  }

  /** Set held normalized teleop vector (`[-1, 1]`); maintains ~12 Hz keepalive until released. */
  public setTeleopVector(
    uLin: number,
    uAng: number,
    opts: { target?: string; op?: "robot.teleop" | "robot.drive"; forceTakeover?: boolean } = {},
  ): void {
    const lin = Math.max(-1, Math.min(1, Number.isFinite(uLin) ? uLin : 0));
    const ang = Math.max(-1, Math.min(1, Number.isFinite(uAng) ? uAng : 0));
    if (Math.abs(lin) < 1e-4 && Math.abs(ang) < 1e-4) {
      this.stopTeleop(true, opts.target, opts.op);
      return;
    }
    this.teleopVec = { target: opts.target, uLin: lin, uAng: ang, op: opts.op ?? "robot.teleop" };
    this.sendStreamFrame(this.teleopVec.op, lin, ang, this.teleopVec.target, 250, opts.forceTakeover);
    if (!this.teleopTimer) {
      this.teleopTimer = setInterval(() => {
        if (!this.teleopVec || !this.ctrlAuthed) {
          this.stopTeleop(false);
          return;
        }
        this.sendStreamFrame(this.teleopVec.op, this.teleopVec.uLin, this.teleopVec.uAng, this.teleopVec.target);
      }, this.teleopKeepaliveMs);
    }
  }

  public stopTeleop(sendZero = true, target?: string, op?: "robot.teleop" | "robot.drive"): void {
    const prev = this.teleopVec;
    this.teleopVec = null;
    if (this.teleopTimer) {
      clearInterval(this.teleopTimer);
      this.teleopTimer = null;
    }
    if (sendZero && prev) {
      this.sendStreamFrame(op ?? prev.op, 0, 0, target ?? prev.target, 100);
    }
  }

  public sendDrivePulse(
    uLin: number,
    uAng: number,
    opts: { target?: string; ttlMs?: number } = {},
  ): boolean {
    if (!this.ctrlWs || !this.ctrlAuthed) return false;
    const lin = Math.max(-1, Math.min(1, Number.isFinite(uLin) ? uLin : 0));
    const ang = Math.max(-1, Math.min(1, Number.isFinite(uAng) ? uAng : 0));
    this.sendStreamFrame("robot.drive", lin, ang, opts.target, opts.ttlMs ?? 220);
    return true;
  }

  private sendStreamFrame(
    op: "robot.teleop" | "robot.drive",
    uLin: number,
    uAng: number,
    target?: string,
    ttlMs = 250,
    forceTakeover?: boolean,
  ): void {
    if (!this.ctrlWs || !this.ctrlAuthed) return;
    this.streamSeq = (this.streamSeq + 1) >>> 0;
    const frame = JSON.stringify({
      v: "1.0",
      type: "stream",
      op,
      seq: this.streamSeq,
      mono_ms: Math.round(Date.now()),
      ttl_ms: ttlMs,
      ...(target ? { target } : {}),
      data: {
        mode: "norm",
        u_lin: uLin,
        u_ang: uAng,
        u_lat: 0,
        ...(typeof forceTakeover === "boolean" ? { force_takeover: forceTakeover } : {}),
      },
    });
    void this.ctrlWs.write(frame).catch(() => {});
  }

  public async rpc<T = Record<string, unknown>>(
    op: string,
    params: Record<string, unknown> = {},
    opts: { lane?: "ctrl" | "bulk"; target?: string; idempotencyKey?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    const lane = opts.lane ?? "ctrl";
    let ws: PluginWebSocketConnection | null = null;
    if (lane === "bulk") {
      ws = await this.ensureBulk();
    } else if (this.ctrlWs && this.ctrlAuthed) {
      ws = this.ctrlWs;
    } else {
      throw new Error("Hub ctrl WS not connected");
    }
    const id = `r-${++this.seqCounter}`;
    const isHeavyDbOp =
      op === "slam.expansion.commit" ||
      op === "slam.expansion.abort" ||
      op === "slam.expansion.seal" ||
      op === "slam.draft.dispose" ||
      op === "robot.map_mode" ||
      op === "slam.maps.switch" ||
      op === "slam.maps.rollback" ||
      op === "slam.maps.delete" ||
      op === "slam.maps.reset_active" ||
      op === "slam.mode";
    const defaultTimeoutMs = isHeavyDbOp
      ? Math.max(this.rpcTimeoutMs, DEFAULT_COMMIT_RPC_TIMEOUT_MS)
      : this.rpcTimeoutMs;
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
    const frame = JSON.stringify({
      v: "1.0",
      type: "rpc.req",
      id,
      op,
      ...(opts.target ? { target: opts.target } : {}),
      ...(opts.idempotencyKey ? { idempotency_key: opts.idempotencyKey } : {}),
      params,
    });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`RPC ${op} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingRpcs.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      ws!.write(frame).catch((err) => {
        const p = this.pendingRpcs.get(id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingRpcs.delete(id);
          p.reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  private scheduleConnect(delayMs: number): void {
    if (this.stopped || !this.foreground) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectCtrl();
    }, delayMs);
  }

  private async connectCtrl(): Promise<void> {
    if (this.stopped || !this.foreground || this.candidateUrls.length === 0) return;
    const gen = ++this.generation;
    await this.closeCtrl(1000, "reconnect");
    this.opts.onConnectionChange(this.attempt === 0 ? "connecting" : "reconnecting", {
      url: null,
      error: null,
    });

    let lastErr = "Unable to connect";
    for (let tried = 0; tried < this.candidateUrls.length; tried += 1) {
      if (this.stopped || !this.foreground || gen !== this.generation) return;
      const baseUrl = this.candidateUrls[(this.candidateIdx + tried) % this.candidateUrls.length]!;
      const laneUrl = withWsLane(baseUrl, "ctrl");
      let conn: PluginWebSocketConnection | null = null;
      let promoted = false;
      const handshakeState = { sentPairAuth: false };
      try {
        conn = await connectWithTimeout(this.opts.network, laneUrl, this.connectTimeoutMs, this.tlsPinnedSha256);
        if (this.stopped || !this.foreground || gen !== this.generation) {
          void conn.close(1000, "stale").catch(() => {});
          return;
        }
        const welcome = await this.performHandshake(conn, "ctrl", this.pendingPairAuth === null, handshakeState);
        if (this.stopped || !this.foreground || gen !== this.generation) {
          void conn.close(1000, "stale").catch(() => {});
          return;
        }
        if (laneUrl.toLowerCase().startsWith("wss://")) {
          const transportPin = normalizeSha256Hex(conn.tlsPeerSha256);
          const welcomePin = normalizeSha256Hex(
            typeof welcome.cert_sha256 === "string" ? welcome.cert_sha256 : undefined,
          );
          if (transportPin && welcomePin && transportPin !== welcomePin) {
            throw new Error("ERR_TLS_PIN_MISMATCH: welcome cert_sha256 differs from TLS peer certificate");
          }
          if (!this.tlsPinnedSha256 && transportPin) {
            this.tlsPinnedSha256 = transportPin;
            this.opts.onTlsPeerSha256?.(transportPin);
          }
        }
        if (typeof welcome.issued_token === "string" && welcome.issued_token.trim()) {
          this.token = welcome.issued_token.trim();
          this.pendingPairAuth = null;
        }
        this.candidateIdx = (this.candidateIdx + tried) % this.candidateUrls.length;
        this.activeUrl = baseUrl;
        this.ctrlWs = conn;
        this.ctrlAuthed = true;
        promoted = true;
        if (typeof welcome.scoped_client_id === "string") {
          this.scopedClientId = welcome.scoped_client_id;
        }
        if (typeof welcome.epoch === "string") this.epoch = welcome.epoch;
        if (typeof welcome.last_seq === "number" && Number.isFinite(welcome.last_seq)) {
          this.lastSeq = welcome.last_seq;
        }
        this.opts.onConnectionChange("connected", { url: baseUrl, error: null });
        this.opts.onWelcome(welcome);
        this.startCtrlTimers(gen);
        void this.pumpReadLoop(conn, "ctrl", gen);
        return;
      } catch (err) {
        if (conn && !promoted) {
          void conn.close(1000, "handshake_failed").catch(() => {});
        }
        lastErr = err instanceof Error ? err.message : String(err);
        if (
          handshakeState.sentPairAuth ||
          lastErr.includes("join_pin_required") ||
          lastErr.includes("4401") ||
          lastErr.includes("4403") ||
          lastErr.includes("ERR_TLS_PIN_MISMATCH")
        ) {
          this.pendingPairAuth = null;
          this.stopped = true;
          this.opts.onConnectionChange("error", { url: null, error: lastErr });
          return;
        }
      }
    }

    if (this.stopped || !this.foreground || gen !== this.generation) return;
    this.candidateIdx = (this.candidateIdx + 1) % this.candidateUrls.length;
    const base = Math.min(10_000, this.reconnectBaseMs * Math.pow(1.6, this.attempt));
    const jitter = Math.round(base * (0.75 + Math.random() * 0.5));
    this.attempt += 1;
    this.opts.onConnectionChange("reconnecting", { url: null, error: lastErr, rttMs: null });
    this.scheduleConnect(jitter);
  }

  private async ensureBulk(): Promise<PluginWebSocketConnection> {
    if (this.bulkWs && this.bulkAuthed) {
      this.touchBulkIdle();
      return this.bulkWs;
    }
    if (this.bulkConnecting) return this.bulkConnecting;
    if (!this.activeUrl || !this.ctrlAuthed) {
      throw new Error("Hub ctrl WS must be connected before opening bulk lane");
    }
    const laneUrl = withWsLane(this.activeUrl, "bulk");
    const gen = this.generation;
    this.bulkConnecting = (async () => {
      const conn = await connectWithTimeout(this.opts.network, laneUrl, this.connectTimeoutMs, this.tlsPinnedSha256);
      try {
        await this.performHandshake(conn, "bulk", false);
      } catch (err) {
        void conn.close(1000, "handshake_failed").catch(() => {});
        throw err;
      }
      if (this.stopped || !this.foreground || gen !== this.generation) {
        void conn.close(1000, "stale").catch(() => {});
        throw new Error("Bulk connection superseded");
      }
      this.bulkWs = conn;
      this.bulkAuthed = true;
      this.opts.onBulkChange(true);
      this.touchBulkIdle();
      void this.pumpReadLoop(conn, "bulk", gen);
      return conn;
    })();
    try {
      return await this.bulkConnecting;
    } finally {
      this.bulkConnecting = null;
    }
  }

  private touchBulkIdle(): void {
    if (this.bulkIdleTimer) clearTimeout(this.bulkIdleTimer);
    this.bulkIdleTimer = setTimeout(() => {
      this.bulkIdleTimer = null;
      void this.closeBulk(1000, "idle");
    }, this.bulkIdleMs);
  }

  private async performHandshake(
    conn: PluginWebSocketConnection,
    lane: "ctrl" | "bulk",
    allowResume: boolean,
    handshakeState?: { sentPairAuth: boolean },
  ): Promise<Record<string, unknown>> {
    const readWithTimeout = async (label: string) => {
      const chunk = await new Promise<string | Uint8Array | null>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Handshake ${label} timeout`)), this.connectTimeoutMs);
        conn.read().then(
          (v) => { clearTimeout(t); resolve(v); },
          (e) => { clearTimeout(t); reject(e instanceof Error ? e : new Error(String(e))); },
        );
      });
      if (chunk === null) {
        const code = conn.closeCode ?? 1005;
        throw new Error(`WS closed during ${label}: ${code} ${conn.closeReason ?? ""}`.trim());
      }
      return JSON.parse(decodeWsChunk(chunk)) as Record<string, unknown>;
    };

    const challenge = await readWithTimeout("challenge");
    if (challenge.type !== "challenge") {
      throw new Error(`Expected challenge frame, got ${String(challenge.type)}`);
    }
    const protoRange = "1.x";
    const hello: Record<string, unknown> = {
      v: "1.0",
      type: "hello",
      id: `h-${++this.seqCounter}`,
      proto_range: protoRange,
      device_id: this.deviceId,
      client_kind: "mobile",
      lane,
      capabilities: [],
      ...(lane === "bulk" ? { subscribe: ["slam.status", "slam.new_area_proposed"] } : {}),
      ...(allowResume && this.epoch && this.lastSeq > 0
        ? { resume: { epoch: this.epoch, last_seq: this.lastSeq } }
        : {}),
    };
    if (challenge.auth_required) {
      if (lane === "ctrl" && this.pendingPairAuth) {
        const pair = this.pendingPairAuth;
        this.pendingPairAuth = null;
        const resolvedScheme =
          pair.scheme === "auto"
            ? challenge.claimed === false
              ? "claim-code-v1"
              : "pair-code-v1"
            : pair.scheme;
        if (resolvedScheme === "claim-code-v1" && !/^\d{8}$/.test(pair.joinPin ?? "")) {
          throw new Error("join_pin_required");
        }
        if (handshakeState) handshakeState.sentPairAuth = true;
        hello.auth = {
          scheme: resolvedScheme,
          code: pair.code,
          ...(resolvedScheme === "claim-code-v1" && pair.joinPin ? { join_pin: pair.joinPin } : {}),
          ...(pair.deviceName ? { device_name: pair.deviceName.slice(0, 64) } : {}),
        };
      } else {
        const nonce = typeof challenge.nonce === "string" ? challenge.nonce : "";
        hello.auth = {
          scheme: "hmac-sha256-v1",
          proof: computeWsHandshakeProof(this.token, nonce, this.deviceId, lane, protoRange),
        };
      }
    }
    await conn.write(JSON.stringify(hello));
    const welcome = await readWithTimeout("welcome");
    if (welcome.type !== "welcome") {
      throw new Error(`Expected welcome frame, got ${String(welcome.type)}`);
    }
    return welcome;
  }

  /**
   * Non-blocking read loop: immediately enqueue raw frames and call `read()` again without awaiting
   * JS handlers, avoiding QuickJS -> tokio::select! backpressure stalls in NSH 0.9.0.
   */
  private async pumpReadLoop(conn: PluginWebSocketConnection, lane: "ctrl" | "bulk", gen: number): Promise<void> {
    try {
      while (true) {
        const chunk = await conn.read();
        if (chunk === null) break;
        const text = decodeWsChunk(chunk);
        if (this.dispatchQueue.length >= MAX_DISPATCH_QUEUE) {
          this.dispatchQueue.shift();
        }
        this.dispatchQueue.push({ lane, text });
        this.scheduleDispatch();
      }
    } catch {
      // treat as disconnect below
    }
    const closeCode = conn.closeCode ?? 1005;
    if (lane === "bulk") {
      if (this.bulkWs === conn) {
        this.bulkWs = null;
        this.bulkAuthed = false;
        this.opts.onBulkChange(false);
      }
      return;
    }
    if (this.ctrlWs !== conn || gen !== this.generation) return;
    this.ctrlWs = null;
    this.ctrlAuthed = false;
    this.stopTeleop(false);
    this.clearTimers();
    await this.closeBulk(1000, "ctrl_closed");
    if (this.stopped || !this.foreground) return;
    if (closeCode === 4401 || closeCode === 4403) {
      this.stopped = true;
      this.opts.onConnectionChange("error", { url: null, error: `Auth rejected (${closeCode})`, rttMs: null });
      return;
    }
    if (closeCode === 4409) {
      this.epoch = null;
      this.lastSeq = 0;
    }
    const base = Math.min(15_000, this.reconnectBaseMs * Math.pow(1.6, this.attempt));
    const jitter = Math.round(base * (0.8 + Math.random() * 0.4));
    this.attempt += 1;
    // Close code 1005 is expected on NSH 0.9.0 when close codes are stripped; reconnect silently without error banner.
    this.opts.onConnectionChange("reconnecting", {
      url: null,
      error: closeCode === 1005 || closeCode === 1000 ? null : `Disconnected (${closeCode})`,
      rttMs: null,
    });
    this.scheduleConnect(jitter);
  }

  private scheduleDispatch(): void {
    if (this.dispatchScheduled) return;
    this.dispatchScheduled = true;
    queueMicrotask(() => {
      this.dispatchScheduled = false;
      while (this.dispatchQueue.length > 0) {
        const item = this.dispatchQueue.shift()!;
        if (item.lane === "bulk") this.touchBulkIdle();
        this.handleDecodedFrame(item.text);
      }
    });
  }

  private handleDecodedFrame(text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(msg.type ?? "");
    if (type === "rpc.res" && typeof msg.id === "string") {
      const pending = this.pendingRpcs.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(msg.id);
      if (msg.ok === true) {
        pending.resolve(msg.data ?? {});
      } else {
        const errObj = (msg.error as Record<string, unknown> | undefined) ?? {};
        const code = String(errObj.code ?? "RPC_ERROR");
        const reason = String(errObj.message ?? errObj.reason ?? "RPC failed");
        pending.reject(new Error(`[${code}] ${reason}`));
      }
      return;
    }
    if (type === "evt" && typeof msg.topic === "string") {
      if (typeof msg.epoch === "string") this.epoch = msg.epoch;
      if (typeof msg.seq === "number" && msg.seq > this.lastSeq) this.lastSeq = msg.seq;
      const data =
        msg.data && typeof msg.data === "object" && !Array.isArray(msg.data)
          ? (msg.data as Record<string, unknown>)
          : {};
      this.opts.onEvent(msg.topic, data, msg);
    }
  }

  private startCtrlTimers(gen: number): void {
    this.clearTimers();
    this.missedPings = 0;
    this.stableTimer = setTimeout(() => {
      if (gen === this.generation && this.ctrlAuthed) this.attempt = 0;
      this.stableTimer = null;
    }, 3_000);
    this.pingTimer = setInterval(() => {
      if (gen !== this.generation || !this.ctrlAuthed) return;
      const t0 = Date.now();
      this.rpc("sys.ping", {}, { lane: "ctrl", timeoutMs: 3_000 })
        .then(() => {
          this.missedPings = 0;
          if (gen === this.generation && this.ctrlAuthed) {
            this.opts.onConnectionChange("connected", { url: this.activeUrl, rttMs: Date.now() - t0 });
          }
        })
        .catch(() => {
          this.missedPings += 1;
          if (gen === this.generation && this.missedPings >= 2) {
            void this.closeCtrl(1000, "ping_timeout");
          }
        });
    }, this.appPingMs);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.stableTimer) { clearTimeout(this.stableTimer); this.stableTimer = null; }
    if (this.bulkIdleTimer) { clearTimeout(this.bulkIdleTimer); this.bulkIdleTimer = null; }
  }

  private rejectAllRpcs(reason: string): void {
    for (const [id, p] of this.pendingRpcs) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pendingRpcs.delete(id);
    }
  }

  private async closeCtrl(code: number, reason: string): Promise<void> {
    const ws = this.ctrlWs;
    this.ctrlWs = null;
    this.ctrlAuthed = false;
    if (ws) {
      await ws.close(code, reason).catch(() => {});
    }
  }

  private async closeBulk(code: number, reason: string): Promise<void> {
    if (this.bulkIdleTimer) { clearTimeout(this.bulkIdleTimer); this.bulkIdleTimer = null; }
    const ws = this.bulkWs;
    this.bulkWs = null;
    this.bulkAuthed = false;
    this.opts.onBulkChange(false);
    if (ws) {
      await ws.close(code, reason).catch(() => {});
    }
  }
}
