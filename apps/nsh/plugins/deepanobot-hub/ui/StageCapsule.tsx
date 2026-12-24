import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  getActiveFloorLabel,
  getActiveRobot,
  hubEntityKindLabel,
  isRobotFollowMode,
  isRobotMappingMode,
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
    if (isRobotFollowMode(r.activeMode)) {
      const kindTag = hubEntityKindLabel(r.activeTargetKind ?? "person");
      const targetStr = r.personLocked
        ? `${r.activeTargetName || "目标"}(${kindTag})`
        : r.followTrackState === "LOST"
          ? "寻找中"
          : "搜索中";
      return `跟随 · ${targetStr}${bat}`;
    }
    return `${r.activeMode} · ${getActiveFloorLabel(st())}${bat}`;
  };

  const activePill = () => {
    const s = st();
    if (s.pendingInterruptConfirm) return "interrupt";
    if (s.expansionActive) return "expansion";
    if (s.hasPendingDraft) return "pending_draft";
    if (s.pendingProposal) return "proposal";
    if (s.preemptionNotice) return "preemption";
    if (s.outfitLearnedNotice) return "outfit";
    return null;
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

      <If when={activePill() === "interrupt"}>
        <View
          testID="deepano-capsule-confirm-interrupt"
          class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-full bg-stage-amber-bg border border-stage-amber-border"
        >
          <Text class="text-warning text-xs font-medium">正在建图</Text>
          <Button
            testID="deepano-capsule-confirm-takeover"
            onPress={() => void props.ctx.sendCommand({ type: "confirm_pending_interrupt" })}
            class="px-1.5 py-0.5 rounded-full bg-stage-rose-bg border border-stage-rose-border"
          >
            <Text class="text-destructive text-xs font-semibold">确认接管</Text>
          </Button>
          <Button
            testID="deepano-capsule-cancel-takeover"
            onPress={() => void props.ctx.sendCommand({ type: "dismiss_pending_interrupt" })}
            class="px-1 py-0.5"
          >
            <Text class="text-stage-muted text-xs">取消</Text>
          </Button>
        </View>
      </If>

      <If when={activePill() === "expansion"}>
        <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-full bg-stage-amber-bg border border-stage-amber-border">
          <Text class="text-warning text-xs font-medium">
            {st().draftSubmapActive
              ? st().draftContinuityBroken
                ? "草稿中断"
                : "独立草稿中"
              : isRobotMappingMode(robot()?.activeMode)
                ? "建图中"
                : "建图已暂停"}
          </Text>
          <If when={!st().confirmAbortPending}>
            <If when={!st().draftSubmapActive && !isRobotMappingMode(robot()?.activeMode)}>
              <Button
                testID="deepano-capsule-exp-resume"
                onPress={() =>
                  void props.ctx.sendCommand({ type: "set_mode", mode: "MAP", strategy: "manual" })
                }
                class="px-1.5 py-0.5 rounded-full bg-stage-mist-bg border border-stage-mist-border"
              >
                <Text class="text-stage-fg text-xs font-semibold">继续</Text>
              </Button>
            </If>
            <Button
              testID="deepano-capsule-exp-commit"
              onPress={() =>
                void props.ctx.sendCommand({
                  type: "expansion_action",
                  action: st().draftSubmapActive ? "seal" : "commit",
                })
              }
              class="px-1.5 py-0.5 rounded-full bg-stage-sage-bg border border-stage-sage-border"
            >
              <Text class="text-stage-fg text-xs font-semibold">
                {st().draftSubmapActive ? "停并审阅" : "保存"}
              </Text>
            </Button>
            <Button
              testID="deepano-capsule-exp-abort"
              onPress={() => void props.ctx.sendCommand({ type: "request_abort_confirm" })}
              class="px-1 py-0.5"
            >
              <Text class="text-stage-muted text-xs">放弃</Text>
            </Button>
          </If>
          <If when={st().confirmAbortPending}>
            <Button
              testID="deepano-capsule-exp-abort-confirm"
              onPress={() => void props.ctx.sendCommand({ type: "expansion_action", action: "abort" })}
              class="px-1.5 py-0.5 rounded-full bg-stage-rose-bg border border-stage-rose-border"
            >
              <Text class="text-destructive text-xs font-semibold">确认放弃</Text>
            </Button>
            <Button
              testID="deepano-capsule-exp-abort-cancel"
              onPress={() => void props.ctx.sendCommand({ type: "cancel_abort_confirm" })}
              class="px-1 py-0.5"
            >
              <Text class="text-stage-muted text-xs">取消</Text>
            </Button>
          </If>
        </View>
      </If>

      <If when={activePill() === "pending_draft"}>
        <Button
          testID="deepano-capsule-pending-draft"
          onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S5" })}
          class="flex-row items-center gap-1 px-2 py-0.5 rounded-full bg-stage-amber-bg border border-stage-amber-border"
        >
          <Text class="text-warning text-xs font-semibold">有新增图待处理 · 去网页确认</Text>
        </Button>
      </If>

      <If when={activePill() === "proposal"}>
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

      <If when={activePill() === "preemption"}>
        <View
          testID="deepano-capsule-preempted"
          class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-full bg-stage-amber-bg border border-stage-amber-border"
        >
          <Text class="text-warning text-xs font-medium">{st().preemptionNotice ?? ""}</Text>
        </View>
      </If>

      <If when={activePill() === "outfit"}>
        <View
          testID="deepano-capsule-outfit-undo"
          class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-full bg-stage-sage-bg border border-stage-sage-border"
        >
          <Text class="text-stage-fg text-xs font-medium">
            {`已记${st().outfitLearnedNotice?.personName || "家人"}新穿搭`}
          </Text>
          <Button
            testID="deepano-capsule-outfit-undo-btn"
            onPress={() => {
              const notice = st().outfitLearnedNotice;
              if (!notice) return;
              void props.ctx.sendCommand({
                type: "undo_outfit",
                personId: notice.personId,
                expectedWardrobeEpoch: notice.wardrobeEpoch,
              });
            }}
            class="px-1.5 py-0.5 rounded-full bg-stage-mist-bg border border-stage-mist-border"
          >
            <Text class="text-stage-fg text-xs font-semibold">撤回</Text>
          </Button>
          <Button
            testID="deepano-capsule-outfit-dismiss"
            onPress={() => void props.ctx.sendCommand({ type: "dismiss_outfit_notice" })}
            class="px-1 py-0.5"
          >
            <Text class="text-stage-muted text-xs">关闭</Text>
          </Button>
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
