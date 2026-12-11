import { bool, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type {
  PluginTaskTool,
  PluginVoiceTool,
} from "../../../runtime/plugins/contracts.js";
import {
  DEFAULT_ENABLED_CAPABILITIES,
  STEP_MOVE_DIST_MAX_M,
  STEP_MOVE_DIST_MIN_M,
  STEP_MOVE_LATERAL_MAX_M,
  STEP_MOVE_LATERAL_MIN_M,
  STEP_MOVE_TTL_MAX_MS,
  STEP_MOVE_TTL_MIN_MS,
  type DeepanoBotCapabilitiesConfig,
  type EbcActivity,
  type EbcCapabilities,
  type EbcExpressOp,
  type EbcState,
} from "../contracts.js";
import type { EbcClient } from "./ebc-client.js";

/**
 * Safe voice/MCP activities aligned with ARCH-V3-25 (`mapless_roam` group):
 * high-risk map-writing `explore*` modes are STRICTLY prohibited from autonomous LLM tools.
 */
export const SAFE_VOICE_ACTIVITIES: readonly EbcActivity[] = [
  "interact",
  "idle",
  "roam",
  "mapless_avoid",
] as const;

const HIGH_RISK_EXPLORE_RE = /^explore(?:$|[-_])/i;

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
  readonly onPlacesChanged?: () => void;
}

const gotoPlaceParams = obj({
  place: opt(str({ description: "目标房间或语义地点名称（优先从已知 places 中选择）" })),
  x: opt(num({ description: "可选地图目标 X 坐标（米）" })),
  y: opt(num({ description: "可选地图目标 Y 坐标（米）" })),
  yaw: opt(num({ description: "可选目标朝向（弧度）" })),
});

const savePlaceParams = obj({
  name: str({ description: "要标注保存的语义地点名称（例如：客厅、充电桩、猫窝）" }),
  category: opt(str({ description: "可选地点分类（例如：room、poi、charger）" })),
  use_current_pose: opt(
    bool({ description: "是否使用机器人当前地图位姿（未提供 x/y 时默认为 true，需 map_pose.valid=true）" }),
  ),
  x: opt(num({ description: "可选指定地图 X 坐标（米）" })),
  y: opt(num({ description: "可选指定地图 Y 坐标（米）" })),
  yaw: opt(num({ description: "可选指定朝向（弧度）" })),
});

const deletePlaceParams = obj({
  name: str({ description: "要删除的已保存语义地点名称" }),
});

const followPersonParams = obj({
  person_id: opt(str({ description: "已建档 ReID 人员 ID，或 'nearest' 跟随最近的人" })),
  person_name: opt(str({ description: "可选家庭成员姓名，按已建档列表自动解析" })),
});

const setActivityParams = obj({
  activity: oneOf(SAFE_VOICE_ACTIVITIES, {
    description:
      "切换安全运行态：interact（伴侣活态待命）、idle（绝对静默停机）、roam（无图轻度巡游）或 mapless_avoid（无图避障）；禁止 explore* 建图",
  }),
});

