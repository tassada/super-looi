import { bool, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type {
  PluginTaskTool,
  PluginVoiceTool,
} from "../../../runtime/plugins/contracts.js";
import type {
  EbcActivity,
  EbcCapabilities,
  EbcExpressOp,
  EbcState,
} from "../contracts.js";
import type { EbcClient } from "./ebc-client.js";

const ALLOWED_ACTIVITIES: readonly EbcActivity[] = [
  "interact",
  "explore",
  "explore_reimpl",
  "explore_exhaustive",
  "roam",
  "idle",
] as const;

const ALLOWED_EXPRESS_OPS: readonly EbcExpressOp[] = [
  "turn_to_bearing",
  "wiggle",
  "shy_nudge",
  "curious_peek",
  "gimbal_look",
  "stop",
] as const;

export interface PetRobotToolDeps {
  readonly client: EbcClient;
  readonly getCapabilities: () => EbcCapabilities | null;
  readonly getState: () => EbcState | null;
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

const enrollPersonParams = obj({
  display_name: str({ description: "要建档的人物称呼，例如 '妈妈' 或 'Alice'" }),
  person_id: opt(str({ description: "追加样本时可选填已有 person_id" })),
  append: opt(bool({ description: "是否向已有档案追加外观样本" })),
  samples: opt(int({ minimum: 1, maximum: 6, description: "采集样本帧数（1-6，默认 3）" })),
});

const setActivityParams = obj({
  activity: oneOf(ALLOWED_ACTIVITIES, {
    description: "切换高层活动模式：interact（伴侣活态待命）、explore（探索建图）、roam（巡游）、idle（静默停机）",
  }),
});

const expressParams = obj({
  op: oneOf(ALLOWED_EXPRESS_OPS, {
    description: "受安全护盾保护的有界表达原语（仅限 turn_to_bearing/wiggle/shy_nudge/curious_peek/gimbal_look/stop，禁止原始速度控制）",
  }),
  delta_yaw_rad: opt(num({ description: "相对转向角度（弧度，用于 turn_to_bearing / curious_peek）" })),
  intensity: opt(num({ minimum: 0.15, maximum: 1.0, description: "动作幅度 0.15~1.0（用于 wiggle）" })),
  dist_m: opt(num({ minimum: -0.15, maximum: 0.15, description: "微移动距离 -0.15~0.15m（用于 shy_nudge）" })),
  ttl_ms: opt(int({ minimum: 250, maximum: 1500, description: "动作时长上限 250~1500ms" })),
  yaw_deg: opt(num({ description: "云台水平角（度，用于 gimbal_look）" })),
  pitch_deg: opt(num({ description: "云台俯仰角（度，用于 gimbal_look）" })),
});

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

  const execEnrollPerson = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const displayName = typeof input.display_name === "string" ? input.display_name.trim() : "";
    if (!displayName) {
      return { accepted: false, reason_code: "MISSING_DISPLAY_NAME" };
    }
    const payload: Record<string, unknown> = {
      intent: "enroll_person",
      display_name: displayName,
    };
    if (typeof input.person_id === "string" && input.person_id.trim()) {
      payload.person_id = input.person_id.trim();
    }
    if (typeof input.append === "boolean") payload.append = input.append;
    if (typeof input.samples === "number") payload.samples = input.samples;
    return deps.client.sendIntent(payload, signal);
  };

  const execSetActivity = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const activity = String(input.activity ?? "").trim() as EbcActivity;
    if (!ALLOWED_ACTIVITIES.includes(activity)) {
      return { accepted: false, reason_code: "INVALID_ACTIVITY", activity };
    }
    return deps.client.sendIntent({ intent: "set_activity", activity }, signal);
  };

  const execExpress = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const op = String(input.op ?? "").trim() as EbcExpressOp;
    if (!ALLOWED_EXPRESS_OPS.includes(op)) {
      return { accepted: false, reason_code: "UNSUPPORTED_EXPRESS_OP", op };
    }
    const payload: Record<string, unknown> = { op };
    if (typeof input.delta_yaw_rad === "number") payload.delta_yaw_rad = input.delta_yaw_rad;
    if (typeof input.intensity === "number") payload.intensity = input.intensity;
    if (typeof input.dist_m === "number") payload.dist_m = input.dist_m;
    if (typeof input.ttl_ms === "number") payload.ttl_ms = input.ttl_ms;
    if (typeof input.yaw_deg === "number") payload.yaw_deg = input.yaw_deg;
    if (typeof input.pitch_deg === "number") payload.pitch_deg = input.pitch_deg;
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

  const specs = [
    {
      name: "petrobot_goto_place",
      label: "前往指定房间/地点",
      description: "控制 PetRobot X5 安全导航至语义地图中的指定房间/地点名称，或指定地图坐标 (x, y, yaw)。",
      parameters: gotoPlaceParams,
      run: execGotoPlace,
    },
    {
      name: "petrobot_follow_person",
      label: "跟随家庭成员或最近的人",
      description: "切换至跟随模式，跟随指定已建档家庭成员（person_id / person_name）或最近的人（nearest）。",
      parameters: followPersonParams,
      run: execFollowPerson,
    },
    {
      name: "petrobot_enroll_person",
      label: "为面前的人建立 ReID 档案",
      description: "将当前站在机器人正前方的人录入 ReID 家庭成员档案库。",
      parameters: enrollPersonParams,
      run: execEnrollPerson,
    },
    {
      name: "petrobot_set_activity",
      label: "切换机器人活动模式",
      description: "切换机器人高层业务活动：interact（伴侣活态待命）、explore（自动探索建图）、roam（展厅巡游）或 idle（绝对静默停机）。",
      parameters: setActivityParams,
      run: execSetActivity,
    },
    {
      name: "petrobot_express",
      label: "执行有界伴侣微动作",
      description: "在伴侣待命模式下执行受安全护盾保护的有界表达动作（turn_to_bearing、wiggle、shy_nudge、curious_peek、gimbal_look、stop）。",
      parameters: expressParams,
      run: execExpress,
    },
    {
      name: "petrobot_estop",
      label: "机器人紧急停车（ESTOP）",
      description: "立即触发底盘硬件急停（ESTOP）并终止所有运动。",
      parameters: emptyParams,
      run: execEstop,
    },
    {
      name: "petrobot_get_state",
      label: "查询机器人实时状态",
      description: "查询 PetRobot X5 当前模式、安全守卫态（NORMAL/HOLD/RELOC_ONLY）、电量、障碍状态、已知房间和已建档家庭成员。",
      parameters: emptyParams,
      run: execGetState,
    },
  ] as const;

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
