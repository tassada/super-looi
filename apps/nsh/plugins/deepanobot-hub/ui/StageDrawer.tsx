import { Clipboard, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { QrCodeCanvas } from "../../../ui/QrCodeCanvas";
import { SteplessWheel } from "../../../ui/body/SteplessWheel";
import type { PluginViewContext, StageDrawerDetent } from "../../../ui/plugins/ui-contracts";
import {
  deriveCompanionHttpUrl,
  getActiveRobot,
  type DeepanoHubCommand,
  type DeepanoHubState,
  type HubSpeedGear,
} from "../contracts";

const PRIMARY_MODES: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "IDLE", label: "待机" },
  { id: "NAV", label: "巡航" },
  { id: "FOLLOW", label: "跟随" },
  { id: "MAP", label: "建图" },
];

const SPEED_GEARS: ReadonlyArray<{ readonly id: HubSpeedGear; readonly label: string }> = [
  { id: "gentle", label: "轻柔" },
  { id: "standard", label: "标准" },
  { id: "agile", label: "敏捷" },
  { id: "high", label: "高速" },
];

export function DeepanoStageDrawer(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
  detent: () => StageDrawerDetent;
}) {
  const st = () => props.ctx.state();
  const robot = () => getActiveRobot(st());
  const mode = () => (robot()?.activeMode ?? "IDLE").toUpperCase();
  const online = () => st().connectionState === "connected" && Boolean(robot()?.connected);
  const qrUrl = () => deriveCompanionHttpUrl(st().activeConnectedUrl ?? st().hosts[0]?.primaryWsUrl, st().qrTarget);
  const usedMb = () => (st().totalMapBytes / 1_000_000).toFixed(1);
  const quotaMb = () => Math.max(1, st().quotaMapBytes / 1_000_000).toFixed(0);

  return (
    <View testID="deepano-stage-drawer" class="flex-1 min-h-0 px-2 py-1">
      {/* S2: peek single-row quick strip */}
      <If when={props.detent() === "peek"}>
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5 flex-1">
            <Each of={PRIMARY_MODES} key={(m) => m.id}>
              {(m) => (
                <Button
                  testID={`deepano-peek-mode-${m().id}`}
                  disabled={!online()}
                  onPress={() =>
                    void props.ctx.sendCommand({
                      type: "set_mode",
                      mode: m().id,
                      ...(m().id === "MAP" ? { strategy: "manual" } : {}),
                    })
                  }
                  class={`flex-1 py-2 rounded-xl border items-center ${mode().includes(m().id) ? "bg-stage-mist-bg border-stage-mist-border" : "bg-stage-tile border-stage-pill-border"}`}
                >
                  <Text class="text-stage-fg text-xs font-semibold">{m().label}</Text>
                </Button>
              )}
            </Each>
          </View>
          <View class="flex-row items-center gap-1.5">
            <Button
              testID="deepano-peek-teleop"
              onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S3" })}
              class="px-3 py-2 rounded-xl bg-stage-mist-bg border border-stage-mist-border"
            >
              <Text class="text-stage-fg text-xs font-semibold">遥控</Text>
            </Button>
            <Button
              testID="deepano-peek-map"
              onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S4" })}
              class="px-3 py-2 rounded-xl bg-stage-tile border border-stage-pill-border"
            >
              <Text class="text-stage-fg text-xs font-semibold">地图</Text>
            </Button>
            <Button
              testID="deepano-peek-more"
              onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S5" })}
              class="px-3 py-2 rounded-xl bg-stage-tile border border-stage-pill-border"
            >
              <Text class="text-stage-fg text-xs font-semibold">更多</Text>
            </Button>
          </View>
        </View>
      </If>

      {/* S3: medium 3-column two-thumb teleop deck */}
      <If when={props.detent() === "medium"}>
        <View class="flex-1 flex-row items-center gap-3 min-h-0">
          <View class="items-center justify-center">
            <SteplessWheel
              size={132}
              disabled={!online()}
              resetToken={st().preemptResetSeq}
              accessibilityLabel="小嘀摇杆"
              testID="deepano-teleop-wheel"
              onVectorChange={(speed, turn) =>
                void props.ctx.sendCommand({ type: "teleop_vector", speed, turn })
              }
              onRelease={() => void props.ctx.sendCommand({ type: "teleop_release" })}
            />
          </View>

          <View class="flex-1 min-w-0 gap-2">
            <View class="flex-row gap-1.5">
              <Each of={PRIMARY_MODES} key={(m) => m.id}>
                {(m) => (
                  <Button
                    testID={`deepano-s3-mode-${m().id}`}
                    disabled={!online()}
                    onPress={() =>
                      void props.ctx.sendCommand({
                        type: "set_mode",
                        mode: m().id,
                        ...(m().id === "MAP" ? { strategy: "manual" } : {}),
                      })
                    }
                    class={`flex-1 py-1.5 rounded-xl border items-center ${mode().includes(m().id) ? "bg-stage-mist-bg border-stage-mist-border" : "bg-stage-tile border-stage-pill-border"}`}
                  >
                    <Text class="text-stage-fg text-xs font-medium">{m().label}</Text>
                  </Button>
                )}
              </Each>
            </View>
            <View class="flex-row gap-1.5">
              <Each of={SPEED_GEARS} key={(g) => g.id}>
                {(g) => (
                  <Button
                    testID={`deepano-s3-speed-${g().id}`}
                    disabled={!online()}
                    onPress={() => void props.ctx.sendCommand({ type: "set_speed", gear: g().id })}
                    class={`flex-1 py-1.5 rounded-xl border items-center ${st().speedGear === g().id ? "bg-stage-sage-bg border-stage-sage-border" : "bg-stage-tile border-stage-pill-border"}`}
                  >
                    <Text class="text-stage-fg text-xs">{g().label}</Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>

          <View class="w-44 gap-2">
            <Text class="text-stage-muted text-xs">找谁跟随</Text>
            <View class="flex-row gap-1.5 flex-wrap">
              <Each of={st().persons.slice(0, 4)} key={(p) => p.id}>
                {(p) => (
                  <Button
                    testID={`deepano-follow-${p().id}`}
                    disabled={!online()}
                    onPress={() =>
                      void props.ctx.sendCommand({
                        type: "follow_person",
                        personId: p().id,
                        personName: p().name,
                      })
                    }
                    class="w-9 h-9 rounded-full bg-stage-mist-bg border border-stage-mist-border items-center justify-center"
                  >
                    <Text class="text-stage-fg text-xs font-bold">
                      {(p().name || "?").slice(0, 1).toUpperCase()}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
            <View class="flex-row gap-1.5">
              <Button
                testID="deepano-s3-map"
                onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S4" })}
                class="flex-1 py-1.5 rounded-xl bg-stage-tile border border-stage-pill-border items-center"
              >
                <Text class="text-stage-fg text-xs">地图</Text>
              </Button>
              <Button
                testID="deepano-s3-qr"
                onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S5" })}
                class="flex-1 py-1.5 rounded-xl bg-stage-tile border border-stage-pill-border items-center"
              >
                <Text class="text-stage-fg text-xs">更多 QR</Text>
              </Button>
            </View>
          </View>
        </View>
      </If>

      {/* S5: large 2-column floor list + QR code (zero token, zero http:// openUrl) */}
      <If when={props.detent() === "large"}>
        <View class="flex-1 flex-row gap-3 min-h-0">
          <View class="flex-1 min-w-0 min-h-0 gap-2">
            <View class="flex-row items-center justify-between">
              <Text class="text-stage-fg text-xs font-semibold">
                {`楼层 (${usedMb()} / ${quotaMb()} MB · ${st().maps.length}/${st().maxMaps})`}
              </Text>
              <Button
                testID="deepano-s5-refresh-maps"
                onPress={() => void props.ctx.sendCommand({ type: "refresh_maps" })}
                class="px-2 py-1 rounded-lg bg-stage-tile border border-stage-pill-border"
              >
                <Text class="text-stage-fg text-xs">刷新</Text>
              </Button>
            </View>
            <Scroll class="flex-1 min-h-0" contentClass="gap-1.5">
              <Each of={st().maps} key={(m) => m.mapUid}>
                {(m) => (
                  <View class="flex-row items-center justify-between px-2.5 py-2 rounded-xl bg-stage-tile border border-stage-pill-border">
                    <View class="gap-0.5 flex-1 min-w-0">
                      <Text class="text-stage-fg text-xs font-semibold" style={{ numberOfLines: 1 }}>
                        {m().name}
                      </Text>
                      <Text class="text-stage-muted text-xs font-mono">
                        {`${(m().sizeBytes / 1_000_000).toFixed(1)} MB`}
                      </Text>
                    </View>
                    <If
                      when={m().isActive}
                      else={
                        <Button
                          testID={`deepano-switch-map-${m().mapUid}`}
                          disabled={!online()}
                          onPress={() => void props.ctx.sendCommand({ type: "switch_map", mapUid: m().mapUid })}
                          class="px-2.5 py-1 rounded-lg bg-stage-mist-bg border border-stage-mist-border"
                        >
                          <Text class="text-stage-fg text-xs font-medium">切换</Text>
                        </Button>
                      }
                    >
                      <View class="px-2 py-0.5 rounded-full bg-stage-sage-bg border border-stage-sage-border">
                        <Text class="text-verified text-xs font-semibold">当前</Text>
                      </View>
                    </If>
                  </View>
                )}
              </Each>
            </Scroll>
          </View>

          <View class="w-56 gap-2 items-center justify-center rounded-2xl bg-stage-tile border border-stage-pill-border p-2.5">
            <View class="flex-row gap-1.5 w-full">
              <Button
                testID="deepano-qr-homemap"
                onPress={() => void props.ctx.sendCommand({ type: "set_qr_target", target: "home_map" })}
                class={`flex-1 py-1 rounded-lg border items-center ${st().qrTarget === "home_map" ? "bg-stage-mist-bg border-stage-mist-border" : "bg-stage-panel border-stage-pill-border"}`}
              >
                <Text class="text-stage-fg text-xs">/home-map</Text>
              </Button>
              <Button
                testID="deepano-qr-cockpit"
                onPress={() => void props.ctx.sendCommand({ type: "set_qr_target", target: "cockpit" })}
                class={`flex-1 py-1 rounded-lg border items-center ${st().qrTarget === "cockpit" ? "bg-stage-mist-bg border-stage-mist-border" : "bg-stage-panel border-stage-pill-border"}`}
              >
                <Text class="text-stage-fg text-xs">/cockpit</Text>
              </Button>
            </View>
            <QrCodeCanvas
              value={qrUrl()}
              size={132}
              surface="stage"
              label="扫码打开（不含 Token）"
              emptyLabel="请先配对 Hub"
              testID="deepano-stage-qr"
              onNotify={(msg) => props.ctx.notify(msg)}
            />
            <Button
              testID="deepano-qr-copy"
              disabled={!qrUrl()}
              onPress={() => {
                void Clipboard.writeText(qrUrl());
                props.ctx.notify("已复制无 Token 链接");
              }}
              class="w-full py-1.5 rounded-xl bg-stage-mist-bg border border-stage-mist-border items-center"
            >
              <Text class="text-stage-fg text-xs font-medium">复制链接</Text>
            </Button>
          </View>
        </View>
      </If>
    </View>
  );
}
