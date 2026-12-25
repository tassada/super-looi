import type {
  Dispose,
  PluginContext,
  PluginContextSlice,
  PluginDefinition,
  PluginRuntime,
  PluginStagePresentation,
  PluginStorage,
} from "../../../runtime/plugins/contracts.js";
import {
  buildCandidateWsUrls,
  DEEPANOBOT_HUB_PLUGIN_ID,
  getActiveFloorLabel,
  getActiveRobot,
  isRobotMappingMode,
  isVoiceEstopText,
  normalizeHubEntityKind,
  normalizeHubWsUrl,
  normalizeSha256Hex,
  parseHubFloorplanScene,
  parsePendingDraftFromDsn,
  type DeepanoHubCommand,
  type DeepanoHubState,
  type HubEntityKind,
  type HubHostProfile,
  type HubMapSummary,
  type HubPendingDraftSummary,
  type HubPersonSummary,
  type HubRobotSummary,
  type HubSpeedGear,
  type HubStageMode,
} from "../contracts.js";
import { deepanobotHubManifest } from "../manifest.js";
import { buildDeepanoHubTaskTools } from "./ai-tools.js";
import { attachMirroredFaceTracker, type PersonTrackerServiceLike } from "./face-tracking.js";
import { DeepanoHubWsClient } from "./ws-client.js";

const KEY_DEVICE_ID = "device_id";
const KEY_HOSTS = "hosts_v1";
const KEY_ACTIVE_HOST = "active_host_id";
const KEY_QR_TARGET = "qr_target";

function secretKeyForHost(hostId: string): string {
  return `hub_token_${hostId}`;
}

