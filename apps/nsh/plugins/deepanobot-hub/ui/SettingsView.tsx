import { Scroll, signal, Text, View } from "nsh";
import { ActionButton, TextField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { DeepanoHubCommand, DeepanoHubState } from "../contracts";

export function DeepanoSettingsView(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
}) {
  const labelDraft = signal("");
  const urlDraft = signal("");
  const fallbackDraft = signal("");
  const tokenDraft = signal("");
  const localErr = signal("");

  const st = () => props.ctx.state();
  const busy = () => props.ctx.busy();

  const statusText = () => {
    const s = st();
    if (s.connectionState === "connected") {
      return `已连接 · ${s.activeConnectedUrl ?? ""}${s.rttMs !== null ? ` (${s.rttMs} ms)` : ""}`;
    }
    if (s.connectionState === "backgrounded") return "后台休眠";
    if (s.connectionState === "reconnecting") return "正在重连...";
    if (s.connectionState === "connecting") return "连接中...";
    if (s.connectionState === "error") return `连接异常：${s.lastError ?? ""}`;
    return s.hosts.length > 0 ? "已断开" : "未配对";
  };

  const handleSave = () => {
    const url = urlDraft().trim();
    if (!url) {
      localErr.set("请输入 Hub 地址（如 192.168.2.37:18100）");
      return;
    }
    localErr.set("");
    const fallbacks = fallbackDraft()
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    void props.ctx
      .sendCommand({
        type: "save_host",
        label: labelDraft().trim(),
        primaryWsUrl: url,
        fallbackWsUrls: fallbacks,
        token: tokenDraft().trim() || undefined,
        activate: true,
      })
      .then(() => {
        tokenDraft.set("");
        props.ctx.notify("已保存并切换 Hub 主机");
      })
      .catch((err) => localErr.set(err instanceof Error ? err.message : String(err)));
  };

  return (
    <View class="flex-1 flex-row gap-3 min-h-0">
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <Text class="text-foreground text-sm font-bold" role="header">
            添加或更新 Edge Hub
          </Text>
          <TextField
            label="名称"
            value={labelDraft()}
            onChange={(v) => labelDraft.set(v)}
            placeholder="例如：客厅 X5 Hub"
          />
          <TextField
            label="主地址（推荐局域网 IPv4 ws://）"
            value={urlDraft()}
            onChange={(v) => urlDraft.set(v)}
            placeholder="ws://192.168.2.37:18100/ws/hub/v1"
            mono
          />
          <TextField
            label="备用地址（逗号分隔，可填 .local）"
            value={fallbackDraft()}
            onChange={(v) => fallbackDraft.set(v)}
            placeholder="ws://x5-1.local:18100/ws/hub/v1"
            mono
          />
          <TextField
            label="HUB_API_TOKEN（存入系统密钥库）"
            value={tokenDraft()}
            onChange={(v) => tokenDraft.set(v)}
            placeholder="留空则保持不变或免密回环"
            masked
            revealable
            mono
          />
          <If when={Boolean(localErr())}>
            <Text class="text-destructive text-xs">{localErr()}</Text>
          </If>
          <View class="flex-row gap-2">
            <ActionButton label="保存并连接" kind="primary" compact busy={busy()} onPress={handleSave} />
            <ActionButton
              label="重连"
              compact
              disabled={busy() || st().hosts.length === 0}
              onPress={() => void props.ctx.sendCommand({ type: "connect" })}
            />
            <ActionButton
              label="断开"
              compact
              disabled={busy() || st().connectionState !== "connected"}
              onPress={() => void props.ctx.sendCommand({ type: "disconnect" })}
            />
          </View>
        </Scroll>
      </View>

      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <Text class="text-foreground text-sm font-bold" role="header">
            连接状态与多主机管理
          </Text>
          <View class="rounded-xl bg-background p-2.5 gap-1">
            <Text class="text-foreground text-xs font-medium">{statusText()}</Text>
            <Text class="text-muted-foreground text-xs font-mono">
              {`device_id: ${st().deviceId} · bulk: ${st().bulkConnected ? "open" : "idle"}`}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {`LOOI BLE 底座：${st().bleYielded ? "已连接（已自动退让）" : "未连接（由 Hub 接管）"}`}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {`vision.person-tracker：${st().visionAvailable ? "可用" : "未安装/可选"}`}
            </Text>
          </View>

          <If
            when={st().hosts.length > 0}
            else={<Text class="text-muted-foreground text-xs">尚未保存 Hub 主机。</Text>}
          >
            <View class="gap-1.5">
              <Each of={st().hosts} key={(h) => h.id}>
                {(h) => (
                  <View class="rounded-xl border border-border bg-background p-2.5 gap-1.5">
                    <Text class="text-foreground text-xs font-semibold">{h().label}</Text>
                    <Text class="text-muted-foreground text-xs font-mono" style={{ numberOfLines: 1 }}>
                      {h().primaryWsUrl}
                    </Text>
                    <View class="flex-row gap-1.5">
                      <ActionButton
                        label={h().id === st().activeHostId ? "当前使用" : "切换"}
                        compact
                        kind={h().id === st().activeHostId ? "primary" : "quiet"}
                        disabled={busy() || h().id === st().activeHostId}
                        onPress={() => void props.ctx.sendCommand({ type: "select_host", hostId: h().id })}
                      />
                      <ActionButton
                        label="删除"
                        compact
                        kind="danger"
                        disabled={busy()}
                        onPress={() => void props.ctx.sendCommand({ type: "delete_host", hostId: h().id })}
                      />
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={st().robots.length > 1}>
            <View class="gap-1.5">
              <Text class="text-foreground text-xs font-semibold">切换当前机器人</Text>
              <Each of={st().robots} key={(r) => r.id}>
                {(r) => (
                  <ActionButton
                    label={`${r().name} (${r().connected ? "在线" : "离线"})`}
                    compact
                    kind={r().isActive ? "primary" : "quiet"}
                    onPress={() => void props.ctx.sendCommand({ type: "select_robot", robotId: r().id })}
                  />
                )}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </View>
  );
}
