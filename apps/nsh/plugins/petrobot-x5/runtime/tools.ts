import { int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type {
  PluginTaskTool,
  PluginVoiceTool,
} from "../../../runtime/plugins/contracts.js";
import {
  DEFAULT_ENABLED_CAPABILITIES,
  type DeepanoBotCapabilitiesConfig,
  type EbcActivity,
  type EbcCapabilities,
  type EbcExpressOp,
  type EbcState,
} from "../contracts.js";
import type { EbcClient } from "./ebc-client.js";

/**
 * Safe voice/MCP activities only: high-risk map-writing `explore*` modes are
 * reserved for the human-operated Map Management UI (Phase 2), never voice LLM.
 */
const SAFE_VOICE_ACTIVITIES: readonly EbcActivity[] = ["interact", "idle"] as const;

const BASE_EXPRESS_OPS: readonly EbcExpressOp[] = [
  "turn_to_bearing",
  "wiggle",
  "shy_nudge",
  "curious_peek",
  "stop",
] as const;

const GIMBAL_EXPRESS_OPS: readonly EbcExpressOp[] = [...BASE_EXPRESS_OPS, "gimbal_look"] as const;

export interface PetRobotToolDeps {
  readonly client: EbcClient;
  readonly getCapabilities: () => EbcCapabilities | null;
  readonly getState: () => EbcState | null;
  readonly getEnabledCapabilities?: () => DeepanoBotCapabilitiesConfig;
  readonly getSpeedScale?: () => number;
}

const gotoPlaceParams = obj({
  place: opt(str({ description: "目标房间或语义地点名称（优先从已知 places 中选择）" })),
  x: opt(num({ description: "可选地图目标 X 坐标（米）" })),
  y: opt(num({ description: "可选地图目标 Y 坐标（米）" })),
  yaw: opt(num({ description: "可选目标朝向（弧度）" })),
});

const followPersonParams = obj({
  person_id: opt(str({ description: "已建档 ReID 人员 ID，或 'nearest' 跟随最近的人" })),
  person_name: opt(str({ description: "可选家庭成员姓名，按已建档列表自动解析" })),
});

const setActivityParams = obj({
  activity: oneOf(SAFE_VOICE_ACTIVITIES, {
    description: "切换安全运行态：interact（伴侣活态待命）或 idle（绝对静默停机）",
  }),
});

function buildExpressParams(hasHeadGimbal: boolean) {
  const ops = hasHeadGimbal ? GIMBAL_EXPRESS_OPS : BASE_EXPRESS_OPS;
  return obj({
    op: oneOf(ops, {
      description: hasHeadGimbal
        ? "受安全护盾保护的有界表达原语（turn_to_bearing/wiggle/shy_nudge/curious_peek/gimbal_look/stop，禁止原始速度控制）"
        : "受安全护盾保护的有界表达原语（turn_to_bearing/wiggle/shy_nudge/curious_peek/stop，当前底盘无云台，禁止原始速度控制）",
    }),
    delta_yaw_rad: opt(num({ description: "相对转向角度（弧度，用于 turn_to_bearing / curious_peek）" })),
    intensity: opt(num({ minimum: 0.15, maximum: 1.0, description: "动作幅度 0.15~1.0（用于 wiggle）" })),
    dist_m: opt(num({ minimum: -0.15, maximum: 0.15, description: "微移动距离 -0.15~0.15m（用于 shy_nudge）" })),
    ttl_ms: opt(int({ minimum: 250, maximum: 1500, description: "动作时长上限 250~1500ms" })),
    ...(hasHeadGimbal
      ? {
          yaw_deg: opt(num({ description: "云台水平角（度，用于 gimbal_look）" })),
          pitch_deg: opt(num({ description: "云台俯仰角（度，用于 gimbal_look）" })),
        }
      : {}),
  });
}

const emptyParams = obj({});

function taskOk(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details: value,
    isError: false,
  };
}

function taskErr(error: unknown, stage: string) {
  const payload = {
    accepted: false,
    stage,
    error: error instanceof Error ? error.message : String(error),
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
    isError: true,
  };
}

/**
 * Builds the 7 safe semantic LLM tools for both `taskTools` and `voiceTools`.
 * Raw `drive` velocity commands are STRICTLY excluded from all LLM tools.
 */
