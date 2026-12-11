import type {
  VoiceBodyCapabilitiesHint,
  VoiceBodyControlOptions,
  VoiceToolContext,
  VoiceToolSchema,
} from "./types.js";

const HEAD_ACTIONS = new Set(["head_up", "head_center", "head_down", "head_set"]);
const LIGHT_ACTIONS = new Set(["light_on", "light_off", "light_set"]);

const BASE_BODY_ACTIONS = [
  "forward",
  "backward",
  "turn_left",
  "turn_right",
  "move",
  "read_power",
  "stop",
] as const;

const ALL_BODY_ACTIONS = [
  "head_up",
  "head_center",
  "head_down",
  "head_set",
  "forward",
  "backward",
  "turn_left",
  "turn_right",
  "move",
  "light_on",
  "light_off",
  "light_set",
  "read_power",
  "stop",
] as const;

const VALID_BODY_ACTIONS = new Set<string>(ALL_BODY_ACTIONS);

function parseOptionalNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resolveCapabilities(
  raw?: VoiceBodyCapabilitiesHint | (() => VoiceBodyCapabilitiesHint | undefined),
): { headPitch: boolean; fillLight: boolean } {
  const hint = typeof raw === "function" ? raw() : raw;
  return {
    headPitch: hint?.headPitch !== false,
    fillLight: hint?.fillLight !== false,
  };
}

export function buildControlLooiBodySchema(
  capabilities?: VoiceBodyCapabilitiesHint,
): VoiceToolSchema {
  const caps = resolveCapabilities(capabilities);
  const actions: string[] = [
    ...(caps.headPitch ? ["head_up", "head_center", "head_down", "head_set"] : []),
    ...BASE_BODY_ACTIONS.slice(0, 5),
    ...(caps.fillLight ? ["light_on", "light_off", "light_set"] : []),
    "read_power",
    "stop",
  ];

  const capabilityParts: string[] = [];
  if (caps.headPitch) {
    capabilityParts.push("头部俯仰（head_up/head_center/head_down/head_set）");
  }
  capabilityParts.push(
    "底盘移动或停下（forward/backward/turn_left/turn_right/move/stop，stop 仅停底座运动，取消后台任务用 manage_agent_task）",
  );
  if (caps.fillLight) {
    capabilityParts.push("底座自带补光灯（light_on/light_off/light_set，不控家居灯具）");
  }
  capabilityParts.push("读取电量（read_power）");

  const unavailableParts: string[] = [];
  if (!caps.headPitch) unavailableParts.push("抬头/低头俯仰（无头部云台）");
  if (!caps.fillLight) unavailableParts.push("机载补光灯（无补光灯硬件）");
  const unavailableSuffix =
    unavailableParts.length > 0
      ? `注意：当前底盘不支持${unavailableParts.join("、")}，请勿调用这些动作。`
      : "";

  const properties: VoiceToolSchema["parameters"]["properties"] = {
    action: {
      type: "string",
      enum: actions,
      description: `底座动作枚举值，如 ${[
        ...(caps.headPitch ? ["head_up", "head_set"] : []),
        "move",
        ...(caps.fillLight ? ["light_set"] : []),
        "read_power",
        "stop",
      ].join("、")}。`,
    },
    duration_ms: {
      type: "string",
      description: "移动脉冲时长（50..1200 毫秒整数字符串）",
    },
    ...(caps.headPitch
      ? {
          head_degrees: {
            type: "string" as const,
            description: "头部俯仰角度（25=低头..55=平视..85=抬头，配合 head_set）",
          },
        }
      : {}),
    ...(caps.fillLight
      ? {
          brightness: {
            type: "string" as const,
            description: "底座补光灯亮度（0..255，配合 light_set 或 light_on）",
          },
        }
      : {}),
    speed: {
      type: "string",
      description: "直行速度（-127..127，正数前进负数后退，配合 move）",
    },
    turn: {
      type: "string",
      description: "转向角速度（-127..127，正数左转负数右转，配合 move）",
    },
  };

  return {
    type: "function",
    name: "control_looi_body",
    description: `仅控制 LOOI/X5 机器人底座本身：${capabilityParts.join("、")}。${unavailableSuffix}`,
    parameters: {
      type: "object",
      properties,
      required: ["action"],
      additionalProperties: false,
    },
  };
}

export function createControlLooiBody(
  context: Pick<VoiceToolContext, "controlBody" | "bodyCapabilities">,
) {
  const initialCaps = resolveCapabilities(context.bodyCapabilities);
  return {
    schema: buildControlLooiBodySchema(initialCaps),
    async execute(args: Record<string, unknown>): Promise<unknown> {
      if (!context.controlBody)
        throw new Error("Body control is not connected");
      let output: unknown;
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!VALID_BODY_ACTIONS.has(action)) {
        throw Object.assign(new Error(`Unsupported body action: ${action}`), {
          code: "INVALID_ARGUMENT",
        });
      }
      const liveCaps = resolveCapabilities(context.bodyCapabilities);
      if (HEAD_ACTIONS.has(action) && !liveCaps.headPitch) {
        return {
          status: "rejected",
          action,
          code: "HARDWARE_CAPABILITY_UNSUPPORTED",
          reason: "HARDWARE_CAPABILITY_UNSUPPORTED: 当前底盘不支持抬头/俯仰控制",
        };
      }
      if (LIGHT_ACTIONS.has(action) && !liveCaps.fillLight) {
        return {
          status: "rejected",
          action,
          code: "HARDWARE_CAPABILITY_UNSUPPORTED",
          reason: "HARDWARE_CAPABILITY_UNSUPPORTED: 当前底盘无补光灯硬件",
        };
      }
      const durationMs = parseOptionalNumber(args.duration_ms);
      const headDegrees = parseOptionalNumber(args.head_degrees);
      const brightness = parseOptionalNumber(args.brightness);
      const speed = parseOptionalNumber(args.speed);
      const turn = parseOptionalNumber(args.turn);
      const extra: VoiceBodyControlOptions = {
        ...(headDegrees !== undefined ? { headDegrees } : {}),
        ...(brightness !== undefined ? { brightness } : {}),
        ...(speed !== undefined ? { speed } : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
      output =
        Object.keys(extra).length > 0
          ? await context.controlBody(action, durationMs, extra)
          : await context.controlBody(action, durationMs);
      return output;
    },
  };
}
