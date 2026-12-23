import type { EffectScope, FaceLease, PluginFaceCapability } from "../../../runtime/plugins/contracts.js";
import {
  getActiveRobot,
  isRobotAutonomousDrivingMode,
  type DeepanoHubState,
  type HubRobotSummary,
} from "../contracts.js";
import type { DeepanoHubWsClient } from "./ws-client.js";

export interface MirroredFaceMicroTurnInput {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly nowMs: number;
  readonly lastDriveAtMs: number;
  readonly hfovDeg?: number;
  readonly deadzoneDeg?: number;
  readonly cooldownMs?: number;
}

export interface MirroredFaceMicroTurnOutput {
  readonly gazeX: number;
  readonly gazeY: number;
  readonly deltaYawDeg: number;
  readonly shouldDrive: boolean;
  readonly uAng: number;
}

export interface PersonTrackerFrameLike {
  readonly capturedAtMs: number;
  readonly primaryTarget: {
    readonly offsetX: number;
    readonly offsetY: number;
  } | null;
}

export interface PersonTrackerServiceLike {
  acquireTracking(
    options: { readonly maxFps?: number; readonly maxDimension?: 320 | 640 },
    listener: (frame: PersonTrackerFrameLike) => void,
    scope?: { readonly id: string; readonly active: boolean; onDispose(fn: () => void | Promise<void>): unknown },
  ): Promise<{ readonly release: () => void | Promise<void> }>;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(max, Math.max(min, v));
}

export function computeMirroredFaceMicroTurn(input: MirroredFaceMicroTurnInput): MirroredFaceMicroTurnOutput {
  const safeX = clamp(input.offsetX, -1, 1);
  const safeY = clamp(input.offsetY, -1, 1);
  const hfovDeg = Number.isFinite(input.hfovDeg) && (input.hfovDeg ?? 0) > 0 ? input.hfovDeg! : 64;
  const deadzoneDeg = Number.isFinite(input.deadzoneDeg) && (input.deadzoneDeg ?? 0) >= 0 ? input.deadzoneDeg! : 8;
  const cooldownMs = Number.isFinite(input.cooldownMs) && (input.cooldownMs ?? 0) >= 0 ? input.cooldownMs! : 400;

  const gazeX = clamp(Number((safeX * 0.75).toFixed(4)), -1, 1);
  const gazeY = clamp(Number((-safeY * 0.6).toFixed(4)), -1, 1);
  const deltaYawDeg = safeX * (hfovDeg * 0.5);

  if (Math.abs(deltaYawDeg) < deadzoneDeg) {
    return { gazeX, gazeY, deltaYawDeg, shouldDrive: false, uAng: 0 };
  }
  if (input.nowMs - input.lastDriveAtMs < cooldownMs) {
    return { gazeX, gazeY, deltaYawDeg, shouldDrive: false, uAng: 0 };
  }
  const uAng = clamp(Number((safeX * 0.65).toFixed(4)), -0.55, 0.55);
  return { gazeX, gazeY, deltaYawDeg, shouldDrive: Math.abs(uAng) > 0, uAng };
}

export function canEmitFaceMicroTurn(
  st: Pick<DeepanoHubState, "bleYielded">,
  robot: Pick<HubRobotSummary, "connected" | "estop" | "companionPermitted" | "activeMode"> | null | undefined,
  isTeleopActive: boolean,
): boolean {
  if (st.bleYielded || !robot || !robot.connected || robot.estop || !robot.companionPermitted) {
    return false;
  }
  if (isRobotAutonomousDrivingMode(robot.activeMode)) {
    return false;
  }
  if (isTeleopActive) {
    return false;
  }
  return true;
}

export function attachMirroredFaceTracker(opts: {
  readonly service: PersonTrackerServiceLike;
  readonly face?: PluginFaceCapability;
  readonly depScope: EffectScope;
  readonly getState: () => DeepanoHubState;
  readonly ws: DeepanoHubWsClient | null;
}): void {
  let disposed = false;
  let lastDriveAtMs = -1_000_000;
  let faceLease: FaceLease | null = opts.face ? opts.face.acquireLease("background_ambient", opts.depScope) : null;

  opts.depScope.onDispose(() => {
    disposed = true;
    if (faceLease) {
      faceLease.setGaze(null);
      faceLease.release();
      faceLease = null;
    }
  });

  void opts.service
    .acquireTracking(
      { maxFps: 8, maxDimension: 320 },
      (frame) => {
        if (disposed) return;
        const st = opts.getState();
        const robot = getActiveRobot(st);
        if (
          st.bleYielded ||
          !robot ||
          !robot.connected ||
          robot.estop ||
          !robot.companionPermitted ||
          !frame.primaryTarget
        ) {
          faceLease?.setGaze(null);
          return;
        }
        const nowMs = Number.isFinite(frame.capturedAtMs) && frame.capturedAtMs > 0 ? frame.capturedAtMs : Date.now();
        const out = computeMirroredFaceMicroTurn({
          offsetX: frame.primaryTarget.offsetX,
          offsetY: frame.primaryTarget.offsetY,
          nowMs,
          lastDriveAtMs,
        });
        faceLease?.setGaze({ x: out.gazeX, y: out.gazeY });
        const canDrive = canEmitFaceMicroTurn(st, robot, Boolean(opts.ws?.isTeleopActive()));
        if (out.shouldDrive && canDrive && opts.ws?.isCtrlConnected()) {
          if (opts.ws.sendDrivePulse(0, out.uAng, { target: robot.id, ttlMs: 220 })) {
            lastDriveAtMs = nowMs;
          }
        }
      },
      opts.depScope,
    )
    .then((sub) => {
      if (disposed) {
        void sub.release();
      } else {
        opts.depScope.onDispose(() => sub.release());
      }
    })
    .catch(() => {});
}
