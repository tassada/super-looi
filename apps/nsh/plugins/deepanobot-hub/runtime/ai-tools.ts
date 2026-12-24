import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PluginTaskTool } from "../../../runtime/plugins/contracts.js";
import {
  getActiveFloorLabel,
  getActiveRobot,
  isRobotMappingMode,
  parseStrictHubEntityKind,
  type DeepanoHubState,
  type HubEntityKind,
} from "../contracts.js";
import type { DeepanoHubWsClient } from "./ws-client.js";

const emptyParams = obj({});
const setModeParams = obj({
  mode: oneOf(["IDLE", "NAV", "FOLLOW"] as const),
  strategy: opt(str()),
});
const gotoPlaceParams = obj({
  place: opt(str()),
  x: opt(num()),
  y: opt(num()),
});
const followPersonParams = obj({
  entity_id: opt(str()),
  person_id: opt(str()),
  entity_kind: opt(oneOf(["person", "cat", "dog"] as const)),
  person_name: opt(str()),
  name: opt(str()),
});
const undoOutfitParams = obj({
  entity_id: opt(str()),
  person_id: opt(str()),
  person_name: opt(str()),
  name: opt(str()),
  expected_wardrobe_epoch: opt(num()),
});

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details: value,
  };
}

export function buildDeepanoHubTaskTools(deps: {
  readonly getState: () => DeepanoHubState;
  readonly ws: DeepanoHubWsClient | null;
  readonly onUndoOutfitSuccess?: (personId: string) => void;
}): readonly PluginTaskTool[] {
  const namespace = {
    name: "deepanobot",
    description: "Control and query the LAN Deepano Edge Hub robot (status, mode, navigation, follow).",
  };

  const requireRobotTarget = (rejectWhileMapping = false) => {
    const st = deps.getState();
    const robot = getActiveRobot(st);
    if (!deps.ws?.isCtrlConnected() || !robot?.connected) {
      throw new Error("DeepanoBot Hub robot is offline");
    }
    if (rejectWhileMapping && (st.expansionActive || st.draftSubmapActive || isRobotMappingMode(robot.activeMode))) {
      throw new Error("BUSY_CRITICAL_TASK: mapping is active; AI cannot preempt mapping");
    }
    return robot;
  };

  return [
    {
      name: "deepanobot_status",
      label: "DeepanoBot Status",
      description: "Read current Deepano Edge Hub connection, active robot mode, battery, floor, and members.",
      parameters: emptyParams,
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
          draftSubmapActive: st.draftSubmapActive,
          hasPendingDraft: st.hasPendingDraft,
          pendingDraft: st.pendingDraft,
          robot,
          persons: st.persons,
          entities: st.persons,
          maps: st.maps,
        });
      },
    },
    {
      name: "deepanobot_set_mode",
      label: "Set DeepanoBot Mode",
      description: "Switch DeepanoBot operating mode (IDLE, NAV, FOLLOW). Mapping requires manual user action.",
      parameters: setModeParams,
      exposure: "deferred",
      namespace,
      execute: async (_id, raw) => {
        const args = raw as { mode: string; strategy?: string };
        const normMode = String(args.mode ?? "").trim().toUpperCase();
        if (normMode === "MAP" || normMode.includes("EXPLORE")) {
          throw new Error("FORBIDDEN_AI_MAPPING: starting mapping requires explicit manual action");
        }
        const robot = requireRobotTarget(true);
        const res = await deps.ws!.rpc(
          "robot.map_mode",
          { mode: normMode, ...(args.strategy ? { strategy: args.strategy } : {}) },
          { target: robot.id },
        );
        return jsonResult(res);
      },
    },
    {
      name: "deepanobot_goto",
      label: "Navigate DeepanoBot",
      description: "Navigate DeepanoBot to a named room/place or to explicit (x, y) world coordinates in meters.",
      parameters: gotoPlaceParams,
      exposure: "deferred",
      namespace,
      execute: async (_id, raw) => {
        const args = raw as { place?: string; x?: number; y?: number };
        const robot = requireRobotTarget(true);
        if (typeof args.place === "string" && args.place.trim()) {
          const res = await deps.ws!.rpc("robot.nav.goto", { place: args.place.trim() }, { target: robot.id });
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
      label: "Follow Family Member or Pet",
      description: "Start following a registered household person, cat, or dog (or nearest person when entity_kind is person) on DeepanoBot.",
      parameters: followPersonParams,
      exposure: "deferred",
      namespace,
      execute: async (_id, raw) => {
        const args = raw as {
          entity_id?: string;
          person_id?: string;
          entity_kind?: HubEntityKind;
          person_name?: string;
          name?: string;
        };
        const robot = requireRobotTarget(true);
        const explicitKind = args.entity_kind !== undefined;
        const parsedKind = parseStrictHubEntityKind(args.entity_kind);
        if (parsedKind === null) {
          throw new Error(`INVALID_ENTITY_KIND: unsupported entity_kind '${String(args.entity_kind)}'`);
        }
        const rawId = (args.entity_id ?? args.person_id ?? "").trim();
        const cleanId = rawId.toLowerCase() === "nearest" || rawId.toLowerCase() === "any" ? "" : rawId;
        const rawName = (args.person_name ?? args.name ?? "").trim();
        const allEntities = deps.getState().persons;
        const hit = cleanId
          ? allEntities.find((p) => p.id === cleanId)
          : rawName
            ? allEntities.find(
                (p) => (!explicitKind || p.entityKind === parsedKind) && p.name.toLowerCase() === rawName.toLowerCase(),
              ) ??
              allEntities.find(
                (p) => (!explicitKind || p.entityKind === parsedKind) && p.name.toLowerCase().includes(rawName.toLowerCase()),
              )
            : undefined;
        if (hit && explicitKind && hit.entityKind !== parsedKind) {
          throw new Error(
            `ENTITY_KIND_MISMATCH: entity '${hit.id}' is '${hit.entityKind}', not '${parsedKind}'`,
          );
        }
        const resolvedId = cleanId || hit?.id || "";
        const resolvedName = rawName || hit?.name || "";
        const resolvedKind: HubEntityKind = hit?.entityKind ?? parsedKind;
        if (!resolvedId && !resolvedName && resolvedKind !== "person") {
          throw new Error(
            `ENTITY_ID_REQUIRED: following a ${resolvedKind} requires an enrolled entity_id or name`,
          );
        }
        const res = await deps.ws!.rpc(
          "robot.activity",
          {
            activity: "FOLLOW",
            ...(resolvedId ? { entity_id: resolvedId, person_id: resolvedId } : { person_id: "" }),
            ...(explicitKind || resolvedKind !== "person" ? { entity_kind: resolvedKind } : {}),
            ...(resolvedName ? { person_name: resolvedName } : {}),
          },
          { target: robot.id },
        );
        return jsonResult(res);
      },
    },
    {
      name: "deepanobot_undo_outfit",
      label: "Undo Newly Learned Outfit",
      description: "Revert a registered person's newly self-learned outfit back to their previous wardrobe anchor on DeepanoBot.",
      parameters: undoOutfitParams,
      exposure: "deferred",
      namespace,
      execute: async (_id, raw) => {
        const args = raw as {
          entity_id?: string;
          person_id?: string;
          person_name?: string;
          name?: string;
          expected_wardrobe_epoch?: number;
        };
        const robot = requireRobotTarget();
        const st = deps.getState();
        const rawId = (args.entity_id ?? args.person_id ?? "").trim();
        const rawName = (args.person_name ?? args.name ?? "").trim();
        const personEntries = st.persons.filter((p) => p.entityKind === "person");
        const hit = rawId
          ? st.persons.find((p) => p.id === rawId)
          : rawName
            ? personEntries.find((p) => p.name.toLowerCase() === rawName.toLowerCase()) ??
              personEntries.find((p) => p.name.toLowerCase().includes(rawName.toLowerCase()))
            : undefined;
        let targetId = rawId || hit?.id || "";
        if (!targetId && !rawName) {
          if (st.outfitLearnedNotice?.personId) {
            targetId = st.outfitLearnedNotice.personId;
          } else {
            const undoables = personEntries.filter((p) => p.canUndoOutfit === true);
            if (undoables.length === 1) {
              targetId = undoables[0]!.id;
            }
          }
        }
        if (!targetId) {
          throw new Error("PERSON_REQUIRED: specify entity_id or person_name for an enrolled person");
        }
        const explicitEpoch =
          typeof args.expected_wardrobe_epoch === "number" &&
          Number.isSafeInteger(args.expected_wardrobe_epoch) &&
          args.expected_wardrobe_epoch >= 1
            ? args.expected_wardrobe_epoch
            : st.outfitLearnedNotice?.personId === targetId
              ? st.outfitLearnedNotice.wardrobeEpoch
              : undefined;
        const res = await deps.ws!.rpc(
          "robot.entities.undo_outfit",
          {
            entity_id: targetId,
            ...(explicitEpoch !== undefined ? { expected_wardrobe_epoch: explicitEpoch } : {}),
          },
          { target: robot.id },
        );
        deps.onUndoOutfitSuccess?.(targetId);
        return jsonResult(res);
      },
    },
  ];
}
