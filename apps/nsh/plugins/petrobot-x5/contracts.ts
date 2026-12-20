export const DEFAULT_X5_HOST = "192.168.43.100";
export const DEFAULT_X5_PORT = 18095;
export const DEFAULT_CLIENT_ID = "super-looi-deepanobot";
export const DEFAULT_AUTO_CONNECT = true;
export const DEFAULT_ENABLE_FACE_TRACKING = true;
export const DEFAULT_SPEED_PRESET: DeepanoBotSpeedGear = "high";

/** ARCH-V3-25 canonical 4-gear human speed presets. */
export type DeepanoBotSpeedGear = "gentle" | "standard" | "agile" | "high";
export type DeepanoBotSpeedPreset = DeepanoBotSpeedGear;
/** Accepts canonical ARCH-V3-25 gears plus legacy `"slow"` (normalized to `"gentle"`). */
export type DeepanoBotSpeedPresetInput = DeepanoBotSpeedGear | "slow";

export const SPEED_GEAR_SCALES: Record<DeepanoBotSpeedGear, number> = {
  gentle: 0.45,
  standard: 0.65,
  agile: 0.85,
  high: 1.0,
};

export const SPEED_PRESET_SCALES: Record<DeepanoBotSpeedGear, number> & { readonly slow: number } = {
  gentle: 0.45,
  slow: 0.45,
  standard: 0.65,
  agile: 0.85,
  high: 1.0,
};

export const STEP_MOVE_DIST_MIN_M = -0.15;
export const STEP_MOVE_DIST_MAX_M = 0.5;
export const STEP_MOVE_LATERAL_MIN_M = -0.35;
export const STEP_MOVE_LATERAL_MAX_M = 0.35;
export const STEP_MOVE_TTL_MIN_MS = 250;
export const STEP_MOVE_TTL_MAX_MS = 3000;

export type DeepanoBotConnectionSource = "body_sync" | "auto_scan" | "manual";

export interface DeepanoBotCapabilitiesConfig {
  /** 基础只读感知：查询状态 / 电量 / 已知地点与人员 */
  readonly queryState: boolean;
  /** 安全底线：紧急停车 (ESTOP) + 语音本地喊停直通拦截 */
  readonly safetyStop: boolean;
  /** 直接底盘动作类：受安全护盾保护的伴侣微动作表达 */
  readonly directExpress: boolean;
  /** 切换模式类：安全运行态切换（interact / idle） */
  readonly modeSwitch: boolean;
  /** 基于地图类（底图只读）：导航至已标注语义地点 */
  readonly mapNav: boolean;
  /** 室外 / 无图巡游类：无图跟人走 */
  readonly maplessFollow: boolean;
  /** 体感事件联动：抱起/障碍/低电自动表情与主动提醒 */
  readonly somaticEvents: boolean;
}

export const DEFAULT_ENABLED_CAPABILITIES: DeepanoBotCapabilitiesConfig = {
  queryState: true,
  safetyStop: true,
  directExpress: true,
  modeSwitch: false,
  mapNav: false,
  maplessFollow: false,
  somaticEvents: true,
};

export interface DeepanoBotDiscoveredRobot {
  readonly host: string;
  readonly port: number;
  readonly name: string;
  readonly robotId?: string;
  readonly activeMode?: string;
  readonly batteryPct?: number;
  readonly authRequired?: boolean;
}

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
  | "mapless_avoid"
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
  | "SOMATIC_RELOC_NEEDS_HELP"
  | "SOMATIC_RECOVERED"
  | "SOMATIC_OBSTACLE_STOP"
  | "SOMATIC_HARD_BRAKE"
  | "CONTROL_PREEMPTED_BY_HUMAN"
  | "ESTOP_LATCHED"
  | "SOCIAL_PERSON_LOCKED"
  | "SOCIAL_PERSON_LOST"
  | "VITALS_LOW_BATTERY";

