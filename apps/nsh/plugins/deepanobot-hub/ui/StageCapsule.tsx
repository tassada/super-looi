import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  getActiveFloorLabel,
  getActiveRobot,
  type DeepanoHubCommand,
  type DeepanoHubState,
} from "../contracts";

export function DeepanoStageCapsule(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
}) {
  const st = () => props.ctx.state();
  const robot = () => getActiveRobot(st());
  const online = () => st().connectionState === "connected" && Boolean(robot()?.connected);

  const dotClass = () => {
    if (online()) return "w-2 h-2 rounded-full bg-verified";
    if (st().connectionState === "reconnecting" || st().connectionState === "connecting") {
      return "w-2 h-2 rounded-full bg-warning";
    }
    return "w-2 h-2 rounded-full bg-destructive";
  };

  const summaryLine = () => {
    const r = robot();
    if (!online() || !r) return st().connectionState === "unpaired" ? "未连接小嘀" : "小嘀重连中";
    const bat = r.batteryPct !== null ? ` · ${r.batteryPct}%` : "";
    return `${r.activeMode} · ${getActiveFloorLabel(st())}${bat}`;
  };

  return (
    <View class="flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-stage-panel border border-stage-pill-border">
      <Button
        testID="deepano-capsule-open"
        onPress={() => {
          if (st().connectionState === "unpaired" || st().hosts.length === 0) {
            props.ctx.openPluginSettings();
            return;
          }
          const next = st().stageMode === "S1" ? "S2" : "S1";
          void props.ctx.sendCommand({ type: "set_stage_mode", mode: next });
        }}
        class="flex-row items-center gap-1.5 min-h-8 px-1"
      >
        <View class={dotClass()} />
        <Text class="text-stage-fg text-xs font-semibold" style={{ numberOfLines: 1 }}>
          {summaryLine()}
        </Text>
      </Button>

      <If when={Boolean(st().pendingProposal) && !st().expansionActive}>
        <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-full bg-stage-amber-bg border border-stage-amber-border">
          <Text class="text-warning text-xs font-medium">
            {`新区 ${Number(st().pendingProposal?.unknownFreeAreaM2 ?? 0).toFixed(1)}m²`}
          </Text>
          <Button
            testID="deepano-capsule-exp-confirm"
            onPress={() =>
              void props.ctx.sendCommand({
                type: "expansion_action",
                action: "confirm",
                proposalId: st().pendingProposal?.proposalId,
              })
            }
            class="px-1.5 py-0.5 rounded-full bg-stage-mist-bg border border-stage-mist-border"
          >
            <Text class="text-stage-fg text-xs font-semibold">确认</Text>
          </Button>
          <Button
            testID="deepano-capsule-exp-dismiss"
            onPress={() =>
              void props.ctx.sendCommand({
                type: "expansion_action",
                action: "dismiss",
                proposalId: st().pendingProposal?.proposalId,
              })
            }
            class="px-1 py-0.5"
          >
            <Text class="text-stage-muted text-xs">忽略</Text>
          </Button>
        </View>
      </If>

      <If when={st().expansionActive}>
        <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-full bg-stage-amber-bg border border-stage-amber-border">
          <Text class="text-warning text-xs font-medium">扩图中</Text>
          <Button
            testID="deepano-capsule-exp-commit"
            onPress={() => void props.ctx.sendCommand({ type: "expansion_action", action: "commit" })}
            class="px-1.5 py-0.5 rounded-full bg-stage-sage-bg border border-stage-sage-border"
          >
            <Text class="text-stage-fg text-xs font-semibold">保存</Text>
          </Button>
          <Button
            testID="deepano-capsule-exp-abort"
            onPress={() => void props.ctx.sendCommand({ type: "expansion_action", action: "abort" })}
            class="px-1 py-0.5"
          >
            <Text class="text-stage-muted text-xs">放弃</Text>
          </Button>
        </View>
      </If>

      <If when={Boolean(st().preemptionNotice)}>
        <View
          testID="deepano-capsule-preempted"
          class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-full bg-stage-amber-bg border border-stage-amber-border"
        >
          <Text class="text-warning text-xs font-medium">{st().preemptionNotice ?? ""}</Text>
        </View>
      </If>

      <Button
        testID="deepano-capsule-estop"
        onPress={() => {
          void props.ctx.sendCommand({ type: "estop", reason: "capsule_estop" });
          props.ctx.notify("已触发急停");
        }}
        class="px-2.5 py-1 rounded-full bg-stage-rose-bg border border-stage-rose-border"
      >
        <Text class="text-destructive text-xs font-bold">急停</Text>
      </Button>
    </View>
  );
}
