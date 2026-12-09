export const DEFAULT_X5_HOST = "192.168.43.100";
export const DEFAULT_X5_PORT = 18095;
export const DEFAULT_ENABLE_FACE_TRACKING = true;

export type PetRobotX5ConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type EbcGuardState = "NORMAL" | "HOLD" | "RELOC_ONLY" | "STOPPED" | "UNKNOWN" | string;

export type EbcActivity =
  | "interact"
  | "explore"
  | "explore_reimpl"
  | "explore_exhaustive"
  | "roam"
  | "idle";

export type EbcExpressOp =
  | "turn_to_bearing"
  | "wiggle"
  | "shy_nudge"
  | "curious_peek"
  | "gimbal_look"
  | "stop";

export type EbcBodyEventType =
  | "SOMATIC_LIFTED"
  | "SOMATIC_RELOCALIZING"
  | "SOMATIC_RECOVERED"
  | "SOMATIC_OBSTACLE_STOP"
  | "SOMATIC_HARD_BRAKE"
  | "CONTROL_PREEMPTED_BY_HUMAN"
  | "ESTOP_LATCHED"
  | "SOCIAL_PERSON_LOCKED"
  | "SOCIAL_PERSON_LOST"
  | "VITALS_LOW_BATTERY";

export interface EbcPlaceEntry {
  readonly id: string;
  readonly name: string;
  readonly type?: string;
  readonly x: number;
  readonly y: number;
  readonly yaw: number;
}

export interface EbcPersonEntry {
  readonly id: string;
  readonly name: string;
  readonly anchor_count?: number;
}

export interface EbcWorldKnowledge {
  readonly places: readonly string[];
  readonly place_entries?: readonly EbcPlaceEntry[];
  readonly persons: readonly EbcPersonEntry[];
}

export interface EbcCapabilities {
  readonly protocol?: string;
  readonly service?: string;
  readonly port?: number;
  readonly chassis_type?: string;
  readonly can_spin_in_place?: boolean;
  readonly can_strafe?: boolean;
  readonly has_head_gimbal?: boolean;
  readonly gimbal_dof?: number;
  readonly mount_yaw_offset_rad?: number;
  readonly roof_payload_height_m?: number;
  readonly limits?: {
    readonly linear_mps?: number;
    readonly reverse_mps?: number;
    readonly lateral_mps?: number;
    readonly angular_rps?: number;
  };
  readonly features?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly world_knowledge?: EbcWorldKnowledge;
}

export interface EbcState {
  readonly protocol?: string;
  readonly ts_ms?: number;
  readonly stack_running?: boolean;
  readonly stack_kind?: string;
  readonly active_mode: string;
  readonly guard_state: EbcGuardState;
  readonly slam_intent?: string;
  readonly trigger_bits?: number;
  readonly trigger_names?: readonly string[];
  readonly companion_permitted?: boolean;
  readonly estop: boolean;
  readonly human_preempted?: boolean;
  readonly battery_pct: number;
  readonly low_battery_latched?: boolean;
  readonly cliff_blocking?: boolean;
  readonly near_obstacle_m?: number | null;
  readonly blocker?: string;
  readonly blocker_label?: string;
  readonly brake_events_count?: number;
  readonly vio_yaw?: number;
  readonly vio_yaw_valid?: boolean;
  readonly person_locked?: boolean;
  readonly person_id?: string;
  readonly person_name?: string;
  readonly chassis_online?: boolean;
  readonly transitioning?: boolean;
}

export interface EbcBodyEvent {
  readonly type: "event";
  readonly event: EbcBodyEventType | string;
  readonly ts_ms?: number;
  readonly data?: Record<string, unknown>;
}

export interface PetRobotX5Config {
  readonly x5Host: string;
  readonly x5Port: number;
  readonly hasApiToken: boolean;
  readonly enableFaceTracking: boolean;
}

export interface PetRobotX5EventLogEntry {
  readonly event: string;
  readonly tsMs: number;
  readonly expression: string;
  readonly summary: string;
}

export interface PetRobotX5State {
  readonly config: PetRobotX5Config;
  readonly connectionState: PetRobotX5ConnectionState;
  readonly capabilities: EbcCapabilities | null;
  readonly robotState: EbcState | null;
  readonly lastEvent: PetRobotX5EventLogEntry | null;
  readonly recentEvents: readonly PetRobotX5EventLogEntry[];
  readonly lastFaceTurnAtMs: number | null;
}

export type PetRobotX5Command =
  | {
      readonly type: "update_config";
      readonly x5Host?: string;
      readonly x5Port?: number;
      readonly apiToken?: string;
      readonly enableFaceTracking?: boolean;
    }
  | { readonly type: "reconnect" }
  | { readonly type: "refresh_state" }
  | { readonly type: "estop" };