export type UnlocalizedRelocPolicy = "passive_only" | "spin_only" | "spin_and_roam";
export type EbcRelocStage = "IDLE" | "L0_STILL" | "L1_SCAN" | "L2_ROAM" | "L3_NEEDS_HELP";

export interface EbcRelocSnapshot {
  readonly stage: EbcRelocStage | string;
  readonly ui_visible: boolean;
  readonly help_reason: string | null;
  readonly pending_goal?: EbcNavGoalState | null;
  readonly roam_supported?: boolean;
  readonly roam_once_active?: boolean;
  readonly policy?: UnlocalizedRelocPolicy | string;
  readonly progress_pct?: number;
  readonly elapsed_sec?: number;
  readonly can_retry_scan?: boolean;
  readonly can_allow_roam_once?: boolean;
}

export interface EbcPlaceEntry {
  readonly id?: string;
  readonly name: string;
  readonly type?: string;
  readonly category?: string;
  readonly x: number;
  readonly y: number;
  readonly yaw: number;
}

export interface EbcPersonEntry {
  readonly id: string;
  readonly name: string;
  readonly anchor_count?: number;
}

export interface EbcControlLease {
  readonly active: boolean;
  readonly holder_client_id: string;
  readonly acquired_at?: number | null;
  readonly remaining_sec?: number;
  readonly ttl_sec?: number;
}

export interface EbcLeaseConflict {
  readonly reason_code: string;
  readonly holder_client_id: string;
  readonly lease: EbcControlLease | null;
  readonly status?: number;
  readonly atMs: number;
}

export interface EmbodiedPolicyMcpGroups {
  readonly read_state: boolean;
  readonly map_nav: boolean;
  readonly person_follow: boolean;
  readonly mapless_roam: boolean;
  readonly express_motion: boolean;
}

export interface EmbodiedPolicy {
  readonly schema_version?: number;
  readonly updated_at?: string | number | null;
  readonly speed_gear: DeepanoBotSpeedGear;
  readonly speed_scale: number;
  readonly wake_auto_turn_enabled?: boolean;
  readonly unlocalized_reloc_policy?: UnlocalizedRelocPolicy;
  readonly keepout_enforced?: boolean;
  readonly mcp_groups: EmbodiedPolicyMcpGroups;
}

export interface EmbodiedPolicyPatch {
  readonly speed_gear?: DeepanoBotSpeedGear;
  readonly speed_scale?: number;
  readonly wake_auto_turn_enabled?: boolean;
  readonly unlocalized_reloc_policy?: UnlocalizedRelocPolicy;
  readonly mcp_groups?: Partial<EmbodiedPolicyMcpGroups>;
}

export type PolicySyncStatus = "unknown" | "synced" | "legacy_local";

export interface EbcMapPose {
  readonly x?: number;
  readonly y?: number;
  readonly yaw?: number;
  readonly valid?: boolean;
}

export interface EbcMapStatus {
  readonly ok?: boolean;
  readonly active_mode?: string;
  readonly guard_state?: string;
  readonly slam_intent?: string;
  readonly map_pose?: EbcMapPose;
  readonly db_exists?: boolean;
  readonly db_fingerprint?: string;
  readonly map_nodes_count?: number;
  readonly is_empty_map?: boolean;
  readonly keepout_enforced?: boolean;
  readonly places_count?: number;
}

export interface EbcNavGoalState {
  readonly goal_id?: string;
  readonly x?: number;
  readonly y?: number;
  readonly yaw?: number;
  readonly label?: string;
  readonly name?: string;
  readonly frame_id?: string;
  readonly status?: string;
  readonly started_at?: number;
  readonly finished_at?: number;
  readonly cancel_reason?: string;
}

export interface EbcStackCatalogItem {
  readonly id: string;
  readonly label: string;
  readonly short_label?: string;
  readonly preset?: string;
  readonly cruise_speed_mps?: number;
  readonly camera_hz?: number;
  readonly supports_slam?: boolean;
  readonly supports_nav?: boolean;
  readonly supports_explore?: boolean;
  readonly supports_roam?: boolean;
  readonly db_name?: string;
  readonly is_default?: boolean;
}

