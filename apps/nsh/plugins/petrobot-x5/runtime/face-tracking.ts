import type {
  DetectedCameraFace,
  DeviceCameraFacesFrame,
  FaceLease,
} from "../../../runtime/plugins/contracts.js";
import type { EbcState } from "../contracts.js";

export const FACE_TURN_DEADBAND_DEG = 8;
export const FACE_TURN_COOLDOWN_MS = 400;
export const DEFAULT_FRONT_HFOV_DEG = 60;

export interface FaceMicroTurnOutcome {
  readonly action: "skipped_disabled" | "skipped_mode_guard" | "no_face" | "gaze_only_deadband" | "gaze_only_cooldown" | "turn_sent";
  readonly deltaYawDeg?: number;
  readonly deltaYawRad?: number;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(min, Math.min(max, val));
}

function selectPrimaryFace(faces: readonly DetectedCameraFace[]): DetectedCameraFace | null {
  if (!faces || faces.length === 0) return null;
  let best = faces[0]!;
  let bestScore = best.width * best.height * Math.max(0.1, best.confidence);
  for (let i = 1; i < faces.length; i++) {
    const candidate = faces[i]!;
    const score = candidate.width * candidate.height * Math.max(0.1, candidate.confidence);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Front-camera face micro-turn controller for PetRobot X5.
 *
 * Strict safety & comfort invariants:
 * 1. Active ONLY when `enableFaceTracking === true`, `active_mode === "COMPANION_INTERACT"`,
 *    `guard_state === "NORMAL"`, and neither ESTOP nor human teleop preemption is active.
 * 2. `|delta_yaw| < 8°` deadband: updates screen `faceLease.setGaze` ONLY, never drives wheels.
 * 3. `>= 400ms` cooldown between wheel `turn_to_bearing` WebSocket commands.
 */
export class FaceMicroTurnController {
  private lastTurnSentAtMs = -Infinity;

  constructor(
    private readonly deps: {
      readonly isEnabled: () => boolean;
      readonly getState: () => EbcState | null;
      readonly getFaceLease: () => FaceLease | null;
      readonly getDefaultHfovDeg?: () => number | null | undefined;
      readonly sendTurnToBearing: (deltaYawRad: number) => Promise<boolean> | boolean;
      readonly onTurnSent?: (tsMs: number, deltaYawRad: number) => void;
      readonly now?: () => number;
    },
  ) {}

  public resetCooldown(): void {
    this.lastTurnSentAtMs = -Infinity;
  }

  public async processFrame(frame: DeviceCameraFacesFrame): Promise<FaceMicroTurnOutcome> {
    if (!this.deps.isEnabled()) {
      return { action: "skipped_disabled" };
    }

    const state = this.deps.getState();
    const activeMode = String(state?.active_mode ?? "").toUpperCase();
    const guardState = String(state?.guard_state ?? "").toUpperCase();
    if (
      activeMode !== "COMPANION_INTERACT" ||
      guardState !== "NORMAL" ||
      state?.estop === true ||
      state?.human_preempted === true
    ) {
      return { action: "skipped_mode_guard" };
    }

    const face = selectPrimaryFace(frame.faces);
    const faceLease = this.deps.getFaceLease();
    if (!face) {
      faceLease?.setGaze(null);
      return { action: "no_face" };
    }

    // Always update screen gaze smoothly for natural eye contact.
    faceLease?.setGaze({
      x: clamp(face.offsetX, -1, 1),
      y: clamp(face.offsetY, -1, 1),
    });

    const rawHfov = frame.hfovDeg ?? this.deps.getDefaultHfovDeg?.() ?? DEFAULT_FRONT_HFOV_DEG;
    const hfovDeg = Number.isFinite(rawHfov) && rawHfov > 10 && rawHfov <= 160 ? rawHfov : DEFAULT_FRONT_HFOV_DEG;

    // Front camera offsetX: -1 (left) .. +1 (right). ROS/X5 +yaw turns left (CCW).
    const deltaYawDeg = -(face.offsetX * (hfovDeg / 2));

    // Deadband: |delta_yaw| < 8° -> eye gaze only, NEVER command wheels.
    if (Math.abs(deltaYawDeg) < FACE_TURN_DEADBAND_DEG) {
      return { action: "gaze_only_deadband", deltaYawDeg };
    }

    const nowMs = (this.deps.now ?? Date.now)();
    if (nowMs - this.lastTurnSentAtMs < FACE_TURN_COOLDOWN_MS) {
      return { action: "gaze_only_cooldown", deltaYawDeg };
    }

    const deltaYawRad = Number(((deltaYawDeg * Math.PI) / 180).toFixed(4));
    this.lastTurnSentAtMs = nowMs;
    const sent = await this.deps.sendTurnToBearing(deltaYawRad);
    if (sent) {
      this.deps.onTurnSent?.(nowMs, deltaYawRad);
      return { action: "turn_sent", deltaYawDeg, deltaYawRad };
    }
    return { action: "gaze_only_cooldown", deltaYawDeg, deltaYawRad };
  }
}
