import { Scroll, signal, Text, View } from "nsh";
import { ActionButton, TextField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { DeepanoHubCommand, DeepanoHubState } from "../contracts";

function formatRoleLabel(role: string | null): string {
  if (role === "parent_admin") return "主人（管理员）";
  if (role === "member") return "家庭成员";
  if (role === "child") return "儿童";
  if (role === "ai_agent") return "AI 助手";
  return "";
}

function formatHubError(raw: string | null): string {
  const msg = String(raw ?? "");
  if (msg.includes("join_pin_required")) return "这台小嘀尚未激活，请在下方设置你的 8 位数字主人密码后再点「连接」";
  if (msg.includes("reset_window_closed")) return "请将小嘀断电重启后 3 分钟内再试（或连机器人热点）";
  if (msg.includes("invalid_setup_code")) return "初始码不正确（出厂默认 000000，贴纸机请核对机身贴纸）";
  if (msg.includes("invalid_pair_code")) return "密码或邀请码不正确，请检查后重试";
  if (msg.includes("pair_code_expired")) return "一次性邀请码已过期（2 分钟有效），请在管理员设备重新生成";
  if (msg.includes("already_claimed")) return "小嘀已激活，请直接输入你的 8 位主人密码点「连接」";
  if (msg.includes("device_already_active")) return "设备标识冲突，请重新点「连接」重试";
  if (msg.includes("invalid_pair_auth")) return "密码格式不正确，请确认 8 位主人密码或初始码 000000";
  if (msg.includes("rate_limited")) return "输错次数过多，请 15 分钟后再试";
  if (msg.includes("tls_required")) return "请使用安全连接（直接填 IP 即可，或指定端口 18443）";
  if (msg.includes("ERR_TLS_PIN_MISMATCH")) return "安全证书已变化，若重装过系统请先点「重置指纹」";
  if (msg.includes("device_revoked")) return "此设备已被主人移除，请重新输入 8 位主人密码连接";
  if (msg.includes("pairing_reset")) return "小嘀已重置绑定，请使用新的 8 位主人密码重新连接";
  if (msg.includes("4401")) return "登录已失效或凭据不匹配，请重新输入 8 位主人密码连接";
  if (msg.includes("4403")) return "当前设备连接数已达上限，请稍后再试";
  if (msg.includes("timeout") || msg.includes("Timeout")) return "连接超时，请确认手机与小嘀在同一 Wi-Fi 下且地址正确";
  if (msg.includes("connect") || msg.includes("Connect") || msg.includes("refused")) return "无法连接到小嘀，请检查地址与小嘀电源";
  return "连接失败，请检查地址、网络与密码";
}

export function DeepanoSettingsView(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
}) {
  const labelDraft = signal("");
  const urlDraft = signal("");
  const pairCodeDraft = signal("");
  const joinPinDraft = signal("");
  const firstTimeHint = signal(false);
  const dismissedJoinPinErr = signal("");
  const fallbackDraft = signal("");
  const pinDraft = signal("");
  const tokenDraft = signal("");
  const showAdvanced = signal(false);
  const localErr = signal("");

  const st = () => props.ctx.state();
  const busy = () => props.ctx.busy();

  const needsJoinPinInput = () => {
    const clean = pairCodeDraft().replace(/\D+/g, "");
    const rawErr = String(st().lastError ?? "");
    const errNeedsPin = rawErr.includes("join_pin_required") && rawErr !== dismissedJoinPinErr();
    return firstTimeHint() || clean === "000000" || errNeedsPin;
  };

  const statusText = () => {
    const s = st();
    if (s.connectionState === "connected") {
      const role = formatRoleLabel(s.selfRole);
      const rtt = s.rttMs !== null ? ` (${s.rttMs} ms)` : "";
      return `已连接${role ? ` · ${role}` : ""}${rtt}`;
    }
    if (s.connectionState === "backgrounded") return "后台休眠";
    if (s.connectionState === "reconnecting") return "正在重连...";
    if (s.connectionState === "connecting") return "连接中...";
    if (s.connectionState === "error") return `连接异常：${formatHubError(s.lastError)}`;
    return s.hosts.length > 0 ? "已断开" : "未连接";
  };

  const handleConnect = () => {
    const url = urlDraft().trim();
    const code = pairCodeDraft().trim().replace(/[\s-]+/g, "");
    const joinPin = joinPinDraft().replace(/\D+/g, "");
    if (!url) {
      localErr.set("请输入小嘀地址（如 192.168.3.44）");
      return;
    }
    if (!code) {
      localErr.set("请输入 8 位主人密码，或首次激活初始码 000000");
      return;
    }
    if (needsJoinPinInput() && joinPin.length !== 8) {
      localErr.set("首次激活请设置一个 8 位纯数字主人密码");
      return;
    }
    localErr.set("");
    const fallbacks = fallbackDraft()
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    void props.ctx
      .sendCommand({
        type: "pair_host",
        mode: "auto",
        code,
        ...(joinPin ? { joinPin } : {}),
        label: labelDraft().trim(),
        primaryWsUrl: url,
        fallbackWsUrls: fallbacks,
        tlsPinnedSha256: pinDraft().trim() || undefined,
        activate: true,
      })
      .then(() => {
        pairCodeDraft.set("");
        joinPinDraft.set("");
        firstTimeHint.set(false);
        dismissedJoinPinErr.set("");
        props.ctx.notify("正在连接小嘀...");
      })
      .catch((err) => localErr.set(err instanceof Error && /[\u4e00-\u9fa5]/.test(err.message) ? err.message : formatHubError(String(err))));
  };

  const handleSave = () => {
    const url = urlDraft().trim();
    if (!url) {
      localErr.set("请输入小嘀地址（如 192.168.3.44）");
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
        props.ctx.notify("已保存并切换小嘀主机");
      })
      .catch((err) => localErr.set(err instanceof Error && /[\u4e00-\u9fa5]/.test(err.message) ? err.message : formatHubError(String(err))));
  };

  return (
    <View class="flex-1 flex-row gap-3 min-h-0">
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <Text class="text-foreground text-sm font-bold" role="header">
            连接小嘀机器人
          </Text>
          <Text class="text-muted-foreground text-xs">
            直接填小嘀 IP 与你的 8 位主人密码（或家人邀请码）点「连接」即可；全新未激活小嘀请填默认 000000 并设置自己的 8 位密码（通电 3 分钟内）。
          </Text>
          <TextField
            label="小嘀地址"
            value={urlDraft()}
            onChange={(v) => urlDraft.set(v)}
            placeholder="192.168.3.44"
            mono
          />
          <TextField
            label="8 位密码 / 初始码"
            value={pairCodeDraft()}
            onChange={(v) => pairCodeDraft.set(v)}
            placeholder="8 位主人密码，或首次填 000000"
            masked
            revealable
            mono
          />
          <If when={needsJoinPinInput()}>
            <TextField
              label="设置 8 位数字主人密码"
              value={joinPinDraft()}
              onChange={(v) => joinPinDraft.set(v.replace(/\D+/g, "").slice(0, 8))}
              placeholder="任意 8 位数字（以后所有设备通用）"
              masked
              revealable
              mono
            />
          </If>
          <If when={Boolean(localErr())}>
            <Text class="text-destructive text-xs">{localErr()}</Text>
          </If>
          <View class="flex-row gap-2">
            <ActionButton label="连接" kind="primary" compact busy={busy()} onPress={handleConnect} />
            <If when={!needsJoinPinInput()}>
              <ActionButton
                label="全新激活"
                compact
                kind="quiet"
                onPress={() => {
                  firstTimeHint.set(true);
                  dismissedJoinPinErr.set("");
                  if (!pairCodeDraft().trim()) pairCodeDraft.set("000000");
                }}
              />
            </If>
            <If when={needsJoinPinInput()}>
              <ActionButton
                label="返回普通连接"
                compact
                kind="quiet"
                onPress={() => {
                  firstTimeHint.set(false);
                  joinPinDraft.set("");
                  if (pairCodeDraft().replace(/\D+/g, "") === "000000") pairCodeDraft.set("");
                  dismissedJoinPinErr.set(String(st().lastError ?? ""));
                  localErr.set("");
                }}
              />
            </If>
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
                placeholder="ubuntu.local"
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
            连接状态与已保存小嘀
          </Text>
          <View class="rounded-xl bg-background p-2.5 gap-1">
            <Text class="text-foreground text-xs font-medium">{statusText()}</Text>
            <If when={Boolean(st().activeConnectedUrl)}>
              <Text class="text-muted-foreground text-xs font-mono" style={{ numberOfLines: 1 }}>
                {st().activeConnectedUrl ?? ""}
              </Text>
            </If>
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
            else={<Text class="text-muted-foreground text-xs">尚未添加小嘀，请在左侧输入地址和密码连接。</Text>}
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
                        label="移除"
                        compact
                        kind="danger"
                        disabled={busy()}
                        onPress={() =>
                          void props.ctx
                            .sendCommand<{ ok?: boolean; lastAdmin?: boolean }>({ type: "delete_host", hostId: h().id })
                            .then((res) => {
                              if (res?.lastAdmin) {
                                props.ctx.notify("已从本机移除；你是唯一主人，如需彻底解绑请在网页端用 000000 重置");
                              } else {
                                props.ctx.notify("已移除该小嘀");
                              }
                            })
                            .catch((err) => localErr.set(formatHubError(String(err))))
                        }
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