export interface EbcStackStatusResponse {
  readonly ok?: boolean;
  readonly stack_kind: string;
  readonly label?: string;
  readonly short_label?: string;
  readonly running?: boolean;
  readonly transitioning?: boolean;
  readonly transition_label?: string;
  readonly active_mode?: string;
  readonly guard_state?: string;
  readonly cruise_speed_mps?: number;
  readonly camera_hz?: number;
  readonly db_path?: string;
  readonly supports_slam?: boolean;
  readonly supports_nav?: boolean;
  readonly supports_explore?: boolean;
  readonly supports_roam?: boolean;
  readonly default_stack_kind?: string;
  readonly available_stacks?: readonly EbcStackCatalogItem[];
}

export interface EbcModeCatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly short_label?: string;
  readonly category?: string;
  readonly slam_intent?: string;
  readonly is_mapping?: boolean;
  readonly is_explore?: boolean;
  readonly allows_companion_motion?: boolean;
}

export interface EbcMapSnapshotGrid {
  readonly width: number;
  readonly height: number;
  readonly resolution_m: number;
  readonly origin_x_m: number;
  readonly origin_y_m: number;
  readonly origin_yaw_rad?: number;
}

export interface EbcMapSnapshotResponse {
  readonly ok: boolean;
  readonly has_map: boolean;
  readonly unchanged?: boolean;
  readonly not_modified?: boolean;
  readonly crc?: number | string;
  readonly crc32?: string;
  readonly ts_ms?: number;
  readonly source?: string;
  readonly stack_kind?: string;
  readonly active_mode?: string;
  readonly guard_state?: string;
  readonly slam_intent?: string;
  readonly companion_permitted?: boolean;
  readonly blocker?: string;
  readonly blocker_label?: string;
  readonly near_obstacle_m?: number | null;
  readonly map_nodes_count?: number;
  readonly is_empty_map?: boolean;
  readonly empty_map_threshold?: number;
  readonly grid?: EbcMapSnapshotGrid | null;
  readonly robot_pose?: EbcMapPose;
  readonly places?: readonly EbcPlaceEntry[];
  readonly active_nav_goal?: EbcNavGoalState | null;
  readonly last_nav_goal?: EbcNavGoalState | null;
  readonly nav_goal?: EbcNavGoalState | null;
  readonly image_mime?: string;
  readonly image_data_uri?: string | null;
  readonly image_bytes?: number;
  readonly status?: number;
}

export interface EbcHardwareCapabilities {
  readonly chassis_drive?: boolean;
  readonly in_place_spin?: boolean;
  readonly lateral_strafe?: boolean;
  readonly head_pitch?: boolean;
  readonly fill_light?: boolean;
  readonly map_building?: boolean;
  readonly map_snapshot?: boolean;
}

export interface EbcPlacesResponse {
  readonly ok: boolean;
  readonly places: readonly EbcPlaceEntry[];
  readonly keepout_enforced: boolean;
  readonly legacy_fallback?: boolean;
}

