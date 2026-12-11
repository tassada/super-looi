import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, oneOf, opt } from "@earendil-works/pi-schema";
import type {
  BodyRuntime,
  BodyControlAction,
  BodyControlInput,
} from "../body.js";

export interface BodyToolsHost {
  body: BodyRuntime;
  database: DatabaseSync;
  getActiveTaskId: () => string | undefined;
}

/**
 * Creates LOOI physical dock status and motion/head/light control tools for the Pi Agent.
 */
export function createBodyTools(host: BodyToolsHost): AgentTool<any>[] {
  const result = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details: { value },
  });
  const initialCaps = host.body.hardwareCapabilities();
  const allowedActions: BodyControlAction[] = [
    ...(initialCaps.headPitch
      ? (["head_up", "head_center", "head_down", "head_set"] as const)
      : []),
    "forward",
    "backward",
    "turn_left",
    "turn_right",
    "move",
    ...(initialCaps.fillLight
      ? (["light_on", "light_off", "light_set"] as const)
      : []),
    "read_power",
    "stop",
  ];
  const unavailableHints: string[] = [];
  if (!initialCaps.headPitch) unavailableHints.push("head pitch (no head gimbal)");
  if (!initialCaps.fillLight) unavailableHints.push("built-in fill light (no fill light hardware)");
  const unavailableClause =
    unavailableHints.length > 0
      ? ` IMPORTANT: Current chassis does NOT support ${unavailableHints.join(" or ")}; never call or promise these actions.`
      : "";
  return [
    {
      name: "get_looi_body_status",
      label: "查看底座状态",
      description:
        "Read only the LOOI/X5 robot's own physical chassis connection, hardwareCapabilities (headPitch/fillLight/mapBuilding), battery/external power status, and active motion vector. This says nothing about smart-home device availability; use list_home_devices for lamps and appliances.",
      parameters: obj({}),
      execute: async () => result(host.body.status()),
    },
    {
      name: "control_looi_body",
      label: "控制底座动作",
      description:
        `Control only the LOOI/X5 robot's own dock/chassis bounded wheel movement (forward/backward/turn_left/turn_right or move with signed speed +1..127 / turn +1..127), power readback (read_power), or stop${initialCaps.headPitch ? ", plus head pitch (head_up 85°, head_center 55°, head_down 25°, head_set 25..85)" : ""}${initialCaps.fillLight ? ", plus built-in fill light (light_on/light_off/light_set 0..255)" : ""}.${unavailableClause} Cannot control household lamps or appliances: use list_home_devices and control_home_device.`,
      parameters: obj({
        action: oneOf(allowedActions as [string, ...string[]]),
        duration_ms: opt(int({ minimum: 50, maximum: 1200 })),
        ...(initialCaps.headPitch ? { head_degrees: opt(int({ minimum: 25, maximum: 85 })) } : {}),
        ...(initialCaps.fillLight ? { brightness: opt(int({ minimum: 0, maximum: 255 })) } : {}),
        speed: opt(int({ minimum: -127, maximum: 127 })),
        turn: opt(int({ minimum: -127, maximum: 127 })),
      }),
      execute: async (callId, args, signal) => {
        const taskId = host.getActiveTaskId();
        if (signal?.aborted || !taskId) {
          throw new Error("@looi:runtimeTaskStopped");
        }
        const requestId = createHash("sha256")
          .update(`${taskId}:body:${callId}`)
          .digest("hex");
        const command: BodyControlInput = {
          action: args.action as BodyControlAction,
          ...(args.duration_ms !== undefined
            ? { durationMs: args.duration_ms }
            : {}),
          ...(args.head_degrees !== undefined
            ? { headDegrees: args.head_degrees }
            : {}),
          ...(args.brightness !== undefined
            ? { brightness: args.brightness }
            : {}),
          ...(args.speed !== undefined ? { speed: args.speed } : {}),
          ...(args.turn !== undefined ? { turn: args.turn } : {}),
        };
        const evidence = {
          requestId,
          command,
          simulation: host.body.configuration().mode === "simulation",
          recordedAt: new Date().toISOString(),
          status: "unknown",
          receipt: null as unknown,
        };
        host.database
          .prepare(
            "INSERT INTO body_action_evidence (request_id, task_id, evidence) VALUES (?, ?, ?)",
          )
          .run(requestId, taskId, JSON.stringify(evidence));
        const receipt = await host.body.control(command, "pi_agent");
        evidence.status = receipt.status;
        evidence.receipt = receipt;
        host.database
          .prepare(
            "UPDATE body_action_evidence SET evidence = ? WHERE request_id = ?",
          )
          .run(JSON.stringify(evidence), requestId);
        return result({ status: receipt.status, receipt });
      },
    },
  ];
}
