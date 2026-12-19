import { Scroll, signal, Text, View } from "nsh";
import { ActionButton, TextField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { DeepanoHubCommand, DeepanoHubState } from "../contracts";

function formatHubError(raw: string | null): string {
  const msg = String(raw ?? "");
  if (msg.includes("reset_window_closed")) return "请将小嘀断电重启后 3 分钟内再试（或连机器人热点）";
  if (msg.includes("invalid_setup_code")) return "初始密码不正确（出厂默认 000000）";
  if (msg.includes("invalid_pair_code")) return "配对码不正确或已失效，请在主人手机重新生成";
  if (msg.includes("pair_code_expired")) return "配对码已过期（2 分钟有效），请重新生成";
  if (msg.includes("already_claimed")) return "小嘀已有主人，请改用主人手机生成的 8 位配对码点「配对加入」";
  if (msg.includes("rate_limited")) return "输错次数过多，请 15 分钟后再试";
  if (msg.includes("tls_required")) return "请使用安全地址（端口号 18443）进行配对";
  if (msg.includes("ERR_TLS_PIN_MISMATCH")) return "安全证书已变化，若重装过 Hub 请先点「重置指纹」";
  if (msg.includes("4401")) return "登录已失效或设备已被移除，请重新配对";
  return msg || "连接失败，请检查地址与网络";
}

export function DeepanoSettingsView(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
}) {
  const labelDraft = signal("");
  const urlDraft = signal("");
  const pairCodeDraft = signal("");
  const fallbackDraft = signal("");
  const pinDraft = signal("");
  const tokenDraft = signal("");
  const showAdvanced = signal(false);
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
    if (s.connectionState === "error") return `连接异常：${formatHubError(s.lastError)}`;
    return s.hosts.length > 0 ? "已断开" : "未连接";
  };

  const handlePair = (mode: "pair" | "claim") => {
    const url = urlDraft().trim();
    const code = pairCodeDraft().trim();
    if (!url) {
      localErr.set("请输入小嘀地址（如 192.168.3.44:18443）");
      return;
    }
    if (!code) {
      localErr.set(mode === "claim" ? "请输入 6 位初始密码（默认 000000）" : "请输入主人手机上的 8 位配对码");
      return;
    }
    localErr.set("");
    pairCodeDraft.set("");
    const fallbacks = fallbackDraft()
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    void props.ctx
      .sendCommand({
        type: "pair_host",
        mode,
        code,
        label: labelDraft().trim(),
        primaryWsUrl: url,
        fallbackWsUrls: fallbacks,
        tlsPinnedSha256: pinDraft().trim() || undefined,
        activate: true,
      })
      .then(() => {
        props.ctx.notify(mode === "claim" ? "正在进行首次绑定..." : "正在配对连接...");
      })
      .catch((err) => localErr.set(formatHubError(err instanceof Error ? err.message : String(err))));
  };

  const handleSave = () => {
    const url = urlDraft().trim();
    if (!url) {
      localErr.set("请输入小嘀地址（如 192.168.3.44:18443）");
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
        tlsPinnedSha256: pinDraft().trim() || undefined,
        activate: true,
      })
      .then(() => {
        tokenDraft.set("");
        props.ctx.notify("已保存并切换 Hub 主机");
      })
      .catch((err) => localErr.set(formatHubError(err instanceof Error ? err.message : String(err))));
  };

  return (
    <View class="flex-1 flex-row gap-3 min-h-0">
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <Text class="text-foreground text-sm font-bold" role="header">
            连接小嘀机器人
          </Text>
          <Text class="text-muted-foreground text-xs">
            已有主人请在「小嘀家 → 设置 → 家庭成员与设备」生成 8 位配对码后点「配对加入」；全新未绑定小嘀请填默认 000000 点「首次绑定」（需开机 3 分钟内）。
          </Text>
          <TextField
            label="小嘀地址"
            value={urlDraft()}
            onChange={(v) => urlDraft.set(v)}
            placeholder="192.168.3.44:18443"
            mono
          />
          <TextField
            label="配对码 / 初始密码"
            value={pairCodeDraft()}
            onChange={(v) => pairCodeDraft.set(v)}
            placeholder="8 位配对码，或首次绑定填 000000"
            mono
          />
          <If when={Boolean(localErr())}>
            <Text class="text-destructive text-xs">{localErr()}</Text>
          </If>
          <View class="flex-row gap-2">
            <ActionButton label="配对加入" kind="primary" compact busy={busy()} onPress={() => handlePair("pair")} />
            <ActionButton label="首次绑定" compact busy={busy()} onPress={() => handlePair("claim")} />
          </View>

          <View class="flex-row gap-2">
            <ActionButton
              label={showAdvanced() ? "收起高级选项" : "高级选项（名称 / 令牌 / 证书）"}
              compact
              kind="quiet"
              onPress={() => showAdvanced.set(!showAdvanced())}
            />
          </View>

          <If when={showAdvanced()}>
            <View class="gap-2.5">
              <TextField
                label="备注名称"
                value={labelDraft()}
                onChange={(v) => labelDraft.set(v)}
                placeholder="例如：客厅小嘀"
              />
              <TextField
                label="备用地址（逗号分隔，可填 .local）"
                value={fallbackDraft()}
                onChange={(v) => fallbackDraft.set(v)}
                placeholder="ubuntu.local:18443"
                mono
              />
              <TextField
                label="安全证书指纹（留空首次自动信任）"
                value={pinDraft()}
                onChange={(v) => pinDraft.set(v)}
                placeholder="64 位 SHA-256 指纹"
                mono
              />
              <TextField
                label="手动访问令牌（工程调试）"
                value={tokenDraft()}
                onChange={(v) => tokenDraft.set(v)}
                placeholder="留空则保持不变"
                masked
                revealable
                mono
              />
              <ActionButton label="用令牌保存并连接" compact busy={busy()} onPress={handleSave} />
            </View>
          </If>
        </Scroll>
      </View>

      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <Text class="text-foreground text-sm font-bold" role="header">
            连接状态与已保存主机
          </Text>
          <View class="rounded-xl bg-background p-2.5 gap-1">
            <Text class="text-foreground text-xs font-medium">{statusText()}</Text>
            <Text class="text-muted-foreground text-xs">
              {`LOOI 底座：${st().bleYielded ? "已连接（已自动退让）" : "未连接（由小嘀接管）"}`}
            </Text>
            <View class="flex-row gap-2">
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
          </View>

          <If
            when={st().hosts.length > 0}
            else={<Text class="text-muted-foreground text-xs">尚未添加小嘀主机，请在左侧输入地址和配对码。</Text>}
          >
            <View class="gap-1.5">
              <Each of={st().hosts} key={(h) => h.id}>
                {(h) => (
                  <View class="rounded-xl border border-border bg-background p-2.5 gap-1.5">
                    <Text class="text-foreground text-xs font-semibold">{h().label}</Text>
                    <Text class="text-muted-foreground text-xs font-mono" style={{ numberOfLines: 1 }}>
                      {h().primaryWsUrl}
                    </Text>
                    <If when={Boolean(h().tlsPinnedSha256)}>
                      <Text class="text-muted-foreground text-xs font-mono" style={{ numberOfLines: 1 }}>
                        {`已绑定安全证书：${(h().tlsPinnedSha256 ?? "").slice(0, 12)}...`}
                      </Text>
                    </If>
                    <View class="flex-row gap-1.5">
                      <ActionButton
                        label={h().id === st().activeHostId ? "当前使用" : "切换"}
                        compact
                        kind={h().id === st().activeHostId ? "primary" : "quiet"}
                        disabled={busy() || h().id === st().activeHostId}
                        onPress={() => void props.ctx.sendCommand({ type: "select_host", hostId: h().id })}
                      />
                      <If when={Boolean(h().tlsPinnedSha256)}>
                        <ActionButton
                          label="重置指纹"
                          compact
                          kind="quiet"
                          disabled={busy()}
                          onPress={() =>
                            void props.ctx
                              .sendCommand({ type: "clear_tls_pin", hostId: h().id })
                              .then(() => props.ctx.notify("已清除保存的安全证书指纹"))
                          }
                        />
                      </If>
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