export function createPetRobotTools(deps: PetRobotToolDeps): {
  readonly taskTools: readonly PluginTaskTool[];
  readonly voiceTools: readonly PluginVoiceTool[];
} {
  const execGotoPlace = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const payload: Record<string, unknown> = { intent: "goto_place" };
    if (typeof input.place === "string" && input.place.trim()) payload.place = input.place.trim();
    if (typeof input.x === "number") payload.x = input.x;
    if (typeof input.y === "number") payload.y = input.y;
    if (typeof input.yaw === "number") payload.yaw = input.yaw;
    return deps.client.sendIntent(payload, signal);
  };

  const execFollowPerson = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const payload: Record<string, unknown> = { intent: "follow_person" };
    if (typeof input.person_id === "string" && input.person_id.trim()) {
      payload.person_id = input.person_id.trim();
    }
    if (typeof input.person_name === "string" && input.person_name.trim()) {
      payload.person_name = input.person_name.trim();
    }
    return deps.client.sendIntent(payload, signal);
  };

  const enabled = deps.getEnabledCapabilities?.() ?? DEFAULT_ENABLED_CAPABILITIES;
  const hasHeadGimbal = Boolean(deps.getCapabilities()?.has_head_gimbal);
  const allowedExpressOps = hasHeadGimbal ? GIMBAL_EXPRESS_OPS : BASE_EXPRESS_OPS;
  const expressParams = buildExpressParams(hasHeadGimbal);
  const resolveSpeedScale = () => {
    const raw = deps.getSpeedScale?.() ?? 1.0;
    if (!Number.isFinite(raw)) return 1.0;
    return Math.max(0.2, Math.min(1.0, raw));
  };

  const execSetActivity = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const activity = String(input.activity ?? "").trim() as EbcActivity;
    if (!SAFE_VOICE_ACTIVITIES.includes(activity)) {
      return { accepted: false, reason_code: "INVALID_ACTIVITY", activity };
    }
    return deps.client.sendIntent({ intent: "set_activity", activity }, signal);
  };

  const execExpress = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const op = String(input.op ?? "").trim() as EbcExpressOp;
    if (!allowedExpressOps.includes(op)) {
      return { accepted: false, reason_code: "UNSUPPORTED_EXPRESS_OP", op };
    }
    const payload: Record<string, unknown> = {
      op,
      speed_scale: resolveSpeedScale(),
    };
    if (typeof input.delta_yaw_rad === "number") payload.delta_yaw_rad = input.delta_yaw_rad;
    if (typeof input.intensity === "number") payload.intensity = input.intensity;
    if (typeof input.dist_m === "number") payload.dist_m = input.dist_m;
    if (typeof input.ttl_ms === "number") payload.ttl_ms = input.ttl_ms;
    if (hasHeadGimbal && typeof input.yaw_deg === "number") payload.yaw_deg = input.yaw_deg;
    if (hasHeadGimbal && typeof input.pitch_deg === "number") payload.pitch_deg = input.pitch_deg;
    return deps.client.sendExpress(payload, signal);
  };

  const execEstop = async (_input: Record<string, unknown>, signal?: AbortSignal) => {
    return deps.client.triggerEstop(signal);
  };

  const execGetState = async (_input: Record<string, unknown>, signal?: AbortSignal) => {
    try {
      const liveState = await deps.client.fetchState(signal);
      const caps = deps.getCapabilities();
      return {
        ok: true,
        state: liveState,
        places: caps?.world_knowledge?.places ?? [],
        persons: caps?.world_knowledge?.persons ?? [],
      };
    } catch (error) {
      return {
        ok: false,
        cached: true,
        state: deps.getState(),
        places: deps.getCapabilities()?.world_knowledge?.places ?? [],
        persons: deps.getCapabilities()?.world_knowledge?.persons ?? [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const allSpecs = [
    {
      enabled: enabled.mapNav,
      name: "petrobot_goto_place",
      label: "前往指定房间/地点",
      description: "控制 DeepanoBot 安全导航至语义地图中的指定房间/地点名称，或指定地图坐标 (x, y, yaw)（底图只读）。",
      parameters: gotoPlaceParams,
      run: execGotoPlace,
    },
    {
      enabled: enabled.maplessFollow,
      name: "petrobot_follow_person",
      label: "无图/室内跟随人",
      description: "切换至跟随模式，跟随指定已建档家庭成员（person_id / person_name）或最近的人（nearest），支持无图场景。",
      parameters: followPersonParams,
      run: execFollowPerson,
    },
    {
      enabled: enabled.modeSwitch,
      name: "petrobot_set_activity",
      label: "切换机器人安全运行态",
      description: "切换 DeepanoBot 安全运行态：interact（伴侣活态待命）或 idle（绝对静默停机）。",
      parameters: setActivityParams,
      run: execSetActivity,
    },
    {
      enabled: enabled.directExpress,
      name: "petrobot_express",
      label: "执行有界伴侣微动作",
      description: hasHeadGimbal
        ? "在伴侣待命模式下执行受安全护盾与固定速度档位保护的有界表达动作（turn_to_bearing、wiggle、shy_nudge、curious_peek、gimbal_look、stop）。"
        : "在伴侣待命模式下执行受安全护盾与固定速度档位保护的有界表达动作（turn_to_bearing、wiggle、shy_nudge、curious_peek、stop）。",
      parameters: expressParams,
      run: execExpress,
    },
    {
      enabled: enabled.safetyStop,
      name: "petrobot_estop",
      label: "机器人紧急停车（ESTOP）",
      description: "立即触发底盘硬件急停（ESTOP）并终止所有运动。",
      parameters: emptyParams,
      run: execEstop,
    },
    {
      enabled: enabled.queryState,
      name: "petrobot_get_state",
      label: "查询机器人实时状态",
      description: "查询 DeepanoBot 当前模式、安全守卫态（NORMAL/HOLD/RELOC_ONLY）、电量、障碍状态、已知地点和已建档家庭成员。",
      parameters: emptyParams,
      run: execGetState,
    },
  ] as const;

  const specs = allSpecs.filter((spec) => spec.enabled);

  const taskTools: PluginTaskTool[] = specs.map((spec) => ({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    parameters: spec.parameters,
    execute: async (_id: string, input: Record<string, unknown>, signal?: AbortSignal) => {
      try {
        return taskOk(await spec.run(input ?? {}, signal));
      } catch (error) {
        return taskErr(error, `petrobot_x5.tool.${spec.name}`);
      }
    },
  }));

  const voiceTools: PluginVoiceTool[] = specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parametersJsonSchema: spec.parameters as unknown as Record<string, unknown>,
    execute: async (params, context) => spec.run(params ?? {}, context.signal),
  }));

  return { taskTools, voiceTools };
}