export interface EbcTaskRecord {
  readonly task_id?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly detail?: string;
  readonly [key: string]: unknown;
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
  readonly has_fill_light?: boolean;
  readonly hardware_capabilities?: EbcHardwareCapabilities;
  readonly unsupported_hardware_hints?: readonly string[];
  readonly gimbal_dof?: number;
  readonly mount_yaw_offset_rad?: number;
  readonly roof_payload_height_m?: number;
  readonly chassis_limits?: {
    readonly max_linear_mps?: number;
    readonly max_lateral_mps?: number;
    readonly max_angular_rads?: number;
    readonly auto_max_linear_mps?: number;
  };
  readonly limits?: {
    readonly linear_mps?: number;
    readonly reverse_mps?: number;
    readonly lateral_mps?: number;
    readonly angular_rps?: number;
  };
  readonly features?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly default_stack_kind?: string;
  readonly available_stacks?: readonly EbcStackCatalogItem[];
  readonly mode_catalog?: readonly EbcModeCatalogEntry[];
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
  readonly vio_x?: number;
  readonly vio_y?: number;
  readonly vio_yaw?: number;
  readonly vio_yaw_valid?: boolean;
  readonly map_pose?: EbcMapPose;
  readonly reloc?: EbcRelocSnapshot | null;
  readonly lease?: EbcControlLease | null;
  readonly active_task?: EbcTaskRecord | null;
  readonly keepout_enforced?: boolean;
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
  readonly clientId: string;
  readonly hasApiToken: boolean;
  readonly autoConnect: boolean;
  readonly speedPreset: DeepanoBotSpeedGear;
  readonly enableFaceTracking: boolean;
  readonly enabledCapabilities: DeepanoBotCapabilitiesConfig;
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
  readonly connectionSource: DeepanoBotConnectionSource;
  readonly scanning: boolean;
  readonly discoveredRobots: readonly DeepanoBotDiscoveredRobot[];
  readonly capabilities: EbcCapabilities | null;
  readonly robotState: EbcState | null;
  readonly controlLease: EbcControlLease | null;
  readonly leaseConflict: EbcLeaseConflict | null;
  readonly robotPolicy: EmbodiedPolicy | null;
  readonly policySyncStatus: PolicySyncStatus;
  readonly mapStatus: EbcMapStatus | null;
  readonly mapSnapshot?: EbcMapSnapshotResponse | null;
  readonly lastEvent: PetRobotX5EventLogEntry | null;
  readonly recentEvents: readonly PetRobotX5EventLogEntry[];
  readonly lastFaceTurnAtMs: number | null;
}

export type PetRobotX5Command =
  | {
      readonly type: "update_config";
      readonly x5Host?: string;
      readonly x5Port?: number;
      readonly clientId?: string;
      readonly apiToken?: string;
      readonly autoConnect?: boolean;
      readonly speedPreset?: DeepanoBotSpeedPresetInput;
      readonly speedGear?: DeepanoBotSpeedGear;
      readonly enableFaceTracking?: boolean;
    }
  | {
      readonly type: "update_capabilities";
      readonly patch: Partial<DeepanoBotCapabilitiesConfig>;
    }
  | { readonly type: "sync_policy" }
  | { readonly type: "push_policy" }
  | {
      readonly type: "acquire_lease";
      readonly forceTakeover?: boolean;
      readonly ttlSec?: number;
    }
  | {
      readonly type: "release_lease";
      readonly force?: boolean;
    }
  | { readonly type: "auto_discover" }
  | {
      readonly type: "select_robot";
      readonly host: string;
      readonly port: number;
    }
  | {
      readonly type: "save_place";
      readonly name: string;
      readonly category?: string;
      readonly useCurrentPose?: boolean;
      readonly x?: number;
      readonly y?: number;
      readonly yaw?: number;
    }
  | {
      readonly type: "delete_place";
      readonly name: string;
    }
  | {
      readonly type: "enroll_person";
      readonly displayName: string;
      readonly personId?: string;
      readonly append?: boolean;
    }
  | {
      readonly type: "rename_person";
      readonly personId: string;
      readonly name: string;
    }
  | {
      readonly type: "delete_person";
      readonly personId: string;
    }
  | {
      readonly type: "cancel_task";
      readonly reason?: string;
    }
  | {
      readonly type: "set_map_mode";
      readonly mode: string;
    }
  | {
      readonly type: "reset_map";
      readonly confirm: string;
    }
  | {
      readonly type: "get_map_snapshot";
      readonly sinceCrc?: string;
      readonly maxDim?: number;
    }
  | {
      readonly type: "navigate_goal";
      readonly x?: number;
      readonly y?: number;
      readonly placeName?: string;
    }
  | { readonly type: "refresh_management" }
  | { readonly type: "reconnect" }
  | { readonly type: "refresh_state" }
  | { readonly type: "estop" };