const cancelTaskParams = obj({
  reason: opt(str({ description: "可选取消原因说明" })),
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

function buildStepMoveParams(canStrafe: boolean) {
  return obj({
    dist_m: opt(
      num({
        minimum: STEP_MOVE_DIST_MIN_M,
        maximum: STEP_MOVE_DIST_MAX_M,
        description: `前后有界 VIO 闭环步进距离（米，硬范围 ${STEP_MOVE_DIST_MIN_M} ~ +${STEP_MOVE_DIST_MAX_M}）`,
      }),
    ),
    ...(canStrafe
      ? {
          lateral_m: opt(
            num({
              minimum: STEP_MOVE_LATERAL_MIN_M,
              maximum: STEP_MOVE_LATERAL_MAX_M,
              description: `左右有界横移距离（米，硬范围 ${STEP_MOVE_LATERAL_MIN_M} ~ +${STEP_MOVE_LATERAL_MAX_M}）`,
            }),
          ),
        }
      : {}),
    ttl_ms: opt(
      int({
        minimum: STEP_MOVE_TTL_MIN_MS,
        maximum: STEP_MOVE_TTL_MAX_MS,
        description: `步进超时上限（毫秒，硬范围 ${STEP_MOVE_TTL_MIN_MS} ~ ${STEP_MOVE_TTL_MAX_MS}）`,
      }),
    ),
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
 * Builds clean ARCH-V3-25 aligned semantic LLM tools for both `taskTools` and `voiceTools`,
 * dynamically gated by the 5 policy capability groups (`read_state`, `map_nav`, `person_follow`,
 * `mapless_roam`, `express_motion`).
 *
 * Permanently forbidden from autonomous LLM tools (human management plane only):
 * - `robot_enroll_person` / person enrollment
 * - `robot_drive` / raw velocity drive
 * - `explore*` / map-writing exploration
 * - `map/reset` and `wifi/*`
 */
export function createPetRobotTools(deps: PetRobotToolDeps): {
  readonly taskTools: readonly PluginTaskTool[];
  readonly voiceTools: readonly PluginVoiceTool[];
} {
  const enabled = deps.getEnabledCapabilities?.() ?? DEFAULT_ENABLED_CAPABILITIES;
  const caps = deps.getCapabilities();
  const hasHeadGimbal = Boolean(caps?.hardware_capabilities?.head_pitch ?? caps?.has_head_gimbal);
  const canStrafe = caps?.can_strafe !== false;
  const allowedExpressOps = hasHeadGimbal ? GIMBAL_EXPRESS_OPS : BASE_EXPRESS_OPS;
  const expressParams = buildExpressParams(hasHeadGimbal);
  const stepMoveParams = buildStepMoveParams(canStrafe);

  const resolveSpeedScale = () => {
    const raw = deps.getSpeedScale?.() ?? 0.65;
    if (!Number.isFinite(raw)) return 0.65;
    return Math.max(0.25, Math.min(1.0, raw));
  };

  const execGotoPlace = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const payload: Record<string, unknown> = { intent: "goto_place" };
    if (typeof input.place === "string" && input.place.trim()) payload.place = input.place.trim();
    if (typeof input.x === "number") payload.x = input.x;
    if (typeof input.y === "number") payload.y = input.y;
    if (typeof input.yaw === "number") payload.yaw = input.yaw;
    return deps.client.sendIntent(payload, signal);
  };

  const execListPlaces = async (_input: Record<string, unknown>, signal?: AbortSignal) => {
    const res = await deps.client.listPlaces(signal);
    if (res.supported) {
      return {
        ok: res.ok,
        places: res.places,
        ai_furniture: res.ai_furniture,
        keepout_enforced: false,
      };
    }
    const world = deps.getCapabilities()?.world_knowledge;
    return {
      ok: true,
      legacy_fallback: true,
      places: world?.place_entries ?? (world?.places ?? []).map((name) => ({ name })),
      ai_furniture: [],
      keepout_enforced: false,
    };
  };

  const execSavePlace = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) {
      return { ok: false, accepted: false, reason_code: "INVALID_PLACE_NAME" };
    }
    const hasCoords = typeof input.x === "number" && typeof input.y === "number";
    const useCurrentPose =
      typeof input.use_current_pose === "boolean" ? input.use_current_pose : !hasCoords;
    const res = await deps.client.savePlace(
      {
        name,
        ...(typeof input.category === "string" && input.category.trim()
          ? { category: input.category.trim() }
          : {}),
        use_current_pose: useCurrentPose,
        ...(typeof input.x === "number" ? { x: input.x } : {}),
        ...(typeof input.y === "number" ? { y: input.y } : {}),
        ...(typeof input.yaw === "number" ? { yaw: input.yaw } : {}),
      },
      signal,
    );
    if (res.ok === true) {
      deps.onPlacesChanged?.();
    }
    return res;
  };

  const execDeletePlace = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) {
      return { ok: false, accepted: false, reason_code: "INVALID_PLACE_NAME" };
    }
    const res = await deps.client.deletePlace(name, signal);
    if (res.ok === true) {
      deps.onPlacesChanged?.();
    }
    return res;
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

  const execSetActivity = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const rawActivity = String(input.activity ?? "").trim();
    if (HIGH_RISK_EXPLORE_RE.test(rawActivity)) {
      return {
        accepted: false,
        reason_code: "MCP_HIGH_RISK_DISALLOWED",
        activity: rawActivity,
      };
    }
    const activity = rawActivity.toLowerCase() as EbcActivity;
    if (!SAFE_VOICE_ACTIVITIES.includes(activity)) {
      return { accepted: false, reason_code: "INVALID_ACTIVITY", activity: rawActivity };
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

  const execStepMove = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const distM = typeof input.dist_m === "number" ? input.dist_m : 0;
    const lateralM = typeof input.lateral_m === "number" ? input.lateral_m : 0;
    const ttlMs = typeof input.ttl_ms === "number" ? input.ttl_ms : 1500;

    if (!Number.isFinite(distM) || !Number.isFinite(lateralM) || !Number.isFinite(ttlMs)) {
      return { accepted: false, reason_code: "INVALID_STEP_MOVE" };
    }
    if (!canStrafe && lateralM !== 0) {
      return { accepted: false, reason_code: "STRAFE_UNSUPPORTED", lateral_m: lateralM };
    }
    if (
      distM < STEP_MOVE_DIST_MIN_M ||
      distM > STEP_MOVE_DIST_MAX_M ||
      lateralM < STEP_MOVE_LATERAL_MIN_M ||
      lateralM > STEP_MOVE_LATERAL_MAX_M ||
      ttlMs < STEP_MOVE_TTL_MIN_MS ||
      ttlMs > STEP_MOVE_TTL_MAX_MS
    ) {
      return {
        accepted: false,
        reason_code: "STEP_MOVE_OUT_OF_RANGE",
        bounds: {
          dist_m: [STEP_MOVE_DIST_MIN_M, STEP_MOVE_DIST_MAX_M],
          lateral_m: [STEP_MOVE_LATERAL_MIN_M, STEP_MOVE_LATERAL_MAX_M],
          ttl_ms: [STEP_MOVE_TTL_MIN_MS, STEP_MOVE_TTL_MAX_MS],
        },
      };
    }
    if (distM === 0 && lateralM === 0) {
      return { accepted: false, reason_code: "INVALID_STEP_MOVE" };
    }

    return deps.client.sendStepMove(
      {
        dist_m: distM,
        lateral_m: lateralM,
        ttl_ms: Math.round(ttlMs),
        speed_scale: resolveSpeedScale(),
      },
      signal,
    );
  };

  const execCancelTask = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const reason = typeof input.reason === "string" ? input.reason.trim() : undefined;
    return deps.client.cancelTask(reason, signal);
  };

  const execEstop = async (_input: Record<string, unknown>, signal?: AbortSignal) => {
    return deps.client.triggerEstop(signal);
  };

  const execGetState = async (_input: Record<string, unknown>, signal?: AbortSignal) => {
    try {
      const liveState = await deps.client.fetchState(signal);
      const liveCaps = deps.getCapabilities();
      return {
        ok: true,
        state: liveState,
        places: liveCaps?.world_knowledge?.places ?? [],
        persons: liveCaps?.world_knowledge?.persons ?? [],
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
      description:
        "控制 DeepanoBot 安全导航至语义地图中的指定房间/地点名称，或指定地图坐标 (x, y, yaw)（底图只读）。",
      parameters: gotoPlaceParams,
      run: execGotoPlace,
    },
    {
      enabled: enabled.mapNav,
      name: "petrobot_save_place",
      label: "保存当前位置为语义地点",
      description:
        "将机器人当前有效地图位姿（map_pose.valid=true）或指定坐标保存为语义地点（归属 map_nav 策略组）。",
      parameters: savePlaceParams,
      run: execSavePlace,
    },
    {
      enabled: enabled.mapNav,
      name: "petrobot_delete_place",
      label: "删除已保存语义地点",
      description: "按名称删除已标注的语义地点（归属 map_nav 策略组）。",
      parameters: deletePlaceParams,
      run: execDeletePlace,
    },
    {
      enabled: enabled.maplessFollow,
      name: "petrobot_follow_person",
      label: "无图/室内跟随人",
      description:
        "切换至跟随模式，跟随指定已建档家庭成员（person_id / person_name）或最近的人（nearest），支持无图场景。",
      parameters: followPersonParams,
      run: execFollowPerson,
    },
    {
      enabled: enabled.modeSwitch,
      name: "petrobot_set_activity",
      label: "切换机器人安全运行态",
      description:
        "切换 DeepanoBot 安全运行态：interact（伴侣活态待命）、idle（绝对静默停机）、roam（无图巡游）或 mapless_avoid（无图避障）；严禁 explore* 建图。",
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
      enabled: enabled.directExpress,
      name: "petrobot_step_move",
      label: "执行有界 VIO 闭环步进",
      description: canStrafe
        ? "执行受 VIO 闭环与防撞护盾保护的有界步进（dist_m ∈ [-0.15, +0.50]m，lateral_m ∈ [-0.35, +0.35]m，ttl_ms ≤ 3000ms）。"
        : "执行受 VIO 闭环与防撞护盾保护的有界前后步进（dist_m ∈ [-0.15, +0.50]m，ttl_ms ≤ 3000ms，当前底盘不支持横移）。",
      parameters: stepMoveParams,
      run: execStepMove,
    },
    {
      enabled: enabled.safetyStop,
      name: "petrobot_cancel_task",
      label: "取消当前导航或微动任务",
      description: "立即取消正在执行的导航或伴侣微动任务并平稳停下。",
      parameters: cancelTaskParams,
      run: execCancelTask,
    },
    {
      enabled: enabled.safetyStop,
      name: "petrobot_estop",
      label: "机器人紧急停车（ESTOP）",
      description: "立即触发底盘硬件急停（ESTOP）并终止所有运动（永不受控车租约门控）。",
      parameters: emptyParams,
      run: execEstop,
    },
    {
      enabled: enabled.queryState,
      name: "petrobot_get_state",
      label: "查询机器人实时状态",
      description:
        "查询 DeepanoBot 当前模式、安全守卫态（NORMAL/HOLD/RELOC_ONLY）、电量、障碍状态、已知地点和已建档家庭成员。",
      parameters: emptyParams,
      run: execGetState,
    },
    {
      enabled: enabled.queryState,
      name: "petrobot_list_places",
      label: "列出已知语义地点",
      description: "查询机器人地图中已标注的语义地点列表与隔离的 AI 识别家具列表。",
      parameters: emptyParams,
      run: execListPlaces,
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
