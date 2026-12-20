import type { CanonicalFaceExpression } from "@super-looi/runtime/face";
import type { PluginProactiveProposal } from "../../../runtime/plugins/contracts.js";
import type { EbcBodyEvent, EbcBodyEventType } from "../contracts.js";

export interface MappedBodyEventReaction {
  readonly eventType: EbcBodyEventType;
  readonly expression: CanonicalFaceExpression;
  readonly proposal: PluginProactiveProposal;
  readonly summary: string;
}

export const SUPPORTED_BODY_EVENTS: readonly EbcBodyEventType[] = [
  "SOMATIC_LIFTED",
  "SOMATIC_RELOCALIZING",
  "SOMATIC_RELOC_NEEDS_HELP",
  "SOMATIC_RECOVERED",
  "SOMATIC_OBSTACLE_STOP",
  "SOMATIC_HARD_BRAKE",
  "CONTROL_PREEMPTED_BY_HUMAN",
  "ESTOP_LATCHED",
  "SOCIAL_PERSON_LOCKED",
  "SOCIAL_PERSON_LOST",
  "VITALS_LOW_BATTERY",
] as const;

export function mapBodyEventToReaction(
  event: EbcBodyEvent,
  nowMs: number = Date.now(),
): MappedBodyEventReaction | null {
  const eventType = String(event.event ?? "").trim().toUpperCase() as EbcBodyEventType;
  const data = event.data ?? {};
  const tsMs = typeof event.ts_ms === "number" && Number.isFinite(event.ts_ms) ? event.ts_ms : nowMs;
  const id = `petrobot_x5_${eventType.toLowerCase()}_${tsMs}`;

  switch (eventType) {
    case "SOMATIC_LIFTED": {
      const expression: CanonicalFaceExpression = "undock_float";
      const summary = "底盘检测到被抱起或离地，已暂停自主运动";
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "alert",
          contract: "external_push",
          title: "机器人被抱起",
          rawSummary: `${summary} (guard_state=${String(data.guard_state ?? "HOLD")})`,
          spokenCandidate: "哎呀，我被抱起来啦，先暂停移动哦。",
          dedupeKey: "petrobot-x5:somatic:lifted",
          urgencyHint: "high",
          expressionHint: expression,
        },
      };
    }

    case "SOMATIC_RELOCALIZING": {
      const expression: CanonicalFaceExpression = "searching_radar";
      const stage = String(data.stage ?? "").trim().toUpperCase();
      const summary = stage === "L1_SCAN" ? "机器人正在原地 360° 扫视认路" : "机器人正在确认当前位置";
      const spoken =
        stage === "L1_SCAN"
          ? "我先原地转一圈认一下路，马上就好。"
          : "我正在确认周围的位置，稍等我一下。";
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "status_update",
          contract: "external_push",
          title: "自动认路中",
          rawSummary: `${summary} (stage=${stage || "RELOC_ONLY"}, prev=${String(data.prev_guard_state ?? "UNKNOWN")})`,
          spokenCandidate: spoken,
          dedupeKey: "petrobot-x5:somatic:relocalizing",
          urgencyHint: "normal",
          expressionHint: expression,
        },
      };
    }

    case "SOMATIC_RELOC_NEEDS_HELP": {
      const expression: CanonicalFaceExpression = "confused";
      const helpReason = String(data.help_reason ?? "").trim().toUpperCase();
      const spokenByReason: Readonly<Record<string, string>> = {
        EMPTY_MAP: "我还没有记住家里的地图，先帮我建一下图吧。",
        LOW_BATTERY: "我电量有点低，不敢自己转圈认路啦，帮我充会儿电吧。",
        CHARGING: "我还在充电，先不动弹啦。",
        POLICY_RESTRICTED: "你设置了静待不动，我现在没认出位置，需要帮我挪一下或者让我转一圈。",
        ENVIRONMENT_BLOCKED: "周围有点挤，我转不开身认路，能帮我往空旷一点的地方挪一下吗？",
        HUMAN_PREEMPTED: "我先按你的遥控停住啦，挪到空旷处再叫我认路。",
      };
      const spoken =
        spokenByReason[helpReason] ??
        "我转了一圈还是没认出这是哪儿，能帮我挪到熟悉一点的地方或者换一下楼层地图吗？";
      const summary = `自动认路需要协助 (${helpReason || "NEEDS_HELP"})`;
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "alert",
          contract: "external_push",
          title: "需要帮忙认路",
          rawSummary: summary,
          spokenCandidate: spoken,
          dedupeKey: "petrobot-x5:somatic:reloc_needs_help",
          urgencyHint: "normal",
          expressionHint: expression,
        },
      };
    }

    case "SOMATIC_RECOVERED": {
      const expression: CanonicalFaceExpression = "relieved_sigh";
      const summary = "定位与安全状态已恢复正常";
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "status_update",
          contract: "external_push",
          title: "安全状态恢复",
          rawSummary: `${summary} (prev=${String(data.prev_guard_state ?? "UNKNOWN")})`,
          spokenCandidate: "好啦，我已经稳稳站好，恢复正常了。",
          dedupeKey: "petrobot-x5:somatic:recovered",
          urgencyHint: "normal",
          expressionHint: expression,
        },
      };
    }

    case "SOMATIC_OBSTACLE_STOP": {
      const expression: CanonicalFaceExpression = "alarmed";
      const blocker = String(data.blocker ?? "obstacle");
      const dist = typeof data.near_obstacle_m === "number" ? `${data.near_obstacle_m.toFixed(2)}m` : "";
      const summary = `前方遇到障碍/悬崖停障 (${blocker}${dist ? ` ${dist}` : ""})`;
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "alert",
          contract: "external_push",
          title: "前方障碍停障",
          rawSummary: summary,
          spokenCandidate: "前面有障碍物，我先停一下。",
          dedupeKey: "petrobot-x5:somatic:obstacle_stop",
          urgencyHint: "normal",
          expressionHint: expression,
        },
      };
    }

    case "SOMATIC_HARD_BRAKE": {
      const expression: CanonicalFaceExpression = "shocked";
      const blocker = String(data.blocker ?? "hard_brake");
      const summary = `触发紧急制动 (${blocker})`;
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "alert",
          contract: "external_push",
          title: "底盘急刹",
          rawSummary: `${summary} (count=${String(data.count ?? 1)})`,
          spokenCandidate: "哇，紧急刹住啦！",
          dedupeKey: "petrobot-x5:somatic:hard_brake",
          urgencyHint: "high",
          expressionHint: expression,
        },
      };
    }

    case "CONTROL_PREEMPTED_BY_HUMAN": {
      const expression: CanonicalFaceExpression = "interrupted";
      const summary = "真人遥控已接管底盘控制权";
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "status_update",
          contract: "external_push",
          title: "人工遥控接管",
          rawSummary: `${summary} (mode=${String(data.active_mode ?? "")})`,
          spokenCandidate: "收到，控制权交给你啦。",
          dedupeKey: "petrobot-x5:control:human_preempt",
          urgencyHint: "normal",
          expressionHint: expression,
        },
      };
    }

    case "ESTOP_LATCHED": {
      const expression: CanonicalFaceExpression = "task_warning";
      const summary = "硬件急停（ESTOP）已锁存，所有运动停止";
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "alert",
          contract: "external_push",
          title: "紧急停车已锁存",
          rawSummary: `${summary} (mode=${String(data.active_mode ?? "")})`,
          spokenCandidate: "紧急停车已生效，我已完全停住。",
          dedupeKey: "petrobot-x5:control:estop",
          urgencyHint: "critical",
          expressionHint: expression,
        },
      };
    }

    case "SOCIAL_PERSON_LOCKED": {
      const expression: CanonicalFaceExpression = "happy_squint";
      const personName = String(data.person_name ?? "").trim();
      const personId = String(data.person_id ?? "").trim();
      const label = personName || personId || "目标";
      const summary = `已锁定跟随目标：${label}`;
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "status_update",
          contract: "external_push",
          title: "锁定跟随目标",
          rawSummary: summary,
          spokenCandidate: personName ? `找到${personName}啦，我跟着你走。` : "找到你啦，我跟着你。",
          dedupeKey: `petrobot-x5:social:person_locked:${personId || "nearest"}`,
          urgencyHint: "low",
          expressionHint: expression,
        },
      };
    }

    case "SOCIAL_PERSON_LOST": {
      const expression: CanonicalFaceExpression = "confused";
      const personName = String(data.person_name ?? "").trim();
      const personId = String(data.person_id ?? "").trim();
      const label = personName || personId || "目标";
      const summary = `跟随目标暂时丢失：${label}`;
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "status_update",
          contract: "external_push",
          title: "跟随目标丢失",
          rawSummary: summary,
          spokenCandidate: personName ? `咦，${personName}去哪儿了？我暂时没看到。` : "咦，目标不见了，我停下来找找。",
          dedupeKey: `petrobot-x5:social:person_lost:${personId || "nearest"}`,
          urgencyHint: "normal",
          expressionHint: expression,
        },
      };
    }

    case "VITALS_LOW_BATTERY": {
      const expression: CanonicalFaceExpression = "low_battery";
      const pct = typeof data.battery_pct === "number" && data.battery_pct >= 0 ? `${data.battery_pct}%` : "较低";
      const summary = `底盘电量偏低（${pct}）`;
      return {
        eventType,
        expression,
        summary,
        proposal: {
          id,
          category: "alert",
          contract: "external_push",
          title: "机器人低电量提醒",
          rawSummary: `${summary} (latched=${String(Boolean(data.latched))})`,
          spokenCandidate: `我的电量只剩${pct}了，记得帮我充电哦。`,
          dedupeKey: "petrobot-x5:vitals:low_battery",
          urgencyHint: "high",
          expressionHint: expression,
        },
      };
    }

    default:
      return null;
  }
}
