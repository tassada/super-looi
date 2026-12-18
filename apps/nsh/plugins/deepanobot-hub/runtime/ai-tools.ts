import { compile, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PluginTaskTool } from "../../../runtime/plugins/contracts.js";
import { getActiveFloorLabel, getActiveRobot, type DeepanoHubState } from "../contracts.js";
import type { DeepanoHubWsClient } from "./ws-client.js";

const emptySchema = compile(obj({}));
const setModeSchema = compile(
  obj({
    mode: oneOf(["IDLE", "NAV", "FOLLOW", "MAP"] as const),
    strategy: opt(str()),
  }),
);
const gotoPlaceSchema = compile(
  obj({
    place: opt(str()),
    x: opt(num()),
    y: opt(num()),
  }),
);
const followPersonSchema = compile(
  obj({
    person_id: opt(str()),
    person_name: str(),
  }),
);

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details: value,
  };
}

export function buildDeepanoHubTaskTools(deps: {
  readonly getState: () => DeepanoHubState;
  readonly ws: DeepanoHubWsClient | null;
}): readonly PluginTaskTool[] {
  const namespace = {
    name: "deepanobot",
    description: "Control and query the LAN Deepano Edge Hub robot (status, mode, navigation, follow).",
  };

  const requireRobotTarget = () => {
    const st = deps.getState();
    const robot = getActiveRobot(st);
    if (!deps.ws?.isCtrlConnected() || !robot?.connected) {
      throw new Error("DeepanoBot Hub robot is offline");
    }
    return robot;
  };

  return [
    {
      name: "deepanobot_status",
      label: "DeepanoBot Status",
      description: "Read current Deepano Edge Hub connection, active robot mode, battery, floor, and members.",
      parameters: emptySchema.schema,
      exposure: "deferred",
      namespace,
      execute: async () => {
        const st = deps.getState();
        const robot = getActiveRobot(st);
        return jsonResult({
          connectionState: st.connectionState,
          bleYielded: st.bleYielded,
          floor: getActiveFloorLabel(st),
          expansionActive: st.expansionActive,
          robot,
          persons: st.persons,
          maps: st.maps,
        });
      },
    },
    {
      name: "deepanobot_set_mode",
      label: "Set DeepanoBot Mode",
      description: "Switch DeepanoBot operating mode (IDLE, NAV, FOLLOW, MAP).",
      parameters: setModeSchema.schema,
      exposure: "deferred",
      namespace,
      execute: async (_id, raw) => {
        const args = raw as { mode: string; strategy?: string };
        const robot = requireRobotTarget();
        const res = await deps.ws!.rpc(
          "robot.map_mode",
          { mode: args.mode, ...(args.strategy ? { strategy: args.strategy } : {}) },
          { target: robot.id },
        );
        return jsonResult(res);
      },
    },
    {
      name: "deepanobot_goto",
      label: "Navigate DeepanoBot",
      description: "Navigate DeepanoBot to a named room/place or to explicit (x, y) world coordinates in meters.",
      parameters: gotoPlaceSchema.schema,
      exposure: "deferred",
      namespace,
      execute: async (_id, raw) => {
        const args = raw as { place?: string; x?: number; y?: number };
        const robot = requireRobotTarget();
        if (typeof args.place === "string" && args.place.trim()) {
          const res = await deps.ws!.rpc("robot.places.goto", { name: args.place.trim() }, { target: robot.id });
          return jsonResult(res);
        }
        if (typeof args.x === "number" && typeof args.y === "number") {
          const res = await deps.ws!.rpc("robot.nav.goto", { x: args.x, y: args.y }, { target: robot.id });
          return jsonResult(res);
        }
        throw new Error("Provide either `place` name or numeric `(x, y)` coordinates");
      },
    },
    {
      name: "deepanobot_follow_person",
      label: "Follow Family Member",
      description: "Start person following for a registered household member on DeepanoBot.",
      parameters: followPersonSchema.schema,
      exposure: "deferred",
      namespace,
      execute: async (_id, raw) => {
        const args = raw as { person_id?: string; person_name: string };
        const robot = requireRobotTarget();
        const hit = deps.getState().persons.find((p) => p.id === args.person_id || p.name === args.person_name);
        const res = await deps.ws!.rpc(
          "robot.activity",
          {
            activity: "FOLLOW",
            person_id: args.person_id ?? hit?.id ?? "",
            person_name: args.person_name,
          },
          { target: robot.id },
        );
        return jsonResult(res);
      },
    },
  ];
}
