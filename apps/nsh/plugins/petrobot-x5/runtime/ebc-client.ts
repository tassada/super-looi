import type {
  EffectScope,
  PluginFailure,
  PluginNetworkCapability,
  PluginWebSocketConnection,
} from "../../../runtime/plugins/contracts.js";
import type {
  EbcBodyEvent,
  EbcCapabilities,
  EbcState,
  PetRobotX5ConnectionState,
} from "../contracts.js";

const RECONNECT_BACKOFF_MS = [1_500, 3_000, 6_000, 12_000, 20_000] as const;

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
): Record<string, string> {
  const headers: Record<string, string> = {};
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

export class EbcClient {
  private readonly fetchFn: EbcFetchFn;
  private readonly reconnectDelaysMs: readonly number[];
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
      readonly onCapabilities: (capabilities: EbcCapabilities) => void;
      readonly onState: (state: EbcState) => void;
      readonly onBodyEvent: (event: EbcBodyEvent) => void;
      readonly fetchFn?: EbcFetchFn;
      readonly reconnectDelaysMs?: readonly number[];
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
    options.scope.onDispose(() => {
      void this.stop();
    });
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
    return (await this.requestJson("POST", "/api/ebc/v1/intent", payload, signal)) as Record<
      string,
      unknown
    >;
  }

  public async sendExpress(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return (await this.requestJson("POST", "/api/ebc/v1/express", payload, signal)) as Record<
      string,
      unknown
    >;
  }

  public async triggerEstop(signal?: AbortSignal): Promise<Record<string, unknown>> {
    // Low-latency WS fast path in parallel with guaranteed REST fallback.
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

  /** Send a JSON frame over the active EBC-v1 WebSocket (returns false if disconnected). */
  public async sendWsJson(payload: Record<string, unknown>): Promise<boolean> {
    const sock = this.ws;
    if (!sock) return false;
    try {
      await sock.write(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private async requestJson(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const target = this.options.getTarget();
    const url = `${buildEbcHttpBaseUrl(target.host, target.port)}${path}`;
    const headers = buildEbcAuthHeaders(target.apiToken, method === "POST");
    const response = await this.fetchFn(url, {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    let parsed: unknown = {};
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    if (!response.ok) {
      const reason =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error?: unknown }).error)
          : `HTTP ${response.status} from ${path}`;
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
      const headers = buildEbcAuthHeaders(target.apiToken, false);
      const connScope = this.options.scope.fork("ebc-ws");
      this.connScope = connScope;

      let ws: PluginWebSocketConnection | null = null;
      try {
        ws = await this.options.network.connectWebSocket(
          wsUrl,
          Object.keys(headers).length > 0 ? { headers } : undefined,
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

        // Fetch authoritative REST capabilities and state snapshots on connect.
        void this.refreshSnapshots().catch(() => {});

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

    const msgType = String(parsed.type ?? "").trim().toLowerCase();
    if (msgType === "hello") {
      if (parsed.capabilities && typeof parsed.capabilities === "object") {
        this.options.onCapabilities(parsed.capabilities as EbcCapabilities);
      }
      if (parsed.state && typeof parsed.state === "object") {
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
        this.options.onState(stateObj);
      }
      return;
    }
    if (msgType === "event" && typeof parsed.event === "string") {
      this.options.onBodyEvent({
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
