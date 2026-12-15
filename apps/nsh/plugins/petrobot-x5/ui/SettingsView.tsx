import { Scroll, signal, Text, View, windowSize } from "nsh";
import { ActionButton, SwitchRow, TextField } from "../../../ui/Controls";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  DEFAULT_CLIENT_ID,
  DEFAULT_ENABLED_CAPABILITIES,
  DEFAULT_SPEED_PRESET,
  DEFAULT_X5_HOST,
  DEFAULT_X5_PORT,
  SPEED_GEAR_SCALES,
  type DeepanoBotCapabilitiesConfig,
  type DeepanoBotDiscoveredRobot,
  type DeepanoBotSpeedGear,
  type PetRobotX5Command,
  type PetRobotX5State,
} from "../contracts";

export function PetRobotX5SettingsView(props: {
  ctx: PluginViewContext<PetRobotX5State, PetRobotX5Command>;
}) {
  const showManualOverride = signal(false);
  const hostDraft = signal<string | null>(null);
  const portDraft = signal<string | null>(null);
  const clientIdDraft = signal<string | null>(null);
  const tokenDraft = signal("");
  const placeNameDraft = signal("");
  const enrollNameDraft = signal("");
  const localError = signal("");

  const isEn = () => props.ctx.locale() === "en-US";
  const wide = () => windowSize().width >= 600;
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();
  const connState = () => state()?.connectionState ?? "disconnected";
  const isConnected = () => connState() === "connected";
  const scanning = () => Boolean(state()?.scanning);
  const discovered = () => state()?.discoveredRobots ?? [];

  const hostValue = () => hostDraft() ?? state()?.config?.x5Host ?? DEFAULT_X5_HOST;
  const portValue = () => portDraft() ?? String(state()?.config?.x5Port ?? DEFAULT_X5_PORT);
  const clientIdValue = () =>
    clientIdDraft() ?? state()?.config?.clientId ?? DEFAULT_CLIENT_ID;
  const capsConfig = (): DeepanoBotCapabilitiesConfig =>
    state()?.config?.enabledCapabilities ?? DEFAULT_ENABLED_CAPABILITIES;
  const speedPreset = (): DeepanoBotSpeedGear =>
    state()?.config?.speedPreset ?? DEFAULT_SPEED_PRESET;
  const controlLease = () => state()?.controlLease ?? null;
  const leaseConflict = () => state()?.leaseConflict ?? null;
  const policySyncStatus = () => state()?.policySyncStatus ?? "unknown";

  const statusDotClass = () => {
    if (!enabled()) return "w-2 h-2 rounded-full bg-subtle-text";
    switch (connState()) {
      case "connected":
        return "w-2 h-2 rounded-full bg-verified";
      case "connecting":
      case "reconnecting":
        return "w-2 h-2 rounded-full bg-warning";
      case "error":
        return "w-2 h-2 rounded-full bg-destructive";
      default:
        return "w-2 h-2 rounded-full bg-subtle-text";
    }
  };

  const statusLabel = () => {
    if (!enabled()) return isEn() ? "Disabled" : "已停用";
    if (scanning()) return isEn() ? "Scanning LAN..." : "正在自动扫描局域网...";
    switch (connState()) {
      case "connected":
        return isEn() ? "Connected" : "已自动连接";
      case "connecting":
        return isEn() ? "Connecting..." : "正在连接...";
      case "reconnecting":
        return isEn() ? "Reconnecting..." : "正在重连...";
      case "error":
        return isEn() ? "Connection Error" : "连接异常";
      default:
        return isEn() ? "Disconnected" : "未连接";
    }
  };

  const sourceLabel = () => {
    switch (state()?.connectionSource) {
      case "body_sync":
        return isEn() ? "Auto-synced with Base" : "已跟随底座自动同步";
      case "manual":
        return isEn() ? "Manual Override" : "手动地址覆盖";
      default:
        return isEn() ? "LAN Auto-Discovery" : "局域网自动发现";
    }
  };

  const diagnosticText = () => {
    if (localError()) return localError();
    const uiErr = props.ctx.uiError();
    if (uiErr) return uiErr;
    const failure = props.ctx.lastError();
    if (!failure) return "";
    return `[stage=${failure.stage}${failure.code === undefined ? "" : ` code=${failure.code}`}] ${failure.reason}`;
  };

  const toggleCapability = (key: keyof DeepanoBotCapabilitiesConfig, checked: boolean) => {
    void props.ctx.sendCommand({
      type: "update_capabilities",
      patch: { [key]: checked },
    });
  };

  const setSpeedPreset = (preset: DeepanoBotSpeedGear) => {
    void props.ctx.sendCommand({
      type: "update_config",
      speedPreset: preset,
    });
  };

  const handleSaveManual = () => {
    const cleanHost = hostValue().trim();
    const parsedPort = Number.parseInt(portValue().trim(), 10);
    const cleanClientId = clientIdValue().trim() || DEFAULT_CLIENT_ID;
    if (!cleanHost) {
      localError.set(isEn() ? "Host IP is required" : "请填写机器人主机 IP 地址");
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
      localError.set(isEn() ? "Port must be 1..65535" : "端口必须为 1..65535 的整数");
      return;
    }
    localError.set("");
    const token = tokenDraft().trim();
    void props.ctx
      .sendCommand({
        type: "update_config",
        x5Host: cleanHost,
        x5Port: parsedPort,
        clientId: cleanClientId,
        autoConnect: false,
        ...(token ? { apiToken: token } : {}),
      })
      .then((res) => {
        if (res && !props.ctx.uiError()) {
          hostDraft.set(null);
          portDraft.set(null);
          clientIdDraft.set(null);
          tokenDraft.set("");
          props.ctx.notify(isEn() ? "Manual address saved" : "手动地址已保存并连接");
        }
      });
  };

  const handleSavePlace = () => {
    const clean = placeNameDraft().trim();
    if (!clean) {
      localError.set(isEn() ? "Please enter a place name first" : "请先填写要保存的地点名称");
      return;
    }
    localError.set("");
    void props.ctx
      .sendCommand({
        type: "save_place",
        name: clean,
        useCurrentPose: true,
      })
      .then((res) => {
        if (res && !props.ctx.uiError()) {
          placeNameDraft.set("");
          props.ctx.notify(isEn() ? `Saved place "${clean}"` : `已保存地点「${clean}」`);
        }
      });
  };

  const handleEnrollPerson = () => {
    const clean = enrollNameDraft().trim();
    if (!clean) {
      localError.set(isEn() ? "Please enter a name first" : "请先填写要建档的成员称呼");
      return;
    }
    localError.set("");
    void props.ctx
      .sendCommand({
        type: "enroll_person",
        displayName: clean,
      })
      .then((res) => {
        if (res && !props.ctx.uiError()) {
          enrollNameDraft.set("");
          props.ctx.notify(isEn() ? `Enrollment requested for ${clean}` : `已发起「${clean}」建档采集`);
        }
      });
  };

  const robotState = () => state()?.robotState ?? null;
  const capabilities = () => state()?.capabilities ?? null;
  const places = () => capabilities()?.world_knowledge?.places ?? [];
  const persons = () => capabilities()?.world_knowledge?.persons ?? [];

  const speedReadout = () => {
    const scale = SPEED_GEAR_SCALES[speedPreset()] ?? 0.65;
    const baseLin = capabilities()?.limits?.linear_mps ?? 0.5;
    const hwMaxLin = capabilities()?.chassis_limits?.max_linear_mps ?? 1.0;
    const effLin = (baseLin * scale).toFixed(2);
    const syncTag =
      policySyncStatus() === "synced"
        ? isEn()
          ? " · Policy SSOT Synced"
          : " · 板端策略已同步"
        : policySyncStatus() === "legacy_local"
          ? isEn()
            ? " · Local Fallback (V2.0)"
            : " · 本地模式 (V2.0兼容)"
          : "";
    return isEn()
      ? `Effective cap ${effLin} m/s (Companion max ${baseLin.toFixed(2)} m/s · Chassis max ${hwMaxLin.toFixed(1)} m/s)${syncTag}`
      : `当前有效上限 ${effLin} m/s（伴侣上限 ${baseLin.toFixed(2)} m/s · 底盘物理上限 ${hwMaxLin.toFixed(1)} m/s）${syncTag}`;
  };

  const leaseSummary = () => {
    const conflict = leaseConflict();
    if (conflict) {
      return isEn()
        ? `Held by "${conflict.holder_client_id || "another client"}" (CONTROL_LEASE_HELD)`
        : `控车权正由「${conflict.holder_client_id || "其他客户端"}」持有（CONTROL_LEASE_HELD）`;
    }
    const lease = controlLease();
    if (!lease || !lease.active) {
      return isEn()
        ? `Idle · client_id=${state()?.config?.clientId ?? DEFAULT_CLIENT_ID}`
        : `空闲可随时接管 · client_id=${state()?.config?.clientId ?? DEFAULT_CLIENT_ID}`;
    }
    const rem =
      typeof lease.remaining_sec === "number" ? ` (${lease.remaining_sec.toFixed(0)}s)` : "";
    return isEn()
      ? `Holder: ${lease.holder_client_id}${rem}`
      : `当前持有人：${lease.holder_client_id}${rem}`;
  };

  return (
    <View class={wide() ? "flex-1 min-h-0 flex-row gap-3.5" : "flex-1 min-h-0 gap-3"}>
      {/* 左侧 / 上半区：配置与管理（自动连接、速度档位、高级手动覆盖、人员/地图管理） */}
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <If when={Boolean(diagnosticText())}>
            <Scroll
              testID="petrobot-x5-diagnostic-error"
              class="max-h-24 rounded-xl bg-muted border border-destructive px-3 py-2"
            >
              <View selectable={true}>
                <Text class="text-destructive text-xs font-mono">{diagnosticText()}</Text>
              </View>
            </Scroll>
          </If>

          <Text class="text-foreground text-sm font-bold" role="header">
            {isEn() ? "DeepanoBot Auto-Connection" : "DeepanoBot 自动连接"}
          </Text>

          <View class="flex-row items-center gap-2.5">
            <View class="w-10 h-10 rounded-xl bg-muted items-center justify-center shrink-0">
              <PluginVectorIcon name="sparkles" tone="foreground" size={18} />
            </View>
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
                {`${state()?.config?.x5Host ?? DEFAULT_X5_HOST}:${state()?.config?.x5Port ?? DEFAULT_X5_PORT}`}
              </Text>
              <View class="flex-row items-center gap-1.5">
                <View class={statusDotClass()} />
                <Text testID="petrobot-x5-connection-state" class="text-muted-foreground text-xs font-medium">
                  {`${statusLabel()} · ${sourceLabel()}`}
                </Text>
              </View>
            </View>
          </View>

          <SwitchRow
            testID="deepanobot-auto-connect"
            label={isEn() ? "Auto-sync Base / LAN Discovery" : "自动跟随底座 / 局域网自动发现（免手输）"}
            checked={Boolean(state()?.config?.autoConnect ?? true)}
            disabled={busy() || !enabled()}
            onChange={(checked) => {
              void props.ctx.sendCommand({
                type: "update_config",
                autoConnect: checked,
              });
            }}
          />

          <View class="flex-row flex-wrap items-center gap-2">
            <ActionButton
              testID="deepanobot-auto-discover-btn"
              compact
              kind="primary"
              label={
                scanning()
                  ? isEn()
                    ? "Scanning..."
                    : "扫描中..."
                  : isEn()
                    ? "Auto Scan & Connect"
                    : "自动扫描连接"
              }
              disabled={busy() || scanning() || !enabled()}
              onPress={() => {
                localError.set("");
                void props.ctx.sendCommand({ type: "auto_discover" });
              }}
            />
            <ActionButton
              testID="petrobot-x5-reconnect-btn"
              compact
              label={isEn() ? "Reconnect" : "重新连接"}
              disabled={busy() || !enabled()}
              onPress={() => {
                void props.ctx.sendCommand({ type: "reconnect" });
              }}
            />
            <ActionButton
              testID="petrobot-x5-estop-btn"
              compact
              kind="danger"
              label={isEn() ? "ESTOP" : "紧急停车"}
              disabled={busy() || !enabled()}
              onPress={() => {
                void props.ctx.sendCommand({ type: "estop" });
              }}
            />
          </View>

          <If when={discovered().length > 0}>
            <View class="rounded-xl bg-muted p-2.5 gap-2">
              <Text class="text-foreground text-xs font-semibold">
                {isEn() ? "Discovered Robots" : "局域网已发现设备（点击切换）"}
              </Text>
              <Each of={discovered()} key={(r: DeepanoBotDiscoveredRobot) => `${r.host}:${r.port}`}>
                {(robot: () => DeepanoBotDiscoveredRobot) => (
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-muted-foreground text-xs font-mono flex-1" style={{ numberOfLines: 1 }}>
                      {`${robot().name} (${robot().host}:${robot().port})`}
                    </Text>
                    <ActionButton
                      compact
                      label={isEn() ? "Use" : "连接"}
                      disabled={busy() || !enabled()}
                      onPress={() => {
                        const target = robot();
                        void props.ctx.sendCommand({
                          type: "select_robot",
                          host: target.host,
                          port: target.port,
                        });
                      }}
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* 速度档位设定（ARCH-V3-25 四档，板端 Policy SSOT 双向同步） */}
          <View class="rounded-xl bg-muted p-3 gap-2">
            <Text class="text-foreground text-xs font-bold">
              {isEn() ? "Fixed Speed Gear (Board Policy SSOT)" : "运动速度档位（由人固定，同步板端 Policy SSOT）"}
            </Text>
            <View class="flex-row flex-wrap items-center gap-2">
              <ActionButton
                testID="deepanobot-speed-gentle"
                compact
                kind={speedPreset() === "gentle" ? "primary" : "quiet"}
                label={isEn() ? "Gentle (45%)" : "轻柔 45%"}
                disabled={busy() || !enabled()}
                onPress={() => setSpeedPreset("gentle")}
              />
              <ActionButton
                testID="deepanobot-speed-standard"
                compact
                kind={speedPreset() === "standard" ? "primary" : "quiet"}
                label={isEn() ? "Standard (65%)" : "标准 65%"}
                disabled={busy() || !enabled()}
                onPress={() => setSpeedPreset("standard")}
              />
              <ActionButton
                testID="deepanobot-speed-agile"
                compact
                kind={speedPreset() === "agile" ? "primary" : "quiet"}
                label={isEn() ? "Agile (85%)" : "灵动 85%"}
                disabled={busy() || !enabled()}
                onPress={() => setSpeedPreset("agile")}
              />
              <ActionButton
                testID="deepanobot-speed-high"
                compact
                kind={speedPreset() === "high" ? "primary" : "quiet"}
                label={isEn() ? "High (100%)" : "高速 100%"}
                disabled={busy() || !enabled()}
                onPress={() => setSpeedPreset("high")}
              />
            </View>
            <Text class="text-muted-foreground text-xs font-mono">{speedReadout()}</Text>
          </View>

          {/* 多端控车租约共存状态（ARCH-V3-25） */}
          <View
            class={
              leaseConflict()
                ? "rounded-xl bg-muted border border-warning p-3 gap-2"
                : "rounded-xl bg-muted p-3 gap-2"
            }
          >
            <Text class="text-foreground text-xs font-bold">
              {isEn() ? "Multi-Client Control Lease" : "多客户端控车租约（ESTOP 永不拦截）"}
            </Text>
            <Text testID="deepanobot-lease-status" class="text-muted-foreground text-xs font-mono">
              {leaseSummary()}
            </Text>
            <If when={isConnected()}>
              <View class="flex-row flex-wrap items-center gap-2">
                <ActionButton
                  testID="deepanobot-lease-takeover-btn"
                  compact
                  kind={leaseConflict() ? "primary" : "quiet"}
                  label={isEn() ? "Force Takeover" : "强制接管控车权"}
                  disabled={busy() || !enabled()}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "acquire_lease", forceTakeover: true });
                  }}
                />
                <ActionButton
                  testID="deepanobot-lease-release-btn"
                  compact
                  kind="quiet"
                  label={isEn() ? "Release Lease" : "释放租约"}
                  disabled={busy() || !enabled()}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "release_lease" });
                  }}
                />
                <ActionButton
                  testID="deepanobot-sync-policy-btn"
                  compact
                  kind="quiet"
                  label={isEn() ? "Sync Policy" : "同步板端策略"}
                  disabled={busy() || !enabled()}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "sync_policy" });
                  }}
                />
              </View>
            </If>
          </View>

          {/* 高级手动覆盖（默认折叠，免去日常手输地址） */}
          <View class="gap-2">
            <ActionButton
              testID="deepanobot-toggle-manual"
              compact
              label={
                showManualOverride()
                  ? isEn()
                    ? "Hide Advanced Manual Address"
                    : "收起高级手动地址设置"
                  : isEn()
                    ? "Advanced: Manual Address / Token"
                    : "高级：手动覆盖地址 / Token（可选）"
              }
              onPress={() => showManualOverride.set(!showManualOverride())}
            />
            <If when={showManualOverride()}>
              <View class="rounded-xl border border-border bg-muted p-3 gap-2.5">
                <TextField
                  testID="petrobot-x5-host"
                  compact
                  mono
                  label={isEn() ? "Robot Host (IP)" : "手动主机地址"}
                  value={hostValue()}
                  onChange={(val) => {
                    hostDraft.set(val);
                    if (localError()) localError.set("");
                  }}
                  placeholder={DEFAULT_X5_HOST}
                />
                <TextField
                  testID="petrobot-x5-port"
                  compact
                  mono
                  label={isEn() ? "EBC-v1 Port" : "EBC-v1 端口"}
                  value={portValue()}
                  onChange={(val) => {
                    portDraft.set(val);
                    if (localError()) localError.set("");
                  }}
                  placeholder={String(DEFAULT_X5_PORT)}
                />
                <TextField
                  testID="petrobot-x5-client-id"
                  compact
                  mono
                  label={isEn() ? "Client ID (Control Lease)" : "客户端标识 (client_id)"}
                  value={clientIdValue()}
                  onChange={(val) => clientIdDraft.set(val)}
                  placeholder={DEFAULT_CLIENT_ID}
                />
                <TextField
                  testID="petrobot-x5-token"
                  compact
                  mono
                  label={
                    isEn()
                      ? `API Token (optional${state()?.config?.hasApiToken ? ", configured" : ""})`
                      : `API Token（可选${state()?.config?.hasApiToken ? "，已配置" : ""}）`
                  }
                  value={tokenDraft()}
                  onChange={(val) => tokenDraft.set(val)}
                  placeholder={isEn() ? "Leave blank to keep existing" : "留空保持现有凭据"}
                />
                <ActionButton
                  testID="petrobot-x5-save-btn"
                  compact
                  kind="primary"
                  label={isEn() ? "Save Manual Address" : "保存并连接"}
                  disabled={busy() || !enabled()}
                  onPress={handleSaveManual}
                />
              </View>
            </If>
          </View>
        </Scroll>
      </View>

      {/* 右侧 / 下半区：连接后能力勾选 + 实时状态与人员/地图概览 */}
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <Text class="text-foreground text-sm font-bold" role="header">
            {isEn() ? "Enabled MCP & Companion Capabilities" : "已启用能力勾选（连接后按需开放给 AI）"}
          </Text>

          <If when={!isConnected()}>
            <Text class="text-muted-foreground text-xs">
              {isEn()
                ? "Connect to DeepanoBot first (auto-sync or scan). Toggles below take effect immediately once connected."
                : "连接 DeepanoBot 后以下开关实时生效；未勾选的 MCP 能力不会暴露给语音和任务 Agent。"}
            </Text>
          </If>

          {/* 基础安全与只读感知 */}
          <View class="rounded-xl bg-muted p-3 gap-1.5">
            <Text class="text-foreground text-xs font-bold">
              {isEn() ? "0. Core Safety & Telemetry" : "0. 基础安全与只读感知"}
            </Text>
            <SwitchRow
              testID="deepanobot-cap-query-state"
              variant="flat"
              label={
                isEn()
                  ? "Query Robot State & Knowledge (Locked ON)"
                  : "查询实时状态 / 电量 / 已知地点与成员（安全基线锁定）"
              }
              checked={true}
              disabled={true}
              onChange={() => {}}
            />
            <SwitchRow
              testID="deepanobot-cap-safety-stop"
              variant="flat"
              showDivider={false}
              label={
                isEn()
                  ? "Emergency Stop & Local Stop Bailout (Locked ON)"
                  : "紧急停车（ESTOP）与语音本地喊停直通（安全基线锁定）"
              }
              checked={true}
              disabled={true}
              onChange={() => {}}
            />
          </View>

          {/* 直接底盘动作 & 联动 */}
          <View class="rounded-xl bg-muted p-3 gap-1.5">
            <Text class="text-foreground text-xs font-bold">
              {isEn() ? "1. Direct Chassis & Somatic" : "1. 直接底盘动作与体感联动"}
            </Text>
            <SwitchRow
              testID="deepanobot-cap-direct-express"
              variant="flat"
              label={isEn() ? "Bounded Express Micro-Motions" : "伴侣微动作表达（扭一扭/凑近/转向，受防撞保护）"}
              checked={capsConfig().directExpress}
              disabled={busy() || !enabled()}
              onChange={(checked) => toggleCapability("directExpress", checked)}
            />
            <SwitchRow
              testID="petrobot-x5-face-tracking"
              variant="flat"
              label={isEn() ? "Front-Camera Face Micro-Turn" : "前置摄像头人脸微转（默认开）"}
              checked={Boolean(state()?.config?.enableFaceTracking ?? true)}
              disabled={busy() || !enabled()}
              onChange={(checked) => {
                void props.ctx.sendCommand({
                  type: "update_config",
                  enableFaceTracking: checked,
                });
              }}
            />
            <SwitchRow
              testID="deepanobot-cap-somatic-events"
              variant="flat"
              showDivider={false}
              label={isEn() ? "Somatic Expression & Voice Alerts" : "体感事件反馈（抱起/撞障/低电自动表情提醒）"}
              checked={capsConfig().somaticEvents}
              disabled={busy() || !enabled()}
              onChange={(checked) => toggleCapability("somaticEvents", checked)}
            />
          </View>

          {/* 切换模式 / 基于地图（只读底图） / 室外无图巡游 */}
          <View class="rounded-xl bg-muted p-3 gap-1.5">
            <Text class="text-foreground text-xs font-bold">
              {isEn() ? "2. Mode, Map & Mapless Autonomy" : "2. 切模式 / 有图导航 / 无图巡游（按需勾选）"}
            </Text>
            <SwitchRow
              testID="deepanobot-cap-mode-switch"
              variant="flat"
              label={isEn() ? "Safe Mode Switch (interact / idle)" : "切换模式类：安全切态（伴侣待命 / 静默休眠）"}
              checked={capsConfig().modeSwitch}
              disabled={busy() || !enabled()}
              onChange={(checked) => toggleCapability("modeSwitch", checked)}
            />
            <SwitchRow
              testID="deepanobot-cap-map-nav"
              variant="flat"
              label={isEn() ? "Map-Based Navigation (read-only map)" : "基于地图类（底图只读）：导航至已知地点"}
              checked={capsConfig().mapNav}
              disabled={busy() || !enabled()}
              onChange={(checked) => toggleCapability("mapNav", checked)}
            />
            <SwitchRow
              testID="deepanobot-cap-mapless-follow"
              variant="flat"
              showDivider={false}
              label={isEn() ? "Outdoor / Mapless Person Follow" : "室外 / 无图巡游类：无图跟人走"}
              checked={capsConfig().maplessFollow}
              disabled={busy() || !enabled()}
              onChange={(checked) => toggleCapability("maplessFollow", checked)}
            />
          </View>

          {/* 底盘实时状态与人员/地图概览 */}
          <Text class="text-foreground text-sm font-bold" role="header">
            {isEn() ? "Live Status, Places & Persons" : "底盘实时状态 · 地图与人员概览"}
          </Text>

          <View class="rounded-xl bg-muted p-3 gap-1">
            <Text class="text-foreground text-xs font-mono">
              {`mode=${robotState()?.active_mode ?? "OFFLINE"} · guard=${robotState()?.guard_state ?? "UNKNOWN"}`}
            </Text>
            <Text class="text-muted-foreground text-xs font-mono">
              {`battery=${
                typeof robotState()?.battery_pct === "number" && robotState()!.battery_pct >= 0
                  ? `${robotState()!.battery_pct}%`
                  : "N/A"
              } · estop=${robotState()?.estop ? "ON" : "OFF"}`}
            </Text>
          </View>

          <View class="rounded-xl bg-muted p-3 gap-2">
            <Text class="text-foreground text-xs font-semibold">
              {isEn() ? "Known Map Places (Management Plane)" : "已知语义地点（支持保存当前位置）"}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {places().length > 0 ? places().join("、") : isEn() ? "None" : "暂无已标注地点"}
            </Text>
            <If when={isConnected()}>
              <View class="flex-row items-center gap-2">
                <View class="flex-1 min-w-0">
                  <TextField
                    testID="deepanobot-place-name"
                    compact
                    value={placeNameDraft()}
                    onChange={(val) => placeNameDraft.set(val)}
                    placeholder={isEn() ? "Place name (current pose)" : "输入地点名（保存当前位姿）"}
                  />
                </View>
                <ActionButton
                  testID="deepanobot-save-place-btn"
                  compact
                  label={isEn() ? "Save" : "保存地点"}
                  disabled={busy() || !enabled()}
                  onPress={handleSavePlace}
                />
              </View>
            </If>
          </View>

          <View class="rounded-xl bg-muted p-3 gap-2">
            <Text class="text-foreground text-xs font-semibold">
              {isEn() ? "Person Profiles (Manual Enrollment)" : "人员配置（手动建档，避免聊天误触发）"}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {persons().length > 0
                ? persons()
                    .map((p) => (p.name ? `${p.name} (${p.id})` : p.id))
                    .join("、")
                : isEn()
                  ? "None"
                  : "暂无已建档成员"}
            </Text>
            <If when={isConnected()}>
              <View class="flex-row items-center gap-2">
                <View class="flex-1 min-w-0">
                  <TextField
                    testID="deepanobot-enroll-name"
                    compact
                    value={enrollNameDraft()}
                    onChange={(val) => enrollNameDraft.set(val)}
                    placeholder={isEn() ? "Person name (stand in front)" : "输入成员称呼（请站在车前）"}
                  />
                </View>
                <ActionButton
                  testID="deepanobot-enroll-btn"
                  compact
                  label={isEn() ? "Enroll" : "开始建档"}
                  disabled={busy() || !enabled()}
                  onPress={handleEnrollPerson}
                />
              </View>
            </If>
          </View>
        </Scroll>
      </View>
    </View>
  );
}