function makeShortId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  return `${prefix}-${rand}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 28);
}

function presentationFor(mode: HubStageMode): PluginStagePresentation {
  switch (mode) {
    case "S2":
      return { active: true, facePosture: { kind: "full" }, drawerDetent: "peek", capsulePlacement: "top_bar", allowUserSwipeCollapse: true };
    case "S3":
      return { active: true, facePosture: { kind: "floating_top", scale: 0.18, chrome: "frameless" }, drawerDetent: "medium", capsulePlacement: "top_bar", allowUserSwipeCollapse: true };
    case "S4":
      return { active: true, facePosture: { kind: "split_left", widthRatio: 0.36 }, drawerDetent: "closed", capsulePlacement: "top_bar", allowUserSwipeCollapse: true };
    case "S5":
      return { active: true, facePosture: { kind: "floating_top", scale: 0.18, chrome: "frameless" }, drawerDetent: "large", capsulePlacement: "top_bar", allowUserSwipeCollapse: true };
    case "S1":
    default:
      return { active: true, facePosture: { kind: "full" }, drawerDetent: "closed", capsulePlacement: "top_bar", allowUserSwipeCollapse: true };
  }
}

function mapRobotsFromSnapshot(rawList: unknown, activeId: string | null): HubRobotSummary[] {
  if (!Array.isArray(rawList)) return [];
  const out: HubRobotSummary[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = String(r.id ?? "");
    if (!id) continue;
    const st = (r.state && typeof r.state === "object" ? (r.state as Record<string, unknown>) : {}) as Record<string, unknown>;
    out.push({
      id,
      name: String(r.name ?? id),
      connected: Boolean(r.connected),
      activeMode: String(st.active_mode ?? "IDLE"),
      guardState: String(st.guard_state ?? "NORMAL"),
      batteryPct: typeof st.battery_pct === "number" ? Math.round(st.battery_pct) : null,
      estop: Boolean(st.estop),
      companionPermitted: st.companion_permitted !== false,
      isActive: Boolean(r.is_active) || id === activeId,
      personLocked: Boolean(st.person_locked),
      activeTargetId: typeof st.person_id === "string" ? st.person_id : "",
      activeTargetName: typeof st.person_name === "string" ? st.person_name : "",
      activeTargetKind: normalizeHubEntityKind(st.active_target_kind),
      followTrackState: typeof st.follow_track_state === "string" ? st.follow_track_state : "",
      activeTrackingSource: typeof st.active_tracking_source === "string" ? st.active_tracking_source : "",
      followBackend: typeof st.follow_backend === "string" ? st.follow_backend : "",
    });
  }
  return out;
}

export function readInitialState(storage: PluginStorage): DeepanoHubState {
  let deviceId = storage.get<string>(KEY_DEVICE_ID);
  if (!deviceId || !/^[a-zA-Z0-9_-]{1,32}$/.test(deviceId)) {
    deviceId = makeShortId("mob");
    storage.set(KEY_DEVICE_ID, deviceId);
  }
  const hosts = storage.get<HubHostProfile[]>(KEY_HOSTS);
  const cleanHosts = Array.isArray(hosts) ? hosts.filter((h) => h && typeof h.id === "string" && typeof h.primaryWsUrl === "string") : [];
  const savedActive = storage.get<string>(KEY_ACTIVE_HOST);
  const activeHostId = cleanHosts.some((h) => h.id === savedActive) ? savedActive! : cleanHosts[0]?.id ?? null;
  const qrTarget = storage.get<string>(KEY_QR_TARGET) === "cockpit" ? "cockpit" : "home_map";

  return {
    deviceId,
    hosts: cleanHosts,
    activeHostId,
    activeConnectedUrl: null,
    connectionState: activeHostId ? "disconnected" : "unpaired",
    selfRole: null,
    bulkConnected: false,
    rttMs: null,
    lastError: null,
    bleYielded: false,
    visionAvailable: false,
    stageMode: "S1",
    stageActive: false,
    robots: [],
    activeRobotId: null,
    speedGear: "high",
    persons: [],
    maps: [],
    activeMapUid: "",
    totalMapBytes: 0,
    quotaMapBytes: 800_000_000,
    maxMaps: 4,
    expansionActive: false,
    activeTxId: "",
    draftSubmapActive: false,
    draftContinuityBroken: false,
    hasPendingDraft: false,
    pendingDraft: null,
    confirmAbortPending: false,
    pendingProposal: null,
    pendingInterruptConfirm: null,
    mapSnapshot: null,
    qrTarget,
    lastEstopMs: null,
    preemptionNotice: null,
    preemptResetSeq: 0,
    outfitLearnedNotice: null,
  };
}

export interface DeepanoHubPluginOptions {
  readonly connectTimeoutMs?: number;
  readonly teleopKeepaliveMs?: number;
  readonly appPingMs?: number;
  readonly bulkIdleMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly reconnectBaseMs?: number;
  readonly outfitNoticeDurationMs?: number;
}

export class DeepanoHubPlugin implements PluginRuntime<DeepanoHubCommand, unknown> {
  public readonly ws: DeepanoHubWsClient | null;
  private contextSlice?: PluginContextSlice;
  private stageDispose?: Dispose;
  private hubSupportsEntityFollowV1 = false;
  private outfitNoticeTimer?: ReturnType<typeof setTimeout>;
  private readonly outfitNoticeDurationMs: number;
  private announcedPendingDraftId = "";
  private expansionActionInFlight = false;
  private lastObservedDbGen: number | null = null;

  constructor(
    private readonly ctx: PluginContext<DeepanoHubState>,
    opts: DeepanoHubPluginOptions = {},
  ) {
    this.outfitNoticeDurationMs = Math.max(200, opts.outfitNoticeDurationMs ?? 8_000);
    const init = ctx.getState();
    this.ws = ctx.network
      ? new DeepanoHubWsClient({
          scope: ctx.scope,
          network: ctx.network,
          deviceId: init.deviceId,
          connectTimeoutMs: opts.connectTimeoutMs,
          teleopKeepaliveMs: opts.teleopKeepaliveMs,
          appPingMs: opts.appPingMs,
          bulkIdleMs: opts.bulkIdleMs,
          rpcTimeoutMs: opts.rpcTimeoutMs,
          reconnectBaseMs: opts.reconnectBaseMs,
          onConnectionChange: (connectionState, meta) => {
            this.ctx.setState((prev) => ({
              ...prev,
              connectionState,
              ...(meta && "url" in meta ? { activeConnectedUrl: meta.url ?? null } : {}),
              ...(meta && "error" in meta ? { lastError: meta.error ?? null } : {}),
              ...(meta && "rttMs" in meta ? { rttMs: meta.rttMs ?? null } : {}),
            }));
            this.syncContextSlice();
          },
          onBulkChange: (bulkConnected) => {
            this.ctx.setState((prev) => ({ ...prev, bulkConnected }));
          },
          onWelcome: (msg) => {
            const activeId = this.ctx.getState().activeHostId;
            if (activeId && typeof msg.issued_token === "string" && msg.issued_token.trim()) {
              const issued = msg.issued_token.trim();
              this.ctx.secrets?.set(secretKeyForHost(activeId), issued);
              this.ws?.setToken(issued);
            }
            const role = typeof msg.role === "string" ? msg.role : null;
            const caps = Array.isArray(msg.capabilities) ? msg.capabilities.map((c) => String(c)) : [];
            this.hubSupportsEntityFollowV1 = caps.includes("entity_follow_v1");
            this.ctx.setState((prev) => ({ ...prev, selfRole: role }));
            if (msg.snapshot && typeof msg.snapshot === "object") {
              this.applySnapshot(msg.snapshot as Record<string, unknown>);
            }
            void this.hydrateRobotAux();
          },
          onTlsPeerSha256: (sha256) => {
            this.persistActiveHostTlsPin(sha256);
          },
          onEvent: (topic, data) => this.handleHubEvent(topic, data),
        })
      : null;
  }

  public async start(): Promise<void> {
    const bleConnected = Boolean(this.ctx.body?.status().connected);
    this.ctx.setState((prev) => ({ ...prev, bleYielded: bleConnected }));

    this.ctx.body?.subscribeStatus((st) => {
      const yielded = Boolean(st.connected);
      this.ctx.setState((prev) => ({ ...prev, bleYielded: yielded }));
      this.syncContextSlice();
    }, this.ctx.scope);

    this.ctx.services.whenAvailable(
      "vision.person-tracker",
      (svc, depScope) => {
        this.ctx.setState((prev) => ({ ...prev, visionAvailable: true }));
        attachMirroredFaceTracker({
          service: svc as PersonTrackerServiceLike,
          face: this.ctx.face,
          depScope,
          getState: () => this.ctx.getState(),
          ws: this.ws,
        });
        depScope.onDispose(() => {
          this.ctx.setState((prev) => ({ ...prev, visionAvailable: false }));
        });
      },
      this.ctx.scope,
    );

    this.ctx.onAppForegroundChange((active) => {
      void this.ws?.setForeground(active);
    }, this.ctx.scope);

    this.ctx.stage?.onHostExit(() => {
      this.ws?.stopTeleop(true);
      this.releaseStage();
      this.registerResumable();
    }, this.ctx.scope);

    if (this.ctx.ai) {
      this.contextSlice = this.ctx.ai.useContextSlice({ summary: this.buildContextSummary(), priority: 60 }, this.ctx.scope);
      this.ctx.ai.usePersonaOverlay?.(
        {
          mode: "append_rules",
          instructions: "当用户称呼你“小嘀”或“Super XiaoDi”时，你就是家中的小嘀具身机器人伴侣，已通过 DeepanoBot Hub 连接家庭移动底盘与空间地图。",
        },
        this.ctx.scope,
      );
      this.ctx.ai.useContribution?.(
        {
          taskTools: () =>
            buildDeepanoHubTaskTools({
              getState: () => this.ctx.getState(),
              ws: this.ws,
              onUndoOutfitSuccess: (personId) => {
                if (this.ctx.getState().outfitLearnedNotice?.personId === personId) {
                  this.clearOutfitNoticeTimer();
                  this.ctx.setState((prev) => ({ ...prev, outfitLearnedNotice: null }));
                }
                void this.hydrateRobotAux();
              },
            }),
        },
        this.ctx.scope,
      );

      // Fire-and-forget voice ESTOP reflex (< 20 ms, zero LLM round-trip)
      this.ctx.ai.interceptUserTurn((input) => {
        if (!isVoiceEstopText(input.text)) return undefined;
        const st = this.ctx.getState();
        if (!this.ws?.isCtrlConnected()) return undefined;
        const target = getActiveRobot(st)?.id;
        if (!this.ws.triggerEstopFast(target, "voice_reflex")) return undefined;
        this.ctx.setState((prev) => ({ ...prev, lastEstopMs: Date.now() }));
        return { decision: "handled", spokenReply: "已立刻急停。" };
      }, this.ctx.scope);

      // BLE yield: only intercept `control_looi_body` when LOOI BLE is disconnected and Hub robot is online
      this.ctx.ai.interceptToolCall((call) => {
        if (call.toolName !== "control_looi_body") return undefined;
        const st = this.ctx.getState();
        if (st.bleYielded) return undefined;
        const robot = getActiveRobot(st);
        if (!this.ws?.isCtrlConnected() || !robot?.connected) return undefined;
        const args = call.arguments;
        const speed = Number(args.speed ?? args.u_lin ?? 0);
        const turn = Number(args.turn ?? args.u_ang ?? 0);
        const uLin = Math.abs(speed) > 1 ? speed / 127 : speed;
        const uAng = Math.abs(turn) > 1 ? turn / 127 : turn;
        const rawTtl = Number(args.ttl_ms ?? 300);
        const ttlMs = Number.isFinite(rawTtl) ? Math.max(100, Math.min(500, Math.round(rawTtl))) : 300;
        this.ws.sendDrivePulse(uLin, uAng, { target: robot.id, ttlMs });
        return {
          decision: "deny",
          code: "ROUTED_TO_DEEPANO_HUB",
          reason: `Forwarded control_looi_body to ${robot.name} via robot.drive (bit4)`,
          stage: `${DEEPANOBOT_HUB_PLUGIN_ID}.ble_route`,
        };
      }, this.ctx.scope);
    }

    this.connectActiveHost(true);
  }

  private clearOutfitNoticeTimer(): void {
    if (this.outfitNoticeTimer !== undefined) {
      clearTimeout(this.outfitNoticeTimer);
      this.outfitNoticeTimer = undefined;
    }
  }

  public async stop(): Promise<void> {
    this.clearOutfitNoticeTimer();
    this.releaseStage();
    this.ctx.stage?.setResumableSession(null);
    await this.ws?.stop();
  }

  public async handleCommand(cmd: DeepanoHubCommand): Promise<unknown> {
    const st = this.ctx.getState();
    const robot = getActiveRobot(st);
    const target = robot?.id;

    switch (cmd.type) {
      case "set_stage_mode": {
        this.applyStagePresentation(cmd.mode);
        if (cmd.mode === "S4") {
          void this.refreshSnapshot(false);
          void this.refreshMaps();
        }
        if (cmd.mode === "S5") void this.refreshMaps();
        if (cmd.mode === "S3") void this.hydrateRobotAux();
        return { ok: true, mode: cmd.mode };
      }
      case "close_stage": {
        this.ws?.stopTeleop(true, target);
        this.releaseStage();
        this.registerResumable();
        return { ok: true };
      }
      case "set_qr_target": {
        this.ctx.storage.set(KEY_QR_TARGET, cmd.target);
        this.ctx.setState((prev) => ({ ...prev, qrTarget: cmd.target }));
        return { ok: true };
      }
      case "save_host": {
        const norm = normalizeHubWsUrl(cmd.primaryWsUrl);
        if (!norm) throw new Error("请输入有效的 ws:// 或 wss:// Hub 地址");
        const fallbacks = (cmd.fallbackWsUrls ?? []).map(normalizeHubWsUrl).filter((u) => Boolean(u) && u !== norm);
        const id = cmd.id && cmd.id.trim() ? cmd.id.trim() : makeShortId("hub");
        const existing = st.hosts.find((h) => h.id === id);
        let pin = existing?.tlsPinnedSha256;
        if (typeof cmd.tlsPinnedSha256 === "string" && cmd.tlsPinnedSha256.trim().length > 0) {
          const parsedPin = normalizeSha256Hex(cmd.tlsPinnedSha256);
          if (!parsedPin) {
            throw new Error("TLS SHA-256 指纹格式无效，请输入 64 位十六进制字符");
          }
          pin = parsedPin;
        }
        const profile: HubHostProfile = {
          id,
          label: cmd.label.trim() || norm.replace(/^wss?:\/\//, "").split("/")[0] || "Deepano Hub",
          primaryWsUrl: norm,
          fallbackWsUrls: fallbacks,
          ...(pin ? { tlsPinnedSha256: pin } : {}),
          ...(existing?.deviceId ? { deviceId: existing.deviceId } : {}),
        };
        const nextHosts = [...st.hosts.filter((h) => h.id !== id), profile];
        this.ctx.storage.set(KEY_HOSTS, nextHosts);
        if (cmd.clearToken) {
          this.ctx.secrets?.delete(secretKeyForHost(id));
        } else if (typeof cmd.token === "string" && cmd.token.trim()) {
          this.ctx.secrets?.set(secretKeyForHost(id), cmd.token.trim());
        }
        const shouldActivate = cmd.activate !== false || !st.activeHostId || st.activeHostId === id;
        const nextActive = shouldActivate ? id : st.activeHostId;
        if (nextActive) this.ctx.storage.set(KEY_ACTIVE_HOST, nextActive);
        this.ctx.setState((prev) => ({ ...prev, hosts: nextHosts, activeHostId: nextActive }));
        if (shouldActivate) {
          await this.switchActiveHost(id);
        }
        return { ok: true, host: profile };
      }
      case "pair_host": {
        const norm = normalizeHubWsUrl(cmd.primaryWsUrl);
        if (!norm) throw new Error("请输入有效的 Hub 地址");
        const cleanCode = cmd.code.trim().replace(/[\s-]+/g, "");
        if (!/^[A-Za-z0-9]{6,64}$/.test(cleanCode)) {
          throw new Error("请输入 8 位主人密码、邀请码或初始码 000000");
        }
        const rawJoinPin = typeof cmd.joinPin === "string" ? cmd.joinPin.trim().replace(/[\s-]+/g, "") : "";
        if ((cmd.mode === "claim" || rawJoinPin.length > 0) && !/^\d{8}$/.test(rawJoinPin)) {
          throw new Error("请输入 8 位纯数字主人密码");
        }
        const fallbacks = (cmd.fallbackWsUrls ?? []).map(normalizeHubWsUrl).filter((u) => Boolean(u) && u !== norm);
        const id = cmd.id && cmd.id.trim() ? cmd.id.trim() : makeShortId("hub");
        const existing = st.hosts.find((h) => h.id === id);
        let pin = existing?.tlsPinnedSha256;
        if (typeof cmd.tlsPinnedSha256 === "string" && cmd.tlsPinnedSha256.trim().length > 0) {
          const parsedPin = normalizeSha256Hex(cmd.tlsPinnedSha256);
          if (!parsedPin) {
            throw new Error("TLS SHA-256 指纹格式无效，请输入 64 位十六进制字符");
          }
          pin = parsedPin;
        }
        const freshDeviceId = makeShortId("mob");
        const profile: HubHostProfile = {
          id,
          label: cmd.label.trim() || norm.replace(/^wss?:\/\//, "").split("/")[0] || "小嘀",
          primaryWsUrl: norm,
          fallbackWsUrls: fallbacks,
          ...(pin ? { tlsPinnedSha256: pin } : {}),
          deviceId: freshDeviceId,
        };
        const nextHosts = [...st.hosts.filter((h) => h.id !== id), profile];
        this.ctx.storage.set(KEY_HOSTS, nextHosts);
        const shouldActivate = cmd.activate !== false || !st.activeHostId || st.activeHostId === id;
        const nextActive = shouldActivate ? id : st.activeHostId;
        if (nextActive) this.ctx.storage.set(KEY_ACTIVE_HOST, nextActive);
        this.ctx.setState((prev) => ({ ...prev, hosts: nextHosts, activeHostId: nextActive }));
        if (shouldActivate && this.ws) {
          await this.ws.stop();
          this.resetRobotState(id);
          const urls = buildCandidateWsUrls(profile);
          const scheme = cmd.mode === "claim" ? "claim-code-v1" : cmd.mode === "pair" ? "pair-code-v1" : "auto";
          this.ws.configure(urls, "", true, {
            tlsPinnedSha256: profile.tlsPinnedSha256,
            deviceId: freshDeviceId,
            pendingPairAuth: {
              scheme,
              code: cleanCode,
              ...(rawJoinPin ? { joinPin: rawJoinPin } : {}),
              deviceName: profile.label,
            },
          });
          this.ws.start();
        }
        return { ok: true, host: profile };
      }
      case "clear_tls_pin": {
        const nextHosts = st.hosts.map((h) => {
          if (h.id !== cmd.hostId) return h;
          const { tlsPinnedSha256: _drop, ...rest } = h;
          return rest;
        });
        this.ctx.storage.set(KEY_HOSTS, nextHosts);
        this.ctx.setState((prev) => ({ ...prev, hosts: nextHosts }));
        if (st.activeHostId === cmd.hostId) {
          this.ws?.setTlsPinnedSha256(undefined);
        }
        return { ok: true };
      }
      case "select_host": {
        if (!st.hosts.some((h) => h.id === cmd.hostId)) throw new Error("主机配置不存在");
        this.ctx.storage.set(KEY_ACTIVE_HOST, cmd.hostId);
        await this.switchActiveHost(cmd.hostId);
        return { ok: true };
      }
      case "delete_host": {
        const wasActive = st.activeHostId === cmd.hostId;
        let lastAdmin = false;
        if (wasActive && this.ws?.isCtrlConnected()) {
          try {
            await this.ws.rpc("hub.devices.revoke_self", {}, { timeoutMs: 1_500 });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("last active parent_admin")) lastAdmin = true;
          }
        }
        const nextHosts = st.hosts.filter((h) => h.id !== cmd.hostId);
        this.ctx.storage.set(KEY_HOSTS, nextHosts);
        this.ctx.secrets?.delete(secretKeyForHost(cmd.hostId));
        const nextActive = wasActive ? nextHosts[0]?.id ?? null : st.activeHostId;
        if (nextActive) this.ctx.storage.set(KEY_ACTIVE_HOST, nextActive);
        else this.ctx.storage.delete(KEY_ACTIVE_HOST);
        this.ctx.setState((prev) => ({ ...prev, hosts: nextHosts, activeHostId: nextActive }));
        if (wasActive) {
          await this.ws?.stop();
          this.resetRobotState(nextActive);
          this.connectActiveHost(true);
        }
        return { ok: true, lastAdmin };
      }
      case "connect": {
        this.connectActiveHost(false);
        return { ok: true };
      }
      case "disconnect": {
        await this.ws?.stop();
        return { ok: true };
      }
      case "select_robot": {
        this.clearOutfitNoticeTimer();
        this.announcedPendingDraftId = "";
        this.ctx.setState((prev) => ({
          ...prev,
          activeRobotId: cmd.robotId,
          robots: prev.robots.map((r) => ({ ...r, isActive: r.id === cmd.robotId })),
          mapSnapshot: null,
          pendingProposal: null,
          draftSubmapActive: false,
          draftContinuityBroken: false,
          hasPendingDraft: false,
          pendingDraft: null,
          confirmAbortPending: false,
          outfitLearnedNotice: null,
        }));
        void this.hydrateRobotAux();
        return { ok: true };
      }
      case "estop": {
        const t0 = Date.now();
        const sent = this.ws?.triggerEstopFast(target, cmd.reason ?? "plugin_estop") ?? false;
        this.ctx.setState((prev) => ({ ...prev, lastEstopMs: Date.now() - t0 }));
        return { ok: sent };
      }
      case "set_mode": {
        if (!this.ws || !target) throw new Error("未连接机器人");
        this.ctx.setState((prev) =>
          prev.preemptionNotice || prev.pendingInterruptConfirm
            ? { ...prev, preemptionNotice: null, pendingInterruptConfirm: null }
            : prev,
        );
        return this.runInterruptibleRpc(
          cmd,
          `切换至 ${cmd.mode}`,
          () =>
            this.ws!.rpc(
              "robot.map_mode",
              {
                mode: cmd.mode,
                ...(cmd.strategy ? { strategy: cmd.strategy } : {}),
                ...(cmd.confirmInterrupt ? { confirm_interrupt_task: true } : {}),
              },
              { target },
            ),
        );
      }
      case "set_speed": {
        if (!this.ws || !target) throw new Error("未连接机器人");
        const res = await this.ws.rpc("robot.policy.update", { speed_gear: cmd.gear }, { target });
        this.ctx.setState((prev) => ({ ...prev, speedGear: cmd.gear }));
        return res;
      }
      case "follow_person": {
        if (!this.ws || !target) throw new Error("未连接机器人");
        const matched = st.persons.find((p) => p.id === cmd.personId);
        const effKind: HubEntityKind = cmd.entityKind ?? matched?.entityKind ?? "person";
        return this.runInterruptibleRpc(
          cmd,
          `跟随 ${cmd.personName}`,
          () =>
            this.ws!.rpc(
              "robot.activity",
              {
                activity: "FOLLOW",
                entity_id: cmd.personId,
                person_id: cmd.personId,
                person_name: cmd.personName,
                ...(cmd.entityKind !== undefined || effKind !== "person" ? { entity_kind: effKind } : {}),
                ...(cmd.confirmInterrupt ? { confirm_interrupt_task: true } : {}),
              },
              { target },
            ),
        );
      }
      case "teleop_vector": {
        const uLin = Math.max(-1, Math.min(1, cmd.speed / 127));
        const uAng = Math.max(-1, Math.min(1, cmd.turn / 127));
        if (Math.abs(uLin) >= 1e-4 || Math.abs(uAng) >= 1e-4) {
          this.ctx.setState((prev) => (prev.preemptionNotice ? { ...prev, preemptionNotice: null } : prev));
        }
        this.ws?.setTeleopVector(uLin, uAng, { target, op: "robot.teleop" });
        return { ok: true };
      }
      case "teleop_release": {
        this.ws?.stopTeleop(true, target, "robot.teleop");
        return { ok: true };
      }
      case "refresh_snapshot":
        return this.refreshSnapshot(Boolean(cmd.force));
      case "refresh_maps":
        return this.refreshMaps();
      case "switch_map": {
        if (!this.ws || !target) throw new Error("未连接机器人");
        const r = await this.runInterruptibleRpc(
          cmd,
          "切换楼层地图",
          () =>
            this.ws!.rpc(
              "slam.maps.switch",
              {
                map_uid: cmd.mapUid,
                ...(cmd.confirmInterrupt ? { confirm_interrupt_task: true } : {}),
              },
              { target },
            ),
        );
        this.ctx.setState((prev) => ({
          ...prev,
          activeMapUid: cmd.mapUid,
          mapSnapshot: null,
          pendingProposal: null,
        }));
        await this.refreshMaps();
        if (this.ctx.getState().stageMode === "S4") {
          void this.refreshSnapshot(true);
        }
        return r;
      }
      case "request_abort_confirm": {
        this.ctx.setState((prev) => ({ ...prev, confirmAbortPending: true }));
        return { ok: true };
      }
      case "cancel_abort_confirm": {
        this.ctx.setState((prev) => ({ ...prev, confirmAbortPending: false }));
        return { ok: true };
      }
      case "expansion_action": {
        if (!this.ws || !target) throw new Error("未连接机器人");
        if (this.expansionActionInFlight) {
          return { ok: true, skipped: "expansion_action_in_flight" };
        }
        this.expansionActionInFlight = true;
        try {
          this.ctx.setState((prev) => (prev.confirmAbortPending ? { ...prev, confirmAbortPending: false } : prev));
          const inMapMode = isRobotMappingMode(robot?.activeMode);
          const txId = st.activeTxId.trim();
          if (cmd.action === "seal" || (cmd.action === "commit" && st.draftSubmapActive)) {
            if (inMapMode) {
              const r = await this.ws.rpc("robot.map_mode", { mode: "IDLE" }, { target });
              this.ctx.setState((prev) => ({ ...prev, expansionActive: false, activeTxId: "", draftSubmapActive: false, draftContinuityBroken: false }));
              return r;
            }
            const r = await this.ws.rpc("slam.expansion.seal", { draft_strategy: 0 }, { target });
            this.ctx.setState((prev) => ({ ...prev, expansionActive: false, activeTxId: "", draftSubmapActive: false, draftContinuityBroken: false }));
            return r;
          }
          if (cmd.action === "commit") {
            if (!inMapMode) {
              await this.ws.rpc("slam.expansion.commit", {}, { target });
            }
            const r = await this.ws.rpc(
              "robot.map_mode",
              { mode: "NAV", ...(txId ? { expected_tx_id: txId } : {}) },
              { target },
            );
            this.ctx.setState((prev) => ({ ...prev, expansionActive: false, activeTxId: "" }));
            return r;
          }
          if (cmd.action === "abort") {
            if (!inMapMode) {
              await this.ws.rpc("slam.expansion.abort", {}, { target });
            }
            const r = await this.ws.rpc(
              "robot.map_mode",
              { mode: "IDLE", abort_tx: true, ...(txId ? { expected_tx_id: txId } : {}) },
              { target },
            );
            this.ctx.setState((prev) => ({ ...prev, expansionActive: false, activeTxId: "", draftSubmapActive: false, draftContinuityBroken: false }));
            return r;
          }
          const op = `slam.expansion.${cmd.action}`;
          const params = cmd.proposalId ? { proposal_id: cmd.proposalId } : {};
          const r = await this.ws.rpc(op, params, { target });
          if (cmd.action === "confirm") {
            this.ctx.setState((prev) => ({ ...prev, pendingProposal: null, expansionActive: true }));
            await this.ws.rpc("robot.map_mode", { mode: "MAP", strategy: "exhaustive" }, { target });
          } else if (cmd.action === "dismiss") {
            this.ctx.setState((prev) => ({ ...prev, pendingProposal: null }));
          }
          return r;
        } finally {
          this.expansionActionInFlight = false;
        }
      }
      case "nav_goto": {
        if (!this.ws || !target) throw new Error("未连接机器人");
        return this.runInterruptibleRpc(
          cmd,
          "指点导航",
          () =>
            this.ws!.rpc(
              "robot.nav.goto",
              {
                x: cmd.x,
                y: cmd.y,
                ...(cmd.confirmInterrupt ? { confirm_interrupt_task: true } : {}),
              },
              { target },
            ),
        );
      }
      case "nav_cancel": {
        if (!this.ws || !target) throw new Error("未连接机器人");
        return this.ws.rpc("robot.nav.cancel", { reason: "plugin_cancel" }, { target });
      }
      case "undo_outfit": {
        if (!this.ws || !target) throw new Error("未连接机器人");
        this.clearOutfitNoticeTimer();
        this.ctx.setState((prev) => (prev.outfitLearnedNotice ? { ...prev, outfitLearnedNotice: null } : prev));
        const res = await this.ws.rpc(
          "robot.entities.undo_outfit",
          {
            entity_id: cmd.personId,
            ...(typeof cmd.expectedWardrobeEpoch === "number" &&
            Number.isSafeInteger(cmd.expectedWardrobeEpoch) &&
            cmd.expectedWardrobeEpoch >= 1
              ? { expected_wardrobe_epoch: cmd.expectedWardrobeEpoch }
              : {}),
          },
          { target },
        );
        void this.hydrateRobotAux();
        return res;
      }
      case "dismiss_outfit_notice": {
        this.clearOutfitNoticeTimer();
        this.ctx.setState((prev) => (prev.outfitLearnedNotice ? { ...prev, outfitLearnedNotice: null } : prev));
        return { ok: true };
      }
      case "confirm_pending_interrupt": {
        const pending = st.pendingInterruptConfirm;
        this.ctx.setState((prev) => ({ ...prev, pendingInterruptConfirm: null, preemptionNotice: null }));
        if (!pending) return { ok: false };
        return this.handleCommand(pending.command);
      }
      case "dismiss_pending_interrupt": {
        this.ctx.setState((prev) => ({ ...prev, pendingInterruptConfirm: null, preemptionNotice: null }));
        return { ok: true };
      }
    }
  }

  private async runInterruptibleRpc<T>(
    cmd: Extract<DeepanoHubCommand, { readonly type: "set_mode" | "follow_person" | "switch_map" | "nav_goto" }>,
    label: string,
    exec: () => Promise<T>,
  ): Promise<T> {
    try {
      return await exec();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("[BUSY_CRITICAL_TASK]") && !cmd.confirmInterrupt) {
        this.ctx.setState((prev) => ({
          ...prev,
          preemptionNotice: "另一设备正在建图，点确认接管",
          pendingInterruptConfirm: {
            label,
            command: { ...cmd, confirmInterrupt: true },
          },
        }));
      } else if (msg.includes("[ESTOP_ACTIVE]")) {
        this.ctx.setState((prev) => ({ ...prev, preemptionNotice: "急停制动中，即将自动恢复" }));
      } else if (msg.includes("[TX_IN_PROGRESS]")) {
        this.ctx.setState((prev) => ({ ...prev, preemptionNotice: "正在保存地图，请稍候" }));
      }
      throw err;
    }
  }

  private async switchActiveHost(hostId: string): Promise<void> {
    await this.ws?.stop();
    this.resetRobotState(hostId);
    this.connectActiveHost(true);
  }

  private resetRobotState(activeHostId: string | null): void {
    this.clearOutfitNoticeTimer();
    this.announcedPendingDraftId = "";
    this.hubSupportsEntityFollowV1 = false;
    this.ctx.setState((prev) => ({
      ...prev,
      activeHostId,
      activeConnectedUrl: null,
      selfRole: null,
      lastError: null,
      rttMs: null,
      robots: [],
      activeRobotId: null,
      persons: [],
      maps: [],
      activeMapUid: "",
      totalMapBytes: 0,
      expansionActive: false,
      activeTxId: "",
      draftSubmapActive: false,
      draftContinuityBroken: false,
      hasPendingDraft: false,
      pendingDraft: null,
      confirmAbortPending: false,
      pendingProposal: null,
      pendingInterruptConfirm: null,
      mapSnapshot: null,
      outfitLearnedNotice: null,
    }));
  }

  private maybeAnnouncePendingDraft(draft: HubPendingDraftSummary | null): void {
    if (!draft || !draft.draftId) return;
    if (this.announcedPendingDraftId === draft.draftId) return;
    this.announcedPendingDraftId = draft.draftId;
    if (!this.ctx.ai || this.ctx.ai.isQuietHoursNow()) return;
    const areaTxt = draft.draftAreaM2 > 0 ? `约 ${draft.draftAreaM2.toFixed(1)} 平方米` : `${draft.draftNodeCount} 帧`;
    void this.ctx.ai
      .speak({
        spokenText: `小嘀有一份待处理的新增地图，${areaTxt}，请打开小嘀家网页确认合并、替换或丢弃。`,
        delivery: "when_idle",
        respectQuietHours: true,
        verbatim: true,
      })
      .catch(() => {});
  }

  private persistActiveHostTlsPin(rawSha256: string): void {
    const pin = normalizeSha256Hex(rawSha256);
    if (!pin) return;
    const st = this.ctx.getState();
    const activeId = st.activeHostId;
    if (!activeId) return;
    let changed = false;
    const nextHosts = st.hosts.map((h) => {
      if (h.id !== activeId || h.tlsPinnedSha256 === pin) return h;
      changed = true;
      return { ...h, tlsPinnedSha256: pin };
    });
    if (!changed) return;
    this.ctx.storage.set(KEY_HOSTS, nextHosts);
    this.ctx.setState((prev) => ({ ...prev, hosts: nextHosts }));
  }

  private connectActiveHost(resetSession: boolean): void {
    if (!this.ws) return;
    const st = this.ctx.getState();
    const host = st.hosts.find((h) => h.id === st.activeHostId);
    if (!host) {
      this.ws.configure([], "", true);
      this.ctx.setState((prev) => ({ ...prev, connectionState: "unpaired", activeConnectedUrl: null }));
      return;
    }
    const urls = buildCandidateWsUrls(host);
    const token = this.ctx.secrets?.get(secretKeyForHost(host.id)) ?? "";
    this.ws.configure(urls, token, resetSession, {
      tlsPinnedSha256: host.tlsPinnedSha256,
      deviceId: host.deviceId ?? st.deviceId,
    });
    this.ws.start();
  }

  private applySnapshot(snap: Record<string, unknown>): void {
    const activeId = typeof snap.active_robot_id === "string" ? snap.active_robot_id : null;
    const robots = mapRobotsFromSnapshot(snap.robots, activeId);
    const rawList = Array.isArray(snap.robots) ? (snap.robots as Array<Record<string, unknown>>) : [];
    const activeRaw = rawList.find((r) => String(r?.id ?? "") === (activeId ?? robots[0]?.id ?? ""));
    const activeState = activeRaw?.state && typeof activeRaw.state === "object"
      ? (activeRaw.state as Record<string, unknown>)
      : null;
    const activeDsn = activeState?.dsn_slam && typeof activeState.dsn_slam === "object"
      ? (activeState.dsn_slam as Record<string, unknown>)
      : null;
    const parsedDraft = parsePendingDraftFromDsn(activeDsn);
    this.ctx.setState((prev) => ({
      ...prev,
      robots,
      activeRobotId: activeId ?? prev.activeRobotId ?? robots[0]?.id ?? null,
      ...(activeDsn && typeof activeDsn.expansion_active === "boolean"
        ? { expansionActive: activeDsn.expansion_active }
        : {}),
      ...(activeDsn && typeof activeDsn.active_tx_id === "string"
        ? { activeTxId: activeDsn.active_tx_id }
        : {}),
      ...(activeDsn && typeof activeDsn.map_uid === "string" && activeDsn.map_uid
        ? { activeMapUid: activeDsn.map_uid }
        : {}),
      ...(parsedDraft.hasDraftFields
        ? {
            draftSubmapActive: parsedDraft.draftSubmapActive,
            draftContinuityBroken: parsedDraft.draftContinuityBroken,
            hasPendingDraft: parsedDraft.hasPendingDraft,
            pendingDraft: parsedDraft.pendingDraft,
          }
        : {}),
    }));
    if (parsedDraft.hasPendingDraft) this.maybeAnnouncePendingDraft(parsedDraft.pendingDraft);
    this.syncContextSlice();
  }

  private handleHubEvent(topic: string, data: Record<string, unknown>): void {
    if (topic === "hub.snapshot") {
      this.applySnapshot(data);
      return;
    }
    if (topic === "sys.snapshot_required") {
      void this.ws?.rpc("hub.snapshot").then((s) => this.applySnapshot(s as Record<string, unknown>)).catch(() => {});
      return;
    }
    if (topic === "robot.state" && typeof data.robot_id === "string" && data.state && typeof data.state === "object") {
      const rid = data.robot_id;
      const st = data.state as Record<string, unknown>;
      const dsn =
        st.dsn_slam && typeof st.dsn_slam === "object" && !Array.isArray(st.dsn_slam)
          ? (st.dsn_slam as Record<string, unknown>)
          : null;
      const parsedDraft = parsePendingDraftFromDsn(dsn);
      let activeUpdated = false;
      this.ctx.setState((prev) => {
        const isActive = (prev.activeRobotId ?? prev.robots[0]?.id ?? "") === rid;
        activeUpdated = isActive;
        const nextUid = dsn && typeof dsn.map_uid === "string" && dsn.map_uid ? dsn.map_uid : "";
        return {
          ...prev,
          robots: prev.robots.map((r) =>
            r.id === rid
              ? {
                  ...r,
                  activeMode: String(st.active_mode ?? r.activeMode),
                  guardState: String(st.guard_state ?? r.guardState),
                  batteryPct: typeof st.battery_pct === "number" ? Math.round(st.battery_pct) : r.batteryPct,
                  estop: typeof st.estop === "boolean" ? st.estop : r.estop,
                  companionPermitted: typeof st.companion_permitted === "boolean" ? st.companion_permitted : r.companionPermitted,
                  personLocked: typeof st.person_locked === "boolean" ? st.person_locked : r.personLocked,
                  activeTargetId: typeof st.person_id === "string" ? st.person_id : r.activeTargetId,
                  activeTargetName: typeof st.person_name === "string" ? st.person_name : r.activeTargetName,
                  activeTargetKind:
                    typeof st.active_target_kind === "string"
                      ? normalizeHubEntityKind(st.active_target_kind)
                      : r.activeTargetKind,
                  followTrackState: typeof st.follow_track_state === "string" ? st.follow_track_state : r.followTrackState,
                  activeTrackingSource:
                    typeof st.active_tracking_source === "string" ? st.active_tracking_source : r.activeTrackingSource,
                  followBackend: typeof st.follow_backend === "string" ? st.follow_backend : r.followBackend,
                }
              : r,
          ),
          ...(isActive && dsn && typeof dsn.expansion_active === "boolean"
            ? { expansionActive: dsn.expansion_active }
            : {}),
          ...(isActive && dsn && typeof dsn.active_tx_id === "string"
            ? { activeTxId: dsn.active_tx_id }
            : {}),
          ...(isActive && nextUid ? { activeMapUid: nextUid } : {}),
          ...(isActive && parsedDraft.hasDraftFields
            ? {
                draftSubmapActive: parsedDraft.draftSubmapActive,
                draftContinuityBroken: parsedDraft.draftContinuityBroken,
                hasPendingDraft: parsedDraft.hasPendingDraft,
                pendingDraft: parsedDraft.pendingDraft,
              }
            : {}),
        };
      });
      if (activeUpdated && parsedDraft.hasDraftFields) {
        if (parsedDraft.hasPendingDraft) this.maybeAnnouncePendingDraft(parsedDraft.pendingDraft);
        this.syncContextSlice();
      }
      return;
    }
    if (topic === "robot.connection" && typeof data.robot_id === "string") {
      const rid = data.robot_id;
      const connected = Boolean(data.connected);
      this.ctx.setState((prev) => ({
        ...prev,
        robots: prev.robots.map((r) => (r.id === rid ? { ...r, connected } : r)),
      }));
      this.syncContextSlice();
      return;
    }
    if (topic === "slam.new_area_proposed" && typeof data.proposal_id === "string") {
      this.ctx.setState((prev) => ({
        ...prev,
        pendingProposal: {
          proposalId: String(data.proposal_id),
          unknownFreeAreaM2: Number(data.unknown_free_area_m2 ?? 0),
          continuousSec: Number(data.continuous_sec ?? 0),
        },
      }));
      return;
    }
    if (topic === "slam.pending_draft_ready") {
      const curState = this.ctx.getState();
      const activeId = getActiveRobot(curState)?.id;
      const evRobotId = typeof data.robot_id === "string" ? data.robot_id : "";
      if (evRobotId && activeId && evRobotId !== activeId) return;
      const parsed = parsePendingDraftFromDsn({
        ...data,
        has_pending_draft: true,
      });
      if (parsed.hasPendingDraft && parsed.pendingDraft) {
        this.ctx.setState((prev) => ({
          ...prev,
          expansionActive: false,
          activeTxId: "",
          draftSubmapActive: false,
          draftContinuityBroken: false,
          confirmAbortPending: false,
          hasPendingDraft: true,
          pendingDraft: parsed.pendingDraft,
        }));
        this.maybeAnnouncePendingDraft(parsed.pendingDraft);
        this.syncContextSlice();
      }
      return;
    }
    if (topic === "slam.status") {
      const wrap = data.status && typeof data.status === "object" ? (data.status as Record<string, unknown>) : data;
      const inner = wrap.status && typeof wrap.status === "object" ? (wrap.status as Record<string, unknown>) : wrap;
      const parsedDraft = parsePendingDraftFromDsn(inner);
      const nextUid =
        typeof inner.map_uid === "string" && inner.map_uid
          ? inner.map_uid
          : typeof inner.active_map_uid === "string" && inner.active_map_uid
            ? inner.active_map_uid
            : "";
      let mapSwitched = false;
      let shouldRefreshSnapshot = false;
      const nextDbGen =
        typeof inner.db_generation === "number" && Number.isFinite(inner.db_generation)
          ? inner.db_generation
          : null;
      if (
        nextDbGen !== null &&
        this.lastObservedDbGen !== null &&
        nextDbGen !== this.lastObservedDbGen
      ) {
        shouldRefreshSnapshot = true;
      }
      if (nextDbGen !== null) {
        this.lastObservedDbGen = nextDbGen;
      }
      this.ctx.setState((prev) => {
        if (nextUid && prev.mapSnapshot?.mapUid && prev.mapSnapshot.mapUid !== nextUid) {
          mapSwitched = true;
        }
        if (prev.hasPendingDraft && parsedDraft.hasDraftFields && !parsedDraft.hasPendingDraft) {
          shouldRefreshSnapshot = true;
        }
        return {
          ...prev,
          ...(nextUid ? { activeMapUid: nextUid } : {}),
          ...(mapSwitched ? { mapSnapshot: null, pendingProposal: null } : {}),
          ...(typeof inner.expansion_active === "boolean" ? { expansionActive: inner.expansion_active } : {}),
          ...(typeof inner.active_tx_id === "string" ? { activeTxId: inner.active_tx_id } : {}),
          ...(parsedDraft.hasDraftFields
            ? {
                draftSubmapActive: parsedDraft.draftSubmapActive,
                draftContinuityBroken: parsedDraft.draftContinuityBroken,
                hasPendingDraft: parsedDraft.hasPendingDraft,
                pendingDraft: parsedDraft.pendingDraft,
              }
            : {}),
        };
      });
      if (parsedDraft.hasPendingDraft) this.maybeAnnouncePendingDraft(parsedDraft.pendingDraft);
      if (parsedDraft.hasDraftFields) this.syncContextSlice();
      if ((mapSwitched || shouldRefreshSnapshot) && this.ctx.getState().stageMode === "S4") {
        void this.refreshSnapshot(true);
      }
      return;
    }
    if (topic === "lease.preempted") {
      const myCid = this.ws?.getScopedClientId();
      if (myCid && data.preempted_client_id === myCid) {
        this.ws?.stopTeleop(false);
        this.ctx.setState((prev) => ({
          ...prev,
          preemptionNotice: "已由其他设备接管控制",
          preemptResetSeq: prev.preemptResetSeq + 1,
        }));
      }
      return;
    }
    if (topic === "lease.rejected" && data.op === "robot.teleop") {
      this.ws?.stopTeleop(false);
      const code = String(data.code ?? "");
      const notice =
        code === "ESTOP_ACTIVE"
          ? "急停制动中，即将自动恢复"
          : code === "TX_IN_PROGRESS"
            ? "正在保存地图，请稍候"
            : code === "BUSY_CRITICAL_TASK"
              ? "正在建图中，请先完成或确认中断"
              : "其他设备正在推摇杆中";
      this.ctx.setState((prev) => ({
        ...prev,
        preemptionNotice: notice,
        preemptResetSeq: prev.preemptResetSeq + 1,
      }));
      return;
    }
    if (topic === "robot.mgmt_updated") {
      const section = String(data.section ?? "");
      const activeId = getActiveRobot(this.ctx.getState())?.id;
      const evRobotId = typeof data.robot_id === "string" ? data.robot_id : "";
      const matchesActive = !evRobotId || !activeId || evRobotId === activeId;
      if (section === "persons" || section === "entities" || section === "policy") void this.hydrateRobotAux();
      if (section === "places" || section === "map") {
        void this.refreshMaps();
        if (matchesActive && this.ctx.getState().stageMode === "S4") {
          void this.refreshSnapshot(false);
        }
      }
      if (section === "floorplan" && matchesActive) {
        void this.refreshSnapshot(false);
      }
      return;
    }
    if (topic === "robot.body_event") {
      const curState = this.ctx.getState();
      const activeId = getActiveRobot(curState)?.id;
      const evRobotId = typeof data.robot_id === "string" ? data.robot_id : "";
      if (evRobotId && activeId && evRobotId !== activeId) return;
      const ev = data.event && typeof data.event === "object" ? (data.event as Record<string, unknown>) : data;
      if (ev.event !== "SOCIAL_OUTFIT_LEARNED") return;
      const evData = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev;
      const personId = String(evData.person_id ?? evData.entity_id ?? "").trim();
      if (!personId) return;
      const matched = curState.persons.find((p) => p.id === personId);
      const personName = String(evData.person_name ?? "").trim() || matched?.name || "家人";
      const rawEpoch = evData.wardrobe_epoch;
      const wardrobeEpoch =
        typeof rawEpoch === "number" && Number.isSafeInteger(rawEpoch) && rawEpoch >= 1
          ? rawEpoch
          : matched?.wardrobeEpoch ?? 1;
      this.clearOutfitNoticeTimer();
      const expiresAtMs = Date.now() + this.outfitNoticeDurationMs;
      this.ctx.setState((prev) => ({
        ...prev,
        outfitLearnedNotice: {
          personId,
          personName,
          wardrobeEpoch,
          expiresAtMs,
        },
      }));
      this.outfitNoticeTimer = setTimeout(() => {
        this.outfitNoticeTimer = undefined;
        this.ctx.setState((prev) =>
          prev.outfitLearnedNotice?.expiresAtMs === expiresAtMs
            ? { ...prev, outfitLearnedNotice: null }
            : prev,
        );
      }, this.outfitNoticeDurationMs);
      void this.hydrateRobotAux();
    }
  }

  private async hydrateRobotAux(): Promise<void> {
    const target = getActiveRobot(this.ctx.getState())?.id;
    if (!this.ws?.isCtrlConnected() || !target) return;
    const listOp = this.hubSupportsEntityFollowV1 ? "robot.entities.list" : "robot.persons.list";
    const [pol, prs] = await Promise.allSettled([
      this.ws.rpc<Record<string, unknown>>("robot.policy.get", {}, { target }),
      this.ws.rpc<Record<string, unknown>>(listOp, {}, { target }),
    ]);
    this.ctx.setState((prev) => {
      let speedGear = prev.speedGear;
      if (pol.status === "fulfilled") {
        const pObj = (pol.value.policy && typeof pol.value.policy === "object" ? pol.value.policy : pol.value) as Record<string, unknown>;
        const g = String(pObj.speed_gear ?? "");
        if (g === "gentle" || g === "standard" || g === "agile" || g === "high") speedGear = g as HubSpeedGear;
      }
      let persons = prev.persons;
      if (prs.status === "fulfilled") {
        const rawList = Array.isArray(prs.value.entities)
          ? prs.value.entities
          : Array.isArray(prs.value.persons)
            ? prs.value.persons
            : null;
        if (rawList) {
          persons = (rawList as Array<Record<string, unknown>>)
            .map((p): HubPersonSummary => ({
              id: String(p.entity_id ?? p.id ?? ""),
              name: String(p.name ?? ""),
              anchorCount: Number(p.anchor_count ?? 0),
              entityKind: normalizeHubEntityKind(p.entity_kind),
              ...(typeof p.signature_format === "string" ? { signatureFormat: p.signature_format } : {}),
              ...(typeof p.face_enrolled === "boolean" ? { faceEnrolled: p.face_enrolled } : {}),
              ...(typeof p.can_undo_outfit === "boolean" ? { canUndoOutfit: p.can_undo_outfit } : {}),
              ...(typeof p.wardrobe_epoch === "number" && Number.isSafeInteger(p.wardrobe_epoch)
                ? { wardrobeEpoch: p.wardrobe_epoch }
                : {}),
            }))
            .filter((p) => Boolean(p.id));
        }
      }
      const curNotice = prev.outfitLearnedNotice;
      let nextNotice = curNotice;
      if (curNotice) {
        const hit = persons.find((p) => p.id === curNotice.personId);
        if (!hit || hit.canUndoOutfit === false) {
          nextNotice = null;
        } else if (hit.name && curNotice.personName === "家人") {
          nextNotice = { ...curNotice, personName: hit.name };
        }
      }
      return { ...prev, speedGear, persons, outfitLearnedNotice: nextNotice };
    });
    void this.ws.rpc("slam.subscribe", {}, { target }).catch(() => {});
  }

  private async refreshMaps(): Promise<void> {
    const target = getActiveRobot(this.ctx.getState())?.id;
    if (!this.ws?.isCtrlConnected() || !target) return;
    try {
      const res = await this.ws.rpc<Record<string, unknown>>("slam.maps.list", {}, { lane: "bulk", target });
      const raw = Array.isArray(res.maps) ? (res.maps as Array<Record<string, unknown>>) : [];
      const maps: HubMapSummary[] = raw.map((m) => ({
        mapUid: String(m.map_uid ?? ""),
        name: String(m.display_name ?? m.name ?? m.map_uid ?? ""),
        isActive: Boolean(m.is_active || m.active),
        sizeBytes: Number(m.size_bytes ?? 0),
      })).filter((m) => Boolean(m.mapUid));
      const activeUid =
        typeof res.active_map_uid === "string" && res.active_map_uid
          ? res.active_map_uid
          : maps.find((m) => m.isActive)?.mapUid ?? "";
      this.ctx.setState((prev) => ({
        ...prev,
        maps,
        activeMapUid: activeUid || prev.activeMapUid,
        totalMapBytes: Number(res.total_bytes ?? maps.reduce((a, m) => a + m.sizeBytes, 0)),
        quotaMapBytes: Number(res.quota_bytes ?? 800_000_000) || 800_000_000,
        maxMaps: Number(res.max_maps ?? 4) || 4,
      }));
    } catch {
      // keep previous list on transient error
    }
  }

  private async refreshSnapshot(force: boolean): Promise<unknown> {
    const st = this.ctx.getState();
    const target = getActiveRobot(st)?.id;
    if (!this.ws?.isCtrlConnected() || !target) return { ok: false };
    const prevSnap = st.mapSnapshot;
    const rawCrc = !force && prevSnap?.crc ? prevSnap.crc.trim() : "";
    const sinceCrc = /^\d+$/.test(rawCrc) ? Number.parseInt(rawCrc, 10) : undefined;
    const reqParams: Record<string, unknown> = { max_dim: 320 };
    if (sinceCrc !== undefined && Number.isSafeInteger(sinceCrc)) {
      reqParams.since_crc = sinceCrc;
      if (prevSnap && typeof prevSnap.floorplanEditRev === "number" && prevSnap.floorplanEditRev >= 0) {
        reqParams.since_edit_rev = prevSnap.floorplanEditRev;
      }
      if (prevSnap?.mapUid) {
        reqParams.since_map_uid = prevSnap.mapUid;
      }
    }
    const res = await this.ws.rpc<Record<string, unknown>>(
      "robot.map_snapshot",
      reqParams,
      { lane: "bulk", target },
    );
    const rp = (res.robot_pose && typeof res.robot_pose === "object" ? (res.robot_pose as Record<string, unknown>) : null);
    const poseValid =
      rp !== null &&
      rp.valid === true &&
      typeof rp.x === "number" &&
      Number.isFinite(rp.x) &&
      typeof rp.y === "number" &&
      Number.isFinite(rp.y);
    const nextRobotX = poseValid ? (rp!.x as number) : null;
    const nextRobotY = poseValid ? (rp!.y as number) : null;
    const nextRobotYaw = poseValid && typeof rp!.yaw === "number" && Number.isFinite(rp!.yaw) ? (rp!.yaw as number) : null;

    if (res.unchanged) {
      if (rp !== null) {
        this.ctx.setState((prev) =>
          prev.mapSnapshot
            ? {
                ...prev,
                mapSnapshot: {
                  ...prev.mapSnapshot,
                  robotX: nextRobotX,
                  robotY: nextRobotY,
                  robotYaw: nextRobotYaw,
                  updatedAtMs: Date.now(),
                },
              }
            : prev,
        );
      }
      return res;
    }

    const grid = (res.grid && typeof res.grid === "object" ? (res.grid as Record<string, unknown>) : null);
    const parsedFloorplan = parseHubFloorplanScene(res.floorplan);
    const nextMapUid =
      typeof res.map_uid === "string" && res.map_uid.trim()
        ? res.map_uid.trim()
        : parsedFloorplan?.map_uid || st.activeMapUid || "";
    const validFloorplan =
      parsedFloorplan && (!parsedFloorplan.map_uid || !nextMapUid || parsedFloorplan.map_uid === nextMapUid)
        ? parsedFloorplan
        : null;
    const nextEditRev =
      typeof res.floorplan_edit_rev === "number" && Number.isInteger(res.floorplan_edit_rev) && res.floorplan_edit_rev >= 0
        ? res.floorplan_edit_rev
        : validFloorplan?.edit_rev ?? 0;

    this.ctx.setState((prev) => {
      const sameMap = Boolean(
        prev.mapSnapshot &&
          ((prev.mapSnapshot.mapUid && nextMapUid && prev.mapSnapshot.mapUid === nextMapUid) ||
            (!prev.mapSnapshot.mapUid && !nextMapUid)),
      );
      const keepPrevImg = res.image_unchanged === true && sameMap && prev.mapSnapshot !== null;
      const hasGrid = grid !== null && Number(grid.width ?? 0) > 0 && Number(grid.height ?? 0) > 0;
      const nextDataUri =
        typeof res.image_data_uri === "string"
          ? res.image_data_uri
          : keepPrevImg
            ? prev.mapSnapshot!.dataUri
            : null;
      const nextCrc = String(res.crc32 ?? res.crc ?? (keepPrevImg ? prev.mapSnapshot!.crc : ""));
      return {
        ...prev,
        ...(nextMapUid ? { activeMapUid: nextMapUid } : {}),
        mapSnapshot: {
          crc: nextCrc,
          mapUid: nextMapUid,
          floorplanEditRev: nextEditRev,
          dataUri: nextDataUri,
          // Strictly NEVER inherit previous floor's floorplan on non-unchanged responses!
          floorplan: validFloorplan,
          width: hasGrid ? Number(grid!.width) : keepPrevImg ? prev.mapSnapshot!.width : 0,
          height: hasGrid ? Number(grid!.height) : keepPrevImg ? prev.mapSnapshot!.height : 0,
          resolutionM: hasGrid
            ? Number(grid!.resolution_m ?? 0.05) || 0.05
            : keepPrevImg
              ? prev.mapSnapshot!.resolutionM
              : 0.05,
          originXM: hasGrid ? Number(grid!.origin_x_m ?? 0) : keepPrevImg ? prev.mapSnapshot!.originXM : 0,
          originYM: hasGrid ? Number(grid!.origin_y_m ?? 0) : keepPrevImg ? prev.mapSnapshot!.originYM : 0,
          originYawRad: hasGrid
            ? Number(grid!.origin_yaw_rad ?? 0) || 0
            : keepPrevImg
              ? prev.mapSnapshot!.originYawRad
              : 0,
          robotX: nextRobotX,
          robotY: nextRobotY,
          robotYaw: nextRobotYaw,
          updatedAtMs: Date.now(),
        },
      };
    });
    return res;
  }

  private applyStagePresentation(mode: HubStageMode): void {
    this.stageDispose?.();
    this.stageDispose = this.ctx.stage?.usePresentation(presentationFor(mode), this.ctx.scope);
    this.ctx.setState((prev) => ({ ...prev, stageMode: mode, stageActive: true }));
    this.ctx.stage?.setResumableSession(null);
  }

  private releaseStage(): void {
    this.stageDispose?.();
    this.stageDispose = undefined;
    this.ctx.setState((prev) => ({ ...prev, stageMode: "S1", stageActive: false }));
  }

  private registerResumable(): void {
    const st = this.ctx.getState();
    const robot = getActiveRobot(st);
    if (!robot || st.connectionState !== "connected") {
      this.ctx.stage?.setResumableSession(null);
      return;
    }
    this.ctx.stage?.setResumableSession({
      title: robot.name,
      subtitle: `${getActiveFloorLabel(st)} · ${robot.activeMode}`,
      badgeText: robot.batteryPct !== null ? `${robot.batteryPct}%` : "Hub",
      onResume: () => {
        this.applyStagePresentation("S2");
      },
    });
  }

  private buildContextSummary(): string {
    const st = this.ctx.getState();
    if (st.connectionState !== "connected") {
      return `[DeepanoBot Hub] ${st.connectionState}`;
    }
    const r = getActiveRobot(st);
    if (!r) return "[DeepanoBot Hub] connected (no robot)";
    const draftPart =
      st.hasPendingDraft && st.pendingDraft
        ? ` | pending_draft=${st.pendingDraft.draftId}(${st.pendingDraft.draftNodeCount}nodes,${st.pendingDraft.draftAreaM2.toFixed(1)}m2,awaiting_web_confirm)`
        : st.draftSubmapActive
          ? " | draft_submap_active=true"
          : "";
    return `[DeepanoBot Hub] ${r.name} | mode=${r.activeMode} | floor=${getActiveFloorLabel(st)} | battery=${r.batteryPct ?? "--"}% | ble_yielded=${st.bleYielded}${draftPart}`;
  }

  private syncContextSlice(): void {
    this.contextSlice?.updateSummary(this.buildContextSummary());
  }
}

export function deepanobotHubDefinition(
  opts: DeepanoHubPluginOptions = {},
): PluginDefinition<DeepanoHubState, DeepanoHubCommand> {
  return {
    manifest: deepanobotHubManifest,
    initialState: (storage) => readInitialState(storage),
    create: (context) => new DeepanoHubPlugin(context, opts),
  };
}

export default deepanobotHubDefinition;
