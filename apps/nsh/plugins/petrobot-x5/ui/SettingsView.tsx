import { Scroll, signal, Text, View, windowSize } from "nsh";
import { ActionButton, SwitchRow, TextField } from "../../../ui/Controls";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  DEFAULT_X5_HOST,
  DEFAULT_X5_PORT,
  type PetRobotX5Command,
  type PetRobotX5State,
} from "../contracts";

export function PetRobotX5SettingsView(props: {
  ctx: PluginViewContext<PetRobotX5State, PetRobotX5Command>;
}) {
  const hostDraft = signal<string | null>(null);
  const portDraft = signal<string | null>(null);
  const tokenDraft = signal("");
  const localError = signal("");

  const isEn = () => props.ctx.locale() === "en-US";
  const wide = () => windowSize().width >= 600;
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();
  const connState = () => state()?.connectionState ?? "disconnected";

  const hostValue = () => hostDraft() ?? state()?.config?.x5Host ?? DEFAULT_X5_HOST;
  const portValue = () => portDraft() ?? String(state()?.config?.x5Port ?? DEFAULT_X5_PORT);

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
    switch (connState()) {
      case "connected":
        return isEn() ? "Connected (EBC-v1)" : "已连接（EBC-v1）";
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

  const diagnosticText = () => {
    if (localError()) return localError();
    const uiErr = props.ctx.uiError();
    if (uiErr) return uiErr;
    const failure = props.ctx.lastError();
    if (!failure) return "";
    return `[stage=${failure.stage}${failure.code === undefined ? "" : ` code=${failure.code}`}] ${failure.reason}`;
  };

  const handleSave = () => {
    const cleanHost = hostValue().trim();
    const parsedPort = Number.parseInt(portValue().trim(), 10);
    if (!cleanHost) {
      localError.set(isEn() ? "X5 Host is required" : "请填写 X5 主机 IP 地址");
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
        ...(token ? { apiToken: token } : {}),
      })
      .then((res) => {
        if (res && !props.ctx.uiError()) {
          hostDraft.set(null);
          portDraft.set(null);
          tokenDraft.set("");
          props.ctx.notify(isEn() ? "X5 settings saved" : "X5 连接配置已保存");
        }
      });
  };

  const robotState = () => state()?.robotState ?? null;
  const places = () => state()?.capabilities?.world_knowledge?.places ?? [];
  const persons = () => state()?.capabilities?.world_knowledge?.persons ?? [];

  return (
    <View class={wide() ? "flex-1 min-h-0 flex-row gap-3.5" : "flex-1 min-h-0 gap-3"}>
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
            {isEn() ? "PetRobot X5 Connection" : "PetRobot X5 连接配置"}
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
                  {statusLabel()}
                </Text>
              </View>
            </View>
          </View>

          <TextField
            testID="petrobot-x5-host"
            compact
            mono
            label={isEn() ? "X5 Host (IP)" : "X5 主机地址"}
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

          <SwitchRow
            testID="petrobot-x5-face-tracking"
            label={isEn() ? "Front-Camera Face Micro-Turn (±8° deadband)" : "前置人脸微转（±8° 死区 / 400ms 冷却）"}
            checked={Boolean(state()?.config?.enableFaceTracking ?? true)}
            disabled={busy() || !enabled()}
            onChange={(checked) => {
              void props.ctx.sendCommand({
                type: "update_config",
                enableFaceTracking: checked,
              });
            }}
          />

          <View class="flex-row flex-wrap items-center gap-2">
            <ActionButton
              testID="petrobot-x5-save-btn"
              compact
              kind="primary"
              label={isEn() ? "Save & Connect" : "保存并连接"}
              disabled={busy() || !enabled()}
              onPress={handleSave}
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
        </Scroll>
      </View>

      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <Text class="text-foreground text-sm font-bold" role="header">
            {isEn() ? "Live Robot Telemetry" : "底盘实时状态"}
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

          <View class="rounded-xl bg-muted p-3 gap-1">
            <Text class="text-foreground text-xs font-semibold">
              {isEn() ? "Known Places" : "已知房间列表"}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {places().length > 0 ? places().join(", ") : isEn() ? "None" : "暂无"}
            </Text>
          </View>

          <View class="rounded-xl bg-muted p-3 gap-1">
            <Text class="text-foreground text-xs font-semibold">
              {isEn() ? "Enrolled Persons" : "已建档家庭成员"}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {persons().length > 0
                ? persons()
                    .map((p) => (p.name ? `${p.name} (${p.id})` : p.id))
                    .join(", ")
                : isEn()
                  ? "None"
                  : "暂无"}
            </Text>
          </View>
        </Scroll>
      </View>
    </View>
  );
}
