import { Image, Text, View, type GestureResponderEvent } from "nsh";
import { Button } from "nsh/base";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  computeSnapshotFitSize,
  getActiveFloorLabel,
  getActiveRobot,
  snapshotTapToWorld,
  type DeepanoHubCommand,
  type DeepanoHubState,
} from "../contracts";

export function DeepanoStageCompanion(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
}) {
  const st = () => props.ctx.state();
  const robot = () => getActiveRobot(st());
  return (
    <View class="gap-1.5 px-2.5 py-2 rounded-2xl bg-stage-panel border border-stage-pill-border">
      <Text class="text-stage-fg text-xs font-semibold" style={{ numberOfLines: 1 }}>
        {`${getActiveFloorLabel(st())} · ${robot()?.activeMode ?? "IDLE"}`}
      </Text>
      <View class="flex-row gap-1.5">
        <Button
          testID="deepano-comp-teleop"
          onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S3" })}
          class="flex-1 py-1.5 rounded-xl bg-stage-tile border border-stage-pill-border items-center"
        >
          <Text class="text-stage-fg text-xs font-medium">遥控</Text>
        </Button>
        <Button
          testID="deepano-comp-floors"
          onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S5" })}
          class="flex-1 py-1.5 rounded-xl bg-stage-tile border border-stage-pill-border items-center"
        >
          <Text class="text-stage-fg text-xs font-medium">切楼层</Text>
        </Button>
      </View>
    </View>
  );
}

export function DeepanoStageCanvas(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
}) {
  const st = () => props.ctx.state();
  const snap = () => st().mapSnapshot;
  const fitSize = () => {
    const s = snap();
    return s ? computeSnapshotFitSize(s.width, s.height, 260, 220) : { width: 260, height: 220 };
  };
  let grantPageX = 0;
  let grantPageY = 0;
  let grantLocalX = 0;
  let grantLocalY = 0;

  return (
    <View class="flex-1 min-w-0 min-h-0 rounded-2xl bg-stage-panel border border-stage-pill-border overflow-hidden p-2 gap-2">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-stage-fg text-xs font-semibold">
          {`${getActiveFloorLabel(st())} · 轻点指点去哪`}
        </Text>
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="deepano-canvas-refresh"
            onPress={() => void props.ctx.sendCommand({ type: "refresh_snapshot", force: true })}
            class="px-2 py-1 rounded-lg bg-stage-tile border border-stage-pill-border"
          >
            <Text class="text-stage-fg text-xs">刷新</Text>
          </Button>
          <Button
            testID="deepano-canvas-cancel-nav"
            onPress={() => void props.ctx.sendCommand({ type: "nav_cancel" })}
            class="px-2 py-1 rounded-lg bg-stage-rose-bg border border-stage-rose-border"
          >
            <Text class="text-destructive text-xs font-medium">取消导航</Text>
          </Button>
          <Button
            testID="deepano-canvas-qr"
            onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S5" })}
            class="px-2 py-1 rounded-lg bg-stage-mist-bg border border-stage-mist-border"
          >
            <Text class="text-stage-fg text-xs">高阶编辑 QR</Text>
          </Button>
        </View>
      </View>

      <View class="flex-1 min-h-0 rounded-xl bg-stage-bg items-center justify-center overflow-hidden">
        <If
          when={Boolean(snap()?.dataUri)}
          else={
            <Text class="text-stage-muted text-xs">
              暂无地图缩略图（点击右上角刷新或前往高阶编辑）
            </Text>
          }
        >
          <View
            testID="deepano-canvas-map-tap"
            style={{ width: fitSize().width, height: fitSize().height }}
            onStartShouldSetResponder={() => Boolean(snap()?.dataUri)}
            onResponderGrant={(ev: GestureResponderEvent) => {
              grantPageX = ev.pageX;
              grantPageY = ev.pageY;
              grantLocalX = ev.locationX;
              grantLocalY = ev.locationY;
              return true;
            }}
            onResponderRelease={(ev: GestureResponderEvent) => {
              const s = snap();
              if (!s) return;
              const dx = ev.pageX - grantPageX;
              const dy = ev.pageY - grantPageY;
              if (Math.hypot(dx, dy) > 8) return;
              const fit = fitSize();
              const pt = snapshotTapToWorld(s, grantLocalX + dx, grantLocalY + dy, fit.width, fit.height);
              if (!pt) return;
              void props.ctx.sendCommand({ type: "nav_goto", x: pt.x, y: pt.y });
              props.ctx.notify(`已发起指点导航 (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)}) m`);
            }}
          >
            <Image
              testID="deepano-canvas-map-img"
              src={snap()!.dataUri!}
              class="w-full h-full"
              style={{ width: fitSize().width, height: fitSize().height }}
            />
          </View>
        </If>
      </View>
    </View>
  );
}
