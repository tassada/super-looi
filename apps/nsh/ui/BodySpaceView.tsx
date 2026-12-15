import { t } from "../i18n";
import { cleanup, computed, effect, signal, Text, View, Scroll, windowSize } from "nsh";
import { Button, Input } from "nsh/base";
import type { createAppStore } from "../store";
import type {
  DeepanoBotSpeedGear,
  EbcCapabilities,
  EbcMapSnapshotResponse,
  EbcMapStatus,
  EbcPersonEntry,
  EbcPlaceEntry,
  EbcStackCatalogItem,
  EbcStackStatusResponse,
} from "../plugins/petrobot-x5/contracts";
import {
  createSingleFlightGate,
  formatX5ErrorMessage,
  getSnapshotCrcToken,
  hasVisualSnapshotChanged,
  isAsyncStackTransitionStarted,
  mergeMapSnapshot,
} from "../runtime/x5-mgmt-client";
import {
  HorizontalValueSlider,
  SteplessWheel,
  SwitchRow,
  VerticalPitchSlider,
} from "./Controls";
import { RetainedPage } from "./RetainedPage";
import { VslamMapCanvas } from "./VslamMapCanvas";

function SignalBars(props: { rssi: number | null }) {
  const level = () => {
    const rssi = props.rssi;
    if (rssi === null) return 3;
    if (rssi >= -55) return 4;
    if (rssi >= -68) return 3;
    if (rssi >= -80) return 2;
    return 1;
  };
  const barClass = (bar: number) =>
    level() >= bar ? "w-1 rounded-full bg-foreground" : "w-1 rounded-full bg-border";

  return (
    <View class="flex-row items-end gap-0.5 h-3.5">
      <View class={barClass(1)} style={{ height: 4 }} />
      <View class={barClass(2)} style={{ height: 7 }} />
      <View class={barClass(3)} style={{ height: 10 }} />
      <View class={barClass(4)} style={{ height: 13 }} />
    </View>
  );
}

function BatteryIcon(props: { percent: number | null; externalPower: boolean }) {
  const fillWidth = () => {
    if (props.percent === null) return 0;
    return Math.max(2, Math.min(16, Math.round((props.percent / 100) * 16)));
  };
  const fillClass = () => {
    if (props.externalPower) return "h-2 rounded-xs bg-verified";
    if (props.percent !== null && props.percent <= 10) return "h-2 rounded-xs bg-destructive";
    if (props.percent !== null && props.percent < 25) return "h-2 rounded-xs bg-warning";
    return "h-2 rounded-xs bg-foreground";
  };

  return (
    <View class="flex-row items-center gap-0.5">
      <View
        class="h-3.5 rounded-xs border border-muted-foreground px-0.5 flex-row items-center"
        style={{ width: 22 }}
      >
        <If when={props.percent !== null}>
          <View class={fillClass()} style={{ width: fillWidth() }} />
        </If>
      </View>
      <View class="w-0.5 h-1.5 rounded-r-xs bg-muted-foreground" />
    </View>
  );
}

const PRIMARY_MODES: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "COMPANION_INTERACT", label: "伴侣" },
  { id: "MAPPING", label: "建图" },
  { id: "NAV_LOCALIZE", label: "巡航" },
  { id: "IDLE", label: "待机" },
];

const MODE_DISPLAY_NAMES: Record<string, string> = {
  COMPANION_INTERACT: "伴侣互动",
  LIFELONG_EXPLORE_EXHAUSTIVE: "全屋精扫巡游",
  LIFELONG_EXPLORE_REIMPL: "快速轮廓建图",
  LIFELONG_EXPLORE: "原厂自动建图",
  MANUAL_MAP: "手动遥控建图",
  NAV_LOCALIZE: "巡航导航",
  IDLE: "待机锁轮",
  OFFLINE: "未启动",
};

function formatModeLabel(mode: string): string {
  const key = mode.trim().toUpperCase();
  return MODE_DISPLAY_NAMES[key] ?? mode;
}

const FALLBACK_STACK_CATALOG: ReadonlyArray<EbcStackCatalogItem> = [
  { id: "FAST_1MS", label: "1m/s 高速建图栈", short_label: "1m/s 高速", cruise_speed_mps: 1.0, camera_hz: 10.0, is_default: true },
  { id: "HOME_6HZ", label: "6Hz 家庭常驻栈", short_label: "6Hz 家庭", cruise_speed_mps: 0.5, camera_hz: 6.0, is_default: false },
];

const SPEED_GEARS: ReadonlyArray<{
  readonly id: DeepanoBotSpeedGear;
  readonly label: string;
  readonly desc: string;
}> = [
  { id: "gentle", label: "温柔", desc: "45%" },
  { id: "standard", label: "标准", desc: "65%" },
  { id: "agile", label: "敏捷", desc: "85%" },
  { id: "high", label: "高速", desc: "1.0m/s" },
];

export function BodySpaceView(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const status = () => props.store.bodyStatus();
  const config = () => props.store.bodyConfiguration();
  const activeTab = () => props.store.bodyActiveTab();
  const isSimulation = () => status().mode === "simulation";
  const isX5Ws = () => status().mode === "x5_ws";
  const hwCaps = () =>
    status().hardwareCapabilities ?? {
      chassisDrive: true,
      inPlaceSpin: true,
      lateralStrafe: isX5Ws(),
      headPitch: !isX5Ws(),
      fillLight: !isX5Ws(),
      mapBuilding: isX5Ws(),
      mapSnapshot: isX5Ws(),
    };

  const x5HostDraft = signal(config().x5Host || "192.168.43.100");
  const x5PortDraft = signal(String(config().x5Port || 18095));
  const x5TokenDraft = signal(config().x5Token || "");

  // Tab 1 Cockpit HUD & Map states
  const hudExpanded = signal(true);
  const mapOverlaysHidden = signal(false);
  const tapToGoMode = signal(false);
  const mapZoom = signal(1);
  const mapSnapshot = signal<EbcMapSnapshotResponse | null>(null);
  const mapStatus = signal<EbcMapStatus | null>(null);
  const stackStatus = signal<EbcStackStatusResponse | null>(null);
  const robotCaps = signal<EbcCapabilities | null>(null);
  const activeSpeedGear = signal<DeepanoBotSpeedGear>("high");
  const mgmtBanner = signal<string | null>(null);
  const mgmtBusy = signal(false);
  const mgmtGate = createSingleFlightGate();
  let transitionRequestedAtMs = 0;
  const resetConfirmOpen = signal(false);
  const pendingStackKind = signal<string | null>(null);
  const markPlaceOpen = signal(false);
  const markPlaceName = signal("");
  const mappingPickerOpen = signal(false);
  const advancedMappingOpen = signal(false);
  let lastJoystickBlockedHintAt = 0;

  // Tab 2 Places & Persons states
  const placesList = signal<EbcPlaceEntry[]>([]);
  const personsList = signal<EbcPersonEntry[]>([]);
  const newPlaceName = signal("");
  const newPersonName = signal("");

  // Tab 3 Advanced collapsed toggles
  const manualConnectOpen = signal(false);
  const devTransportOpen = signal(false);
  const isConnectedX5 = computed(() => isX5Ws() && status().connected);
  let mapEpoch = 0;

  effect(() => {
    const cfg = config();
    if (cfg.x5Host && isConnectedX5()) {
      x5HostDraft.set(cfg.x5Host);
      if (cfg.x5Port) x5PortDraft.set(String(cfg.x5Port));
    } else if (cfg.x5Host && !x5HostDraft().trim()) {
      x5HostDraft.set(cfg.x5Host);
    }
  });

  const canControlMotion = () => status().connected && !status().connecting;
  const canControlHead = () => canControlMotion() && hwCaps().headPitch;
  const canControlLight = () => status().connected && !status().connecting && hwCaps().fillLight;
  const connectionBusy = () => status().scanning || status().connecting;

  const headDraft = signal<number | null>(null);
  type HeadRequest = number | "head_up" | "head_center" | "head_down";
  let requestedHead: HeadRequest | null = null;
  let headWrite: Promise<void> | null = null;
  let headRevision = 0;

  const wheelDraft = signal<{ speed: number; turn: number } | null>(null);
  const wheelResetToken = signal(0);

  const lightDraft = signal<number | null>(null);
  const lastNonZeroBrightness = signal(128);
  type LightRequest =
    | { kind: "set"; brightness: number }
    | { kind: "on"; brightness: number }
    | { kind: "off" };
  let requestedLight: LightRequest | null = null;
  let lightWrite: Promise<void> | null = null;
  let lightRevision = 0;

  const showMgmtBanner = (msg: string) => {
    mgmtBanner.set(msg);
  };

  const isStackTransitioning = () => Boolean(stackStatus()?.transitioning);
  const stackTransitionLabel = () =>
    String(stackStatus()?.transition_label || "").trim() || "视觉栈/地图重启中，请稍候…";
  const mgmtLocked = () => mgmtBusy() || isStackTransitioning();

  const markLocalTransitionStarted = (label: string, serverStack?: EbcStackStatusResponse | null) => {
    transitionRequestedAtMs = Date.now();
    const base = serverStack ?? stackStatus();
    if (base) {
      stackStatus.set({
        ...base,
        transitioning: true,
        transition_label: base.transition_label || label,
      });
    } else {
      stackStatus.set({
        ok: true,
        stack_kind: currentStackKind(),
        running: false,
        transitioning: true,
        transition_label: label,
      });
    }
  };

  const runMgmtAction = async (
    task: () => Promise<void>,
    options?: { readonly allowDuringTransition?: boolean },
  ) => {
    if (!isX5Ws() || !status().connected) return;
    if (!options?.allowDuringTransition && isStackTransitioning()) {
      showMgmtBanner(`正在执行「${stackTransitionLabel()}」，请等待就绪后再操作`);
      return;
    }
    if (mgmtGate.isActive()) return;
    await mgmtGate.run(async () => {
      mgmtBusy.set(true);
      try {
        await task();
      } finally {
        mgmtBusy.set(false);
      }
    });
  };

  // X5 Management API helpers (strictly via typed props.store.x5Mgmt — zero raw /api paths in UI)
  const refreshMapStatusAndPolicy = async () => {
    if (!isX5Ws() || !status().connected) return;
    const [msRes, polRes, stackRes, capsRes] = await Promise.all([
      props.store.x5Mgmt.getMapStatus(),
      props.store.x5Mgmt.getPolicy(),
      props.store.x5Mgmt.getStack(),
      props.store.x5Mgmt.getCapabilities(),
    ]);
    if (msRes.ok && msRes.data) {
      mapStatus.set(msRes.data);
    }
    const gear = polRes.data?.policy?.speed_gear;
    if (gear === "gentle" || gear === "standard" || gear === "agile" || gear === "high") {
      activeSpeedGear.set(gear);
    }
    if (stackRes.ok && stackRes.data) {
      const withinGrace =
        transitionRequestedAtMs > 0 && Date.now() - transitionRequestedAtMs < 2_500;
      if (stackRes.data.transitioning || !withinGrace) {
        stackStatus.set(stackRes.data);
        if (!stackRes.data.transitioning) {
          transitionRequestedAtMs = 0;
        }
      }
    }
    if (capsRes.ok && capsRes.data) {
      robotCaps.set(capsRes.data);
    }
  };

  const refreshPlacesAndPersons = async () => {
    if (!isX5Ws() || !status().connected) return;
    const [pRes, uRes] = await Promise.all([
      props.store.x5Mgmt.listPlaces(),
      props.store.x5Mgmt.listPersons(),
    ]);
    if (pRes.ok && Array.isArray(pRes.data?.places)) {
      placesList.set([...pRes.data.places]);
    }
    if (uRes.ok && Array.isArray(uRes.data?.persons)) {
      personsList.set([...uRes.data.persons]);
    }
  };

  const switchRobotMode = async (mode: string) => {
    const targetMode = mode.trim().toUpperCase();
    if (!targetMode) return;
    await runMgmtAction(async () => {
      if (
        targetMode !== "IDLE" &&
        targetMode === currentMode().toUpperCase() &&
        !mapSnapshot()?.blocker
      ) {
        showMgmtBanner(`当前已处于 ${formatModeLabel(targetMode)}`);
        return;
      }
      const res = await props.store.x5Mgmt.setMapMode(mode);
      if (res.ok && res.data?.ok !== false) {
        const rawData = res.data as Record<string, unknown> | null;
        const nestedState =
          rawData && typeof rawData.state === "object" && rawData.state !== null
            ? (rawData.state as Record<string, unknown>)
            : null;
        const nestedResult =
          rawData && typeof rawData.result === "object" && rawData.result !== null
            ? (rawData.result as Record<string, unknown>)
            : null;
        const nextMode = String(
          res.data?.active_mode ||
            nestedState?.active_mode ||
            nestedResult?.active_mode ||
            mode,
        );
        showMgmtBanner(`已切换至 ${formatModeLabel(nextMode)}`);
        if (!nextMode.toUpperCase().includes("MAP") && !nextMode.toUpperCase().includes("EXPLORE")) {
          mappingPickerOpen.set(false);
        }
        await refreshMapStatusAndPolicy();
      } else {
        if (res.data?.reason_code === "TRANSITION_IN_PROGRESS") {
          void refreshMapStatusAndPolicy();
        }
        showMgmtBanner(formatX5ErrorMessage(res, "模式切换失败"));
      }
    });
  };

  const takeoverControlLease = async () => {
    await runMgmtAction(async () => {
      const res = await props.store.x5Mgmt.acquireLease({ forceTakeover: true });
      if (res.ok && res.data?.ok !== false) {
        showMgmtBanner("已成功接管底盘控制权");
        await refreshMapStatusAndPolicy();
      } else {
        showMgmtBanner(formatX5ErrorMessage(res, "接管控制权失败"));
      }
    });
  };

  const requestSelectVisualStack = (stackKind: string) => {
    if (currentStackKind() === stackKind) {
      showMgmtBanner(`视觉栈已处于 ${stackKind}`);
      return;
    }
    pendingStackKind.set(stackKind);
  };

  const selectVisualStack = async (stackKind: string) => {
    pendingStackKind.set(null);
    await runMgmtAction(async () => {
      const res = await props.store.x5Mgmt.selectStack(stackKind);
      if (res.ok && res.data?.ok !== false) {
        if (isAsyncStackTransitionStarted(res.data)) {
          mapEpoch += 1;
          mapSnapshot.set(null);
          markLocalTransitionStarted(`正在切换视觉栈至 ${stackKind}…`, res.data?.stack ?? null);
          showMgmtBanner(`正在切换视觉栈至 ${stackKind}（约需 45–60 秒），就绪后自动解锁…`);
        } else {
          if (res.data?.stack) {
            stackStatus.set(res.data.stack);
          }
          showMgmtBanner(
            typeof res.data?.message === "string" && res.data.message.trim()
              ? res.data.message.trim()
              : `视觉栈已处于 ${stackKind}`,
          );
          await refreshMapStatusAndPolicy();
        }
      } else {
        if (res.data?.stack) {
          stackStatus.set(res.data.stack);
        }
        showMgmtBanner(formatX5ErrorMessage(res, "视觉栈切换失败"));
      }
    });
  };

  const confirmResetMap = async () => {
    await runMgmtAction(async () => {
      resetConfirmOpen.set(false);
      const res = await props.store.x5Mgmt.resetMap();
      if (res.ok && res.data?.ok !== false) {
        mapEpoch += 1;
        mapSnapshot.set(null);
        if (isAsyncStackTransitionStarted(res.data)) {
          markLocalTransitionStarted("正在重置地图并重启视觉栈…", res.data?.stack ?? null);
          showMgmtBanner("正在重置地图并重启视觉栈（约需 60 秒），就绪后自动解锁操作");
        } else {
          showMgmtBanner("地图已重置（保持当前视觉栈），重启完成后可开始建图");
          await refreshMapStatusAndPolicy();
        }
      } else {
        if (res.data?.stack) {
          stackStatus.set(res.data.stack);
        }
        showMgmtBanner(formatX5ErrorMessage(res, "重置地图失败"));
      }
    });
  };

  const saveCurrentPosePlace = async (rawName: string) => {
    const name = rawName.trim();
    if (!name) return;
    await runMgmtAction(async () => {
      const res = await props.store.x5Mgmt.upsertCurrentPosePlace(name);
      if (res.ok && res.data?.ok !== false) {
        markPlaceName.set("");
        newPlaceName.set("");
        markPlaceOpen.set(false);
        showMgmtBanner(`已标记地点「${name}」`);
        await refreshPlacesAndPersons();
      } else {
        showMgmtBanner(formatX5ErrorMessage(res, "保存地点失败"));
      }
    });
  };

  const navigateToPlace = async (placeName: string) => {
    await runMgmtAction(async () => {
      const res = await props.store.x5Mgmt.navGoto({ place_name: placeName });
      if (res.ok && res.data?.ok !== false && res.data?.accepted !== false) {
        const warn = String(res.data?.warning ?? res.data?.blocker_label ?? "").trim();
        showMgmtBanner(
          warn
            ? `正在前往「${placeName}」（注意：${warn}）`
            : `正在前往「${placeName}」（已自动切至巡航定位）`,
        );
      } else {
        showMgmtBanner(formatX5ErrorMessage(res, "前往地点未受理"));
      }
    });
  };

  const navigateToWorldXY = async (x: number, y: number) => {
    await runMgmtAction(async () => {
      tapToGoMode.set(false);
      const res = await props.store.x5Mgmt.navGoto({ x, y });
      if (res.ok && res.data?.ok !== false && res.data?.accepted !== false) {
        const warn = String(res.data?.warning ?? res.data?.blocker_label ?? "").trim();
        showMgmtBanner(
          warn
            ? `已出发前往 (${x.toFixed(2)}, ${y.toFixed(2)})（注意：${warn}）`
            : `已出发前往 (${x.toFixed(2)}, ${y.toFixed(2)})`,
        );
      } else {
        showMgmtBanner(formatX5ErrorMessage(res, "点图导航未受理"));
      }
    });
  };

  const cancelActiveNav = async () => {
    await runMgmtAction(
      async () => {
        const res = await props.store.x5Mgmt.navCancel("app_user_cancel");
        if (res.ok && res.data?.ok !== false) {
          mapSnapshot.update((prev) =>
            prev ? { ...prev, active_nav_goal: null, nav_goal: null } : prev,
          );
          showMgmtBanner("已取消当前导航任务");
        } else {
          showMgmtBanner(formatX5ErrorMessage(res, "取消导航失败"));
        }
      },
      { allowDuringTransition: true },
    );
  };

  const deletePlace = async (placeName: string) => {
    await runMgmtAction(async () => {
      const res = await props.store.x5Mgmt.deletePlace(placeName);
      if (!res.ok) {
        showMgmtBanner(formatX5ErrorMessage(res, "删除地点失败"));
      }
      await refreshPlacesAndPersons();
    });
  };

  const enrollPerson = async () => {
    const displayName = newPersonName().trim();
    if (!displayName) return;
    await runMgmtAction(async () => {
      const res = await props.store.x5Mgmt.enrollPerson(displayName);
      if (res.ok && res.data?.ok !== false) {
        newPersonName.set("");
        showMgmtBanner(`已发起人员登记「${displayName}」`);
        await refreshPlacesAndPersons();
      } else {
        showMgmtBanner(formatX5ErrorMessage(res, "登记人员失败"));
      }
    });
  };

  const followPerson = async (person: EbcPersonEntry) => {
    await runMgmtAction(async () => {
      const res = await props.store.x5Mgmt.followPerson(person.id);
      if (res.ok && res.data?.accepted !== false && res.data?.ok !== false) {
        showMgmtBanner(`开始跟随「${person.name || person.id}」`);
      } else {
        showMgmtBanner(formatX5ErrorMessage(res, "跟随指令未受理"));
      }
    });
  };

  const deletePerson = async (personId: string) => {
    await runMgmtAction(async () => {
      const res = await props.store.x5Mgmt.deletePerson(personId);
      if (!res.ok) {
        showMgmtBanner(formatX5ErrorMessage(res, "删除人员失败"));
      }
      await refreshPlacesAndPersons();
    });
  };

  const setSpeedGear = async (gear: DeepanoBotSpeedGear) => {
    if (!isX5Ws() || !status().connected) {
      activeSpeedGear.set(gear);
      return;
    }
    await runMgmtAction(async () => {
      activeSpeedGear.set(gear);
      const res = await props.store.x5Mgmt.updatePolicy({ speed_gear: gear });
      if (res.ok && res.data?.ok !== false) {
        showMgmtBanner(`速度档位已设为 ${gear}`);
      } else {
        showMgmtBanner(formatX5ErrorMessage(res, "速度档位同步失败"));
      }
    });
  };

  const connectX5Ws = async () => {
    const host = x5HostDraft().trim() || "192.168.43.100";
    const parsedPort = Number.parseInt(x5PortDraft().trim(), 10);
    const port =
      Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 18095;
    const token = x5TokenDraft().trim();
    x5HostDraft.set(host);
    x5PortDraft.set(String(port));
    await props.store.configureBody({
      mode: "x5_ws",
      x5Host: host,
      x5Port: port,
      x5Token: token,
    });
    await props.store.connectBodyDevice({
      deviceId: `x5-ws://${host}:${port}`,
      deviceName: `PetRobot X5 (${host})`,
    });
  };

  const handleEmergencyStop = () => {
    wheelResetToken.update((n) => n + 1);
    wheelDraft.set(null);
    tapToGoMode.set(false);
    void props.store.stopBody(true);
    if (isX5Ws() && status().connected) {
      void props.store.x5Mgmt.triggerEstop();
      void props.store.x5Mgmt.navCancel("hud_estop");
    }
  };

  // Lifecycle & VSLAM Map Snapshot 1.2 Hz Polling (strictly stops when inactive or transitioning)
  const pageActive = computed(() => props.store.activeSpace() === "body");
  const cockpitMapActive = computed(
    () =>
      pageActive() &&
      activeTab() === "cockpit" &&
      isConnectedX5() &&
      !isStackTransitioning(),
  );

  effect(() => {
    if (!cockpitMapActive()) return;
    let disposed = false;
    let inFlight = false;
    const initialSnap = mapSnapshot();
    let lastCrc =
      initialSnap?.has_map && initialSnap?.image_data_uri
        ? getSnapshotCrcToken(initialSnap)
        : "";
    let lastEpoch = mapEpoch;

    const pollOnce = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      const reqEpoch = mapEpoch;
      if (reqEpoch !== lastEpoch) {
        lastEpoch = reqEpoch;
        lastCrc = "";
      }
      try {
        const res = await props.store.x5Mgmt.getMapSnapshot({
          sinceCrc: lastCrc || undefined,
          maxDim: 512,
        });
        if (disposed || reqEpoch !== mapEpoch) return;
        if (res.status === 304) return;
        if (res.ok && res.data) {
          const prevSnap = mapSnapshot();
          const merged = mergeMapSnapshot(prevSnap, res.data);
          lastCrc =
            merged.has_map && merged.image_data_uri
              ? getSnapshotCrcToken(merged)
              : "";
          if (hasVisualSnapshotChanged(prevSnap, merged)) {
            mapSnapshot.set(merged);
          }
        }
      } finally {
        inFlight = false;
      }
    };

    void refreshMapStatusAndPolicy();
    void pollOnce();
    const timer = setInterval(() => {
      void pollOnce();
    }, 850);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  });

  effect(() => {
    if (!pageActive() || !isConnectedX5() || !isStackTransitioning()) return;
    let disposed = false;
    let inFlight = false;
    const pollStack = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      try {
        const res = await props.store.x5Mgmt.getStack();
        if (disposed || !res.ok || !res.data) return;
        const next = res.data;
        const withinGrace =
          transitionRequestedAtMs > 0 && Date.now() - transitionRequestedAtMs < 2_500;
        if (!next.transitioning && withinGrace) return;
        stackStatus.set(next);
        if (!next.transitioning) {
          transitionRequestedAtMs = 0;
          if (next.running) {
            await refreshMapStatusAndPolicy();
            showMgmtBanner("视觉栈已就绪，可以开始建图或操作");
          }
        }
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => {
      void pollStack();
    }, 2_000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  });

  effect(() => {
    const connected = isConnectedX5();
    const active = pageActive();
    const tab = activeTab();
    if (!active || !connected) return;
    if (tab === "places_persons") {
      void refreshPlacesAndPersons();
    } else if (tab === "capabilities") {
      void refreshMapStatusAndPolicy();
    }
  });

  effect(() => {
    const reported = status().lightBrightness;
    if (reported > 0) {
      lastNonZeroBrightness.set(reported);
    }
  });

  effect(() => {
    if (!canControlMotion()) {
      ++headRevision;
      requestedHead = null;
      if (headDraft() !== null) headDraft.set(null);
      if (wheelDraft() !== null) wheelDraft.set(null);
    }
  });

  effect(() => {
    if (!canControlLight()) {
      ++lightRevision;
      requestedLight = null;
      if (lightDraft() !== null) lightDraft.set(null);
    }
  });

  const stopControls = () => {
    ++headRevision;
    ++lightRevision;
    requestedHead = null;
    requestedLight = null;
    wheelResetToken.update((n) => n + 1);
    wheelDraft.set(null);
    headDraft.set(null);
    lightDraft.set(null);
    markPlaceOpen.set(false);
    resetConfirmOpen.set(false);
    void props.store.stopBody();
  };

  effect(() => {
    if (!pageActive()) stopControls();
  });
  cleanup(() => {
    if (pageActive()) stopControls();
  });

  const flushHead = (): Promise<void> => {
    if (headWrite) return headWrite;
    headWrite = (async () => {
      while (requestedHead !== null) {
        const request = requestedHead;
        requestedHead = null;
        if (typeof request === "number") {
          await props.store.controlBody("head_set", undefined, request);
        } else {
          await props.store.controlBody(request);
        }
      }
    })().finally(() => {
      headWrite = null;
      if (requestedHead !== null) void flushHead();
    });
    return headWrite;
  };

  const requestHead = (degrees: number) => {
    if (!canControlHead()) return Promise.resolve();
    ++headRevision;
    headDraft.set(degrees);
    requestedHead = degrees;
    return flushHead();
  };

  const setHeadPreset = (action: "head_up" | "head_center" | "head_down") => {
    if (!canControlHead()) return;
    const revision = ++headRevision;
    requestedHead = action;
    headDraft.set(action === "head_up" ? 85 : action === "head_down" ? 25 : 55);
    void flushHead().finally(() => {
      if (revision === headRevision) headDraft.set(null);
    });
  };

  const flushLight = (): Promise<void> => {
    if (lightWrite) return lightWrite;
    lightWrite = (async () => {
      while (requestedLight !== null) {
        const request = requestedLight;
        requestedLight = null;
        if (request.kind === "set") {
          await props.store.controlBody("light_set", undefined, undefined, {
            brightness: request.brightness,
          });
        } else if (request.kind === "on") {
          await props.store.controlBody("light_on", undefined, undefined, {
            brightness: request.brightness,
          });
        } else {
          await props.store.controlBody("light_off");
        }
      }
    })().finally(() => {
      lightWrite = null;
      if (requestedLight !== null) void flushLight();
    });
    return lightWrite;
  };

  const effectiveLightBytes = () => {
    if (!status().connected || !hwCaps().fillLight) return 0;
    const draft = lightDraft();
    if (draft !== null) return draft;
    if (!status().lightOn) return 0;
    return status().lightBrightness > 0 ? status().lightBrightness : 128;
  };

  const effectiveLightOn = () => effectiveLightBytes() > 0;
  const effectiveLightPercent = () => Math.round((effectiveLightBytes() / 255) * 100);

  const percentToLightByte = (percent: number): number => {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    if (clamped === 0) return 0;
    return Math.max(1, Math.min(255, Math.round((clamped / 100) * 255)));
  };

  const requestLightPercent = (percent: number) => {
    if (!canControlLight()) return Promise.resolve();
    ++lightRevision;
    const byte = percentToLightByte(percent);
    if (byte > 0) lastNonZeroBrightness.set(byte);
    lightDraft.set(byte);
    requestedLight = byte === 0 ? { kind: "off" } : { kind: "set", brightness: byte };
    return flushLight();
  };

  const toggleLight = () => {
    if (!canControlLight()) return;
    const revision = ++lightRevision;
    if (effectiveLightOn()) {
      lightDraft.set(0);
      requestedLight = { kind: "off" };
    } else {
      const target = Math.max(1, Math.min(255, lastNonZeroBrightness() || 128));
      lightDraft.set(target);
      requestedLight = { kind: "on", brightness: target };
    }
    void flushLight().finally(() => {
      if (revision === lightRevision) lightDraft.set(null);
    });
  };

  const formatSigned = (value: number) => {
    const rounded = Math.round(value);
    if (rounded > 0) return `+${rounded}`;
    return `${rounded}`;
  };

  const activeVector = () => wheelDraft() ?? status().motion;
  const wheelVectorLabel = () => {
    const vec = activeVector();
    if (vec.speed === 0 && vec.turn === 0) return t("wheelVectorIdle");
    return t("wheelVectorLive", {
      speed: formatSigned(vec.speed),
      turn: formatSigned(vec.turn),
    });
  };

  const statusLabel = () => {
    const s = status();
    if (s.connecting) return t("connectingDock");
    if (s.connected) return s.isDocked ? t("dockedReady") : t("connectedPlaceOnDock");
    return t("disconnectedDock");
  };

  const statusDotClass = () => {
    const s = status();
    if (s.connecting) return "w-2 h-2 rounded-full bg-warning";
    if (s.connected) {
      return s.isDocked ? "w-2 h-2 rounded-full bg-verified" : "w-2 h-2 rounded-full bg-warning";
    }
    return "w-2 h-2 rounded-full bg-muted-foreground";
  };

  const currentModeLabel = () => {
    const cur = currentMode();
    const entry = robotCaps()?.mode_catalog?.find(
      (m) => m.id.toUpperCase() === cur.toUpperCase(),
    );
    return entry?.label || formatModeLabel(cur);
  };

  const availableStacks = (): readonly EbcStackCatalogItem[] => {
    const fromStack = stackStatus()?.available_stacks;
    if (Array.isArray(fromStack) && fromStack.length > 0) return fromStack;
    const fromCaps = robotCaps()?.available_stacks;
    if (Array.isArray(fromCaps) && fromCaps.length > 0) return fromCaps;
    return FALLBACK_STACK_CATALOG;
  };

  const currentMode = () =>
    mapSnapshot()?.active_mode ||
    stackStatus()?.active_mode ||
    mapStatus()?.active_mode ||
    "COMPANION_INTERACT";

  const currentStackKind = () =>
    mapSnapshot()?.stack_kind ||
    stackStatus()?.stack_kind ||
    robotCaps()?.default_stack_kind ||
    "FAST_1MS";

  const currentStackShortLabel = () => {
    const kind = currentStackKind();
    const hit = availableStacks().find((s) => s.id === kind);
    return hit?.short_label || hit?.label || kind;
  };

  const activeNavGoal = () => mapSnapshot()?.active_nav_goal ?? null;

  const isMappingMode = () => {
    const cur = currentMode().toUpperCase();
    const entry = robotCaps()?.mode_catalog?.find((m) => m.id.toUpperCase() === cur);
    if (entry && typeof entry.is_mapping === "boolean") {
      return entry.is_mapping;
    }
    return (
      cur === "MANUAL_MAP" ||
      cur === "LIFELONG_EXPLORE" ||
      cur === "LIFELONG_EXPLORE_REIMPL" ||
      cur === "LIFELONG_EXPLORE_EXHAUSTIVE" ||
      cur.includes("EXPLORE")
    );
  };
  const isEmptyMap = () => {
    const snap = mapSnapshot();
    if (snap && typeof snap.is_empty_map === "boolean") return snap.is_empty_map;
    const ms = mapStatus();
    if (ms && typeof ms.is_empty_map === "boolean") return ms.is_empty_map;
    return isX5Ws() && status().connected && !snap?.has_map;
  };
  const mapNodesCount = () =>
    mapSnapshot()?.map_nodes_count ?? mapStatus()?.map_nodes_count ?? 0;

  const physicalLockReason = (): string | null => {
    const snap = mapSnapshot();
    if (!snap) return null;
    if (snap.estop || snap.blocker === "estop") {
      return "物理保护锁止（急停），禁止移动";
    }
    if (snap.low_battery_latched || snap.blocker === "low_battery") {
      return "物理保护锁止（低电），禁止移动";
    }
    const guard = String(snap.guard_state ?? "").toUpperCase();
    const trig = Number(snap.trigger_bits ?? 0);
    if (guard === "HOLD" && (trig & 0x09) !== 0) {
      return "物理保护锁止（机身离地/悬空），禁止移动";
    }
    return null;
  };

  const safetyAlertBanner = (): { readonly severity: "danger" | "warn"; readonly text: string } | null => {
    if (!isX5Ws() || !status().connected) return null;
    const phys = physicalLockReason();
    if (phys) return { severity: "danger", text: phys };
    const snap = mapSnapshot();
    if (!snap) return null;
    if (
      snap.perception_guard_blocking &&
      (snap.perception_guard_reason === "perception_stale" ||
        snap.perception_guard_reason === "perception_and_odom_stale")
    ) {
      return {
        severity: "warn",
        text: "视野全黑，避障与防跌落受限，自动导航已暂停",
      };
    }
    const guard = String(snap.guard_state ?? "").toUpperCase();
    if (guard === "HOLD") {
      return {
        severity: "warn",
        text: "VIO 视觉受阻，已切入保护限速遥控，前向防撞有效",
      };
    }
    if (guard === "RELOC_ONLY") {
      return {
        severity: "warn",
        text: "地图重定位中，可慢速遥控辅助观察环境恢复",
      };
    }
    return null;
  };

  const shouldShowRawBlockerPill = (): boolean => {
    const snap = mapSnapshot();
    if (!isX5Ws() || !snap?.blocker_label) return false;
    if (snap.active_mode === "IDLE" && snap.blocker === "v2_shm_permit_blocked") return false;
    if (
      safetyAlertBanner() !== null &&
      (snap.blocker === "v2_guard_hold" ||
        snap.blocker === "v2_guard_reloc_only" ||
        snap.blocker === "estop" ||
        snap.blocker === "low_battery" ||
        snap.blocker === "perception_guard")
    ) {
      return false;
    }
    return true;
  };

  const handleWheelVectorChange = (speed: number, turn: number) => {
    wheelDraft.set({ speed, turn });
    if ((Math.abs(speed) > 10 || Math.abs(turn) > 10) && isX5Ws() && status().connected) {
      const phys = physicalLockReason();
      if (phys) {
        const now = Date.now();
        if (now - lastJoystickBlockedHintAt > 2500) {
          lastJoystickBlockedHintAt = now;
          showMgmtBanner(phys);
        }
        return;
      }
    }
    void props.store.setBodyDriveVector(speed, turn);
  };

  const wide = () => windowSize().width >= 600;
  const hudWidth = () => {
    const w = windowSize().width;
    if (w >= 900) return Math.min(390, Math.round(w * 0.40));
    if (w >= 600) return Math.min(340, Math.round(w * 0.42));
    return Math.max(260, w - 24);
  };
  const cockpitWheelSize = () => (wide() ? 116 : 112);

  const toggleMapOverlays = () => {
    const next = !mapOverlaysHidden();
    mapOverlaysHidden.set(next);
    if (next) {
      markPlaceOpen.set(false);
      resetConfirmOpen.set(false);
    }
  };

  // =========================================================================
  // Tab 1: Cockpit & Map (100% Full-Canvas VSLAM Map + Translucent Floating HUD)
  // =========================================================================
  const renderCockpitTab = () => (
    <View class="relative flex-1 min-h-0 rounded-2xl overflow-hidden border border-border bg-stage-bg">
      {/* 1. Full-Bleed VSLAM 2D Map Underlay */}
      <VslamMapCanvas
        snapshot={() => mapSnapshot()}
        connected={() => status().connected}
        isX5Mode={isX5Ws}
        tapToGoMode={() => tapToGoMode()}
        zoomScale={() => mapZoom()}
        onTapWorld={(x, y) => void navigateToWorldXY(x, y)}
        onCancelTapToGo={() => tapToGoMode.set(false)}
        onPressPlace={(place) => void navigateToPlace(place.name)}
      />

      {/* 2. Top-Left Floating Status & Empty-Map Onboarding Card (toggleable via mapOverlaysHidden) */}
      <View
        class="absolute top-2.5 left-2.5 gap-2"
        style={{ zIndex: 25, maxWidth: wide() ? 336 : 264, pointerEvents: "box-none" }}
      >
        <If
          when={!mapOverlaysHidden()}
          else={
            <View class="gap-1.5" style={{ pointerEvents: "box-none" }}>
              <View class="flex-row flex-wrap items-center gap-1.5" style={{ pointerEvents: "box-none" }}>
                <Button
                  testID="body-map-overlays-toggle"
                  accessibilityLabel="显示地图浮层"
                  onPress={toggleMapOverlays}
                  style={{ pointerEvents: "auto" }}
                  class="min-h-8 px-3 rounded-full bg-glass-bg border border-stage-pill-border items-center justify-center active:opacity-75"
                >
                  <Text class="text-stage-fg text-[11px] font-semibold">显示浮层</Text>
                </Button>
                <If when={isX5Ws()}>
                  <Button
                    testID="body-map-taptogo-hidden-btn"
                    selected={tapToGoMode()}
                    disabled={!status().connected || !mapSnapshot()?.grid}
                    onPress={() => tapToGoMode.update((v) => !v)}
                    style={{ pointerEvents: "auto" }}
                    class={
                      tapToGoMode()
                        ? "min-h-8 px-3 rounded-full bg-primary items-center justify-center active:opacity-75"
                        : "min-h-8 px-3 rounded-full bg-glass-bg border border-stage-pill-border items-center justify-center active:opacity-75 disabled:opacity-40"
                    }
                  >
                    <Text
                      class={
                        tapToGoMode()
                          ? "text-primary-foreground text-[11px] font-semibold"
                          : "text-stage-fg text-[11px] font-semibold"
                      }
                    >
                      {tapToGoMode() ? t("tapToNavigateActive") : t("tapToNavigate")}
                    </Text>
                  </Button>
                </If>
                <If when={isX5Ws() && activeNavGoal() !== null}>
                  <Button
                    testID="body-map-cancel-nav-hidden-btn"
                    disabled={mgmtBusy()}
                    onPress={() => void cancelActiveNav()}
                    style={{ pointerEvents: "auto" }}
                    class="min-h-8 px-3 rounded-full bg-destructive items-center justify-center active:opacity-75 disabled:opacity-40"
                  >
                    <Text class="text-primary-foreground text-[11px] font-semibold">
                      取消导航
                    </Text>
                  </Button>
                </If>
              </View>
              <If when={isX5Ws() && isStackTransitioning()}>
                <View
                  testID="body-stack-transition-pill-hidden"
                  class="rounded-xl bg-amber-500/20 border border-amber-400/60 px-2.5 py-1"
                  style={{ pointerEvents: "auto" }}
                >
                  <Text class="text-amber-200 text-[11px] font-medium" style={{ numberOfLines: 2 }}>
                    {`⏳ ${stackTransitionLabel()}`}
                  </Text>
                </View>
              </If>
              <If when={safetyAlertBanner() !== null}>
                <View
                  testID="body-map-safety-alert-hidden"
                  class={
                    safetyAlertBanner()?.severity === "danger"
                      ? "rounded-xl bg-destructive/20 border border-destructive/70 px-2.5 py-1"
                      : "rounded-xl bg-amber-500/20 border border-amber-400/60 px-2.5 py-1"
                  }
                  style={{ pointerEvents: "auto" }}
                >
                  <Text
                    class={
                      safetyAlertBanner()?.severity === "danger"
                        ? "text-red-200 text-[11px] font-semibold"
                        : "text-amber-200 text-[11px] font-medium"
                    }
                    style={{ numberOfLines: 2 }}
                  >
                    {`⚠ ${safetyAlertBanner()?.text ?? ""}`}
                  </Text>
                </View>
              </If>
              <If when={shouldShowRawBlockerPill()}>
                <View
                  testID="body-map-blocker-pill-hidden"
                  class="rounded-xl bg-amber-500/20 border border-amber-400/60 px-2.5 py-1"
                  style={{ pointerEvents: "auto" }}
                >
                  <Text class="text-amber-200 text-[11px] font-medium" style={{ numberOfLines: 2 }}>
                    {`⚠ ${mapSnapshot()?.blocker_label ?? ""}`}
                  </Text>
                </View>
              </If>
              <If when={isX5Ws() && status().connected && Boolean(status().x5LeaseConflict)}>
                <View
                  testID="body-lease-conflict-banner"
                  class="rounded-xl bg-amber-500/20 border border-amber-400/60 px-2.5 py-1.5 flex-row items-center justify-between gap-2"
                  style={{ pointerEvents: "auto" }}
                >
                  <Text class="text-amber-200 text-[11px] flex-1" style={{ numberOfLines: 2 }}>
                    {`⚠ 控制权被「${status().x5LeaseConflict?.holderClientId ?? "其他客户端"}」占用（剩 ${Math.ceil(status().x5LeaseConflict?.remainingSec ?? 0)}s），摇杆已拦截`}
                  </Text>
                  <Button
                    testID="body-lease-takeover-btn"
                    disabled={mgmtLocked()}
                    onPress={() => void takeoverControlLease()}
                    class="px-2 py-0.5 rounded-full bg-amber-400 active:opacity-75 disabled:opacity-40"
                  >
                    <Text class="text-black text-[10px] font-semibold">接管控制权</Text>
                  </Button>
                </View>
              </If>
              <If when={mgmtBanner() !== null}>
                <View
                  class="rounded-xl bg-glass-bg border border-stage-pill-border px-2.5 py-1.5 flex-row items-center justify-between gap-2"
                  style={{ pointerEvents: "auto" }}
                >
                  <Text class="text-stage-fg text-[11px] flex-1" style={{ numberOfLines: 2 }}>
                    {mgmtBanner() ?? ""}
                  </Text>
                  <Button onPress={() => mgmtBanner.set(null)} class="px-1.5 py-0.5">
                    <Text class="text-stage-pill-muted text-[11px]">×</Text>
                  </Button>
                </View>
              </If>
            </View>
          }
        >
          <View
            class="rounded-2xl bg-glass-bg border border-stage-pill-border px-3 py-2 gap-1"
            style={{ pointerEvents: "auto" }}
          >
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                <View class={statusDotClass()} />
                <Text
                  class="text-stage-fg text-xs font-semibold flex-1"
                  style={{ numberOfLines: 1 }}
                >
                  {status().deviceName}
                </Text>
              </View>
              <If when={status().powerStatus !== null}>
                <View class="flex-row items-center gap-1">
                  <BatteryIcon
                    percent={status().powerStatus?.batteryPercent ?? null}
                    externalPower={status().powerStatus?.externalPower ?? false}
                  />
                  <Text
                    class="text-stage-fg text-[11px] font-semibold"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {`${status().powerStatus?.batteryPercent ?? 0}%`}
                  </Text>
                </View>
              </If>
              <Button
                testID="body-map-overlays-toggle"
                accessibilityLabel="隐藏地图浮层"
                onPress={toggleMapOverlays}
                class="min-h-6 px-2 rounded-full bg-stage-tile border border-stage-pill-border items-center justify-center active:opacity-75"
              >
                <Text class="text-stage-fg text-[10px] font-medium">隐藏浮层</Text>
              </Button>
            </View>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <If when={isX5Ws() && status().connected}>
                <View class="px-1.5 py-0.5 rounded-full bg-stage-tile border border-stage-pill-border">
                  <Text class="text-stage-fg text-[10px] font-semibold">
                    {currentStackShortLabel()}
                  </Text>
                </View>
              </If>
              <Text class="text-stage-pill-muted text-[11px]" style={{ numberOfLines: 1 }}>
                {`${statusLabel()} · ${currentModeLabel()}`}
              </Text>
              <If when={isX5Ws() && status().connected}>
                <Text
                  class="text-stage-pill-muted text-[11px]"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`· 节点 ${mapNodesCount()}`}
                </Text>
              </If>
            </View>
            <If when={isX5Ws() && isStackTransitioning()}>
              <View
                testID="body-stack-transition-pill"
                class="rounded-lg bg-amber-500/20 border border-amber-400/60 px-2 py-1 mt-0.5"
              >
                <Text class="text-amber-200 text-[11px] font-medium" style={{ numberOfLines: 2 }}>
                  {`⏳ ${stackTransitionLabel()}`}
                </Text>
              </View>
            </If>
            <If when={safetyAlertBanner() !== null}>
              <View
                testID="body-map-safety-alert-pill"
                class={
                  safetyAlertBanner()?.severity === "danger"
                    ? "rounded-lg bg-destructive/20 border border-destructive/70 px-2 py-1 mt-0.5"
                    : "rounded-lg bg-amber-500/20 border border-amber-400/60 px-2 py-1 mt-0.5"
                }
              >
                <Text
                  class={
                    safetyAlertBanner()?.severity === "danger"
                      ? "text-red-200 text-[11px] font-semibold"
                      : "text-amber-200 text-[11px] font-medium"
                  }
                  style={{ numberOfLines: 2 }}
                >
                  {`⚠ ${safetyAlertBanner()?.text ?? ""}`}
                </Text>
              </View>
            </If>
            <If when={shouldShowRawBlockerPill()}>
              <View
                testID="body-map-blocker-pill"
                class="rounded-lg bg-amber-500/20 border border-amber-400/60 px-2 py-1 mt-0.5"
              >
                <Text class="text-amber-200 text-[11px] font-medium" style={{ numberOfLines: 2 }}>
                  {`⚠ ${mapSnapshot()?.blocker_label ?? ""}`}
                </Text>
              </View>
            </If>
            <If when={isX5Ws() && status().connected && Boolean(status().x5LeaseConflict)}>
              <View
                testID="body-lease-conflict-pill"
                class="rounded-lg bg-amber-500/20 border border-amber-400/60 px-2 py-1 mt-0.5 flex-row items-center justify-between gap-2"
              >
                <Text class="text-amber-200 text-[11px] font-medium flex-1" style={{ numberOfLines: 2 }}>
                  {`⚠ 控制权被「${status().x5LeaseConflict?.holderClientId ?? "其他客户端"}」占用（剩 ${Math.ceil(status().x5LeaseConflict?.remainingSec ?? 0)}s），摇杆已拦截`}
                </Text>
                <Button
                  testID="body-lease-takeover-pill-btn"
                  disabled={mgmtLocked()}
                  onPress={() => void takeoverControlLease()}
                  class="px-2 py-0.5 rounded-full bg-amber-400 active:opacity-75 disabled:opacity-40"
                >
                  <Text class="text-black text-[10px] font-semibold">接管控制权</Text>
                </Button>
              </View>
            </If>
          </View>

          {/* Empty-Map Onboarding Banner (compact 2-level hierarchy) */}
          <If when={isX5Ws() && status().connected && isEmptyMap() && !isMappingMode()}>
            <View
              testID="body-empty-map-banner"
              class="rounded-2xl bg-glass-bg border border-stage-pill-border p-2.5 gap-2"
              style={{ pointerEvents: "auto" }}
            >
              <Text class="text-stage-fg text-xs font-semibold">{t("emptyMapTitle")}</Text>
              <View class="flex-row items-center gap-2">
                <Button
                  testID="body-start-fast-contour-map"
                  disabled={!status().connected || mgmtLocked()}
                  onPress={() => void switchRobotMode("LIFELONG_EXPLORE_REIMPL")}
                  class="flex-1 min-h-9 px-2 rounded-xl bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                >
                  <Text class="text-primary-foreground text-[11px] font-semibold">
                    快速建图
                  </Text>
                </Button>
                <Button
                  testID="body-start-auto-explore"
                  disabled={!status().connected || mgmtLocked()}
                  onPress={() => void switchRobotMode("LIFELONG_EXPLORE_EXHAUSTIVE")}
                  class="flex-1 min-h-9 px-2 rounded-xl bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                >
                  <Text class="text-primary-foreground text-[11px] font-semibold">
                    全屋精扫
                  </Text>
                </Button>
                <Button
                  testID="body-start-manual-map"
                  disabled={!status().connected || mgmtLocked()}
                  onPress={() => void switchRobotMode("MANUAL_MAP")}
                  class="flex-1 min-h-9 px-2.5 rounded-xl bg-stage-tile border border-stage-pill-border items-center justify-center active:opacity-75 disabled:opacity-40"
                >
                  <Text class="text-stage-fg text-[11px] font-semibold">
                    {t("startManualMapping")}
                  </Text>
                </Button>
              </View>
            </View>
          </If>

          {/* Active Mapping Banner */}
          <If when={isX5Ws() && status().connected && isMappingMode()}>
            <View
              testID="body-active-mapping-banner"
              class="rounded-2xl bg-glass-bg border border-warning px-3 py-2 flex-row items-center justify-between gap-2"
              style={{ pointerEvents: "auto" }}
            >
              <Text class="text-stage-fg text-[11px] font-semibold flex-1">
                {`正在建图 · ${currentModeLabel()}`}
              </Text>
              <Button
                testID="body-stop-mapping-btn"
                disabled={mgmtLocked()}
                onPress={() => void switchRobotMode("COMPANION_INTERACT")}
                class="min-h-8 px-2.5 rounded-lg bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
              >
                <Text class="text-primary-foreground text-[11px] font-semibold">
                  {t("stopMappingAndSave")}
                </Text>
              </Button>
            </View>
          </If>

          <If when={mgmtBanner() !== null}>
            <View
              class="rounded-xl bg-glass-bg border border-stage-pill-border px-2.5 py-1.5 flex-row items-center justify-between gap-2"
              style={{ pointerEvents: "auto" }}
            >
              <Text class="text-stage-fg text-[11px] flex-1" style={{ numberOfLines: 2 }}>
                {mgmtBanner() ?? ""}
              </Text>
              <Button onPress={() => mgmtBanner.set(null)} class="px-1.5 py-0.5">
                <Text class="text-stage-pill-muted text-[11px]">×</Text>
              </Button>
            </View>
          </If>
        </If>
      </View>

      {/* 3. Bottom-Left Floating Translucent Map Toolbar (hidden when mapOverlaysHidden is true) */}
      <If when={!mapOverlaysHidden()}>
        <View
          class="absolute bottom-2.5 left-2.5 gap-2"
          style={{ zIndex: 20, pointerEvents: "box-none" }}
        >
        <If when={isX5Ws()}>
          <View
            class="flex-row items-center gap-1.5 rounded-full bg-glass-bg border border-stage-pill-border p-1"
            style={{ pointerEvents: "auto" }}
          >
            <Button
              testID="body-map-center-btn"
              onPress={() => mapZoom.set(1)}
              class="h-8 px-2.5 rounded-full bg-stage-tile items-center justify-center active:opacity-75"
            >
              <Text class="text-stage-fg text-[11px] font-medium">{t("centerMap")}</Text>
            </Button>
            <Button
              testID="body-map-taptogo-btn"
              selected={tapToGoMode()}
              disabled={!status().connected || mgmtLocked() || !mapSnapshot()?.grid}
              onPress={() => tapToGoMode.update((v) => !v)}
              class={
                tapToGoMode()
                  ? "h-8 px-2.5 rounded-full bg-primary items-center justify-center active:opacity-75"
                  : "h-8 px-2.5 rounded-full bg-stage-tile items-center justify-center active:opacity-75 disabled:opacity-40"
              }
            >
              <Text
                class={
                  tapToGoMode()
                    ? "text-primary-foreground text-[11px] font-semibold"
                    : "text-stage-fg text-[11px] font-medium"
                }
              >
                {tapToGoMode() ? t("tapToNavigateActive") : t("tapToNavigate")}
              </Text>
            </Button>
            <If when={activeNavGoal() !== null}>
              <Button
                testID="body-map-cancel-nav-btn"
                disabled={mgmtBusy()}
                onPress={() => void cancelActiveNav()}
                class="h-8 px-2.5 rounded-full bg-destructive items-center justify-center active:opacity-75 disabled:opacity-40"
              >
                <Text class="text-primary-foreground text-[11px] font-semibold">取消导航</Text>
              </Button>
            </If>
            <Button
              testID="body-map-mark-btn"
              disabled={!status().connected || mgmtLocked()}
              onPress={() => {
                resetConfirmOpen.set(false);
                markPlaceOpen.update((v) => !v);
              }}
              class="h-8 px-2.5 rounded-full bg-stage-tile items-center justify-center active:opacity-75 disabled:opacity-40"
            >
              <Text class="text-stage-fg text-[11px] font-medium">{t("markCurrentPlace")}</Text>
            </Button>
            <Button
              testID="body-map-reset-btn"
              disabled={!status().connected || mgmtLocked()}
              onPress={() => {
                markPlaceOpen.set(false);
                resetConfirmOpen.update((v) => !v);
              }}
              class="h-8 px-2.5 rounded-full bg-stage-tile items-center justify-center active:opacity-75 disabled:opacity-40"
            >
              <Text class="text-destructive text-[11px] font-semibold">{t("resetMapLabel")}</Text>
            </Button>
          </View>
        </If>
      </View>
      </If>

      {/* 4. Right-Side Translucent Floating Control Overlay:
             When mapOverlaysHidden is true, keep ONLY the compact Joystick + E-STOP pod so the map stays unobstructed */}
      <View
        class={
          mapOverlaysHidden()
            ? "absolute bottom-2.5 right-2.5 items-end justify-end"
            : "absolute top-2.5 right-2.5 bottom-2.5 items-end justify-start"
        }
        style={{ zIndex: 10, pointerEvents: "box-none" }}
      >
        <If
          when={!mapOverlaysHidden()}
          else={
            <View
              testID="body-joystick-minimal-pod"
              class="rounded-2xl bg-glass-bg border border-stage-pill-border p-2 items-center gap-1.5"
              style={{ width: cockpitWheelSize() + 28, pointerEvents: "auto" }}
            >
              <View class="w-full flex-row items-center justify-between gap-1">
                <Text
                  testID="body-wheel-vector"
                  class="text-stage-fg text-[10px] font-medium flex-1"
                  style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
                >
                  {wheelVectorLabel()}
                </Text>
                <Button
                  testID="body-wheel-stop"
                  accessibilityLabel={t("wheelStop")}
                  disabled={!status().connected}
                  onPress={handleEmergencyStop}
                  class="min-h-7 px-2 rounded-full bg-destructive items-center justify-center active:opacity-75 disabled:opacity-40"
                >
                  <Text class="text-primary-foreground text-[10px] font-bold">
                    {t("wheelStop")}
                  </Text>
                </Button>
              </View>
              <SteplessWheel
                testID="body-wheel-joystick"
                accessibilityLabel={t("directionalWheel")}
                disabled={!canControlMotion()}
                resetToken={wheelResetToken()}
                size={cockpitWheelSize()}
                onVectorChange={(speed, turn) => {
                  handleWheelVectorChange(speed, turn);
                }}
                onRelease={() => {
                  wheelDraft.set(null);
                  void props.store.stopBody();
                }}
              />
            </View>
          }
        >
        <If
          when={hudExpanded()}
          else={
            <Button
              testID="body-hud-toggle"
              onPress={() => hudExpanded.set(true)}
              style={{ pointerEvents: "auto" }}
              class="min-h-10 px-3.5 rounded-full bg-glass-bg border border-stage-pill-border items-center justify-center active:opacity-75"
            >
              <Text class="text-stage-fg text-xs font-semibold">{t("floatingHudShow")}</Text>
            </Button>
          }
        >
          <View
            testID="body-floating-hud"
            class="rounded-2xl bg-glass-bg border border-stage-pill-border p-2.5 gap-2"
            style={{
              width: hudWidth(),
              maxHeight: "100%",
              pointerEvents: "auto",
            }}
          >
            {/* HUD Header: Title + Collapse + Stop */}
            <View class="flex-row items-center justify-between gap-1.5">
              <Text class="text-stage-fg text-xs font-semibold flex-1" style={{ numberOfLines: 1 }}>
                {t("directionalWheel")}
              </Text>
              <Button
                testID="body-wheel-stop"
                accessibilityLabel={t("wheelStop")}
                disabled={!status().connected}
                onPress={handleEmergencyStop}
                class="min-h-8 px-2.5 rounded-full bg-destructive items-center justify-center active:opacity-75 disabled:opacity-40"
              >
                <Text class="text-primary-foreground text-[11px] font-bold">
                  {t("wheelStop")}
                </Text>
              </Button>
              <Button
                testID="body-hud-toggle"
                onPress={() => hudExpanded.set(false)}
                class="min-h-8 px-2.5 rounded-full bg-stage-tile border border-stage-pill-border items-center justify-center active:opacity-75"
              >
                <Text class="text-stage-fg text-[11px] font-medium">{t("floatingHudHide")}</Text>
              </Button>
            </View>

            {/* 1st-Level Primary Modes (4 peer everyday modes: 伴侣 / 建图 / 巡航 / 待机) */}
            <If when={isX5Ws()}>
              <View class="gap-1.5">
                <View class="flex-row items-center gap-1">
                  <Each of={PRIMARY_MODES} key={(m) => m.id}>
                    {(m) => {
                      const active = () =>
                        m().id === "MAPPING"
                          ? isMappingMode() || mappingPickerOpen()
                          : currentMode().toUpperCase() === m().id;
                      const label = () =>
                        m().id === "MAPPING" && isMappingMode() ? "建图中" : m().label;
                      return (
                        <Button
                          testID={`body-quick-mode-${m().id}`}
                          selected={active()}
                          disabled={!status().connected || mgmtLocked()}
                          onPress={() => {
                            if (m().id === "MAPPING") {
                              mappingPickerOpen.update((v) => !v);
                            } else {
                              mappingPickerOpen.set(false);
                              void switchRobotMode(m().id);
                            }
                          }}
                          class={
                            active()
                              ? "flex-1 h-8 px-2 rounded-full bg-primary items-center justify-center active:opacity-75"
                              : "flex-1 h-8 px-2 rounded-full bg-stage-tile border border-stage-pill-border items-center justify-center active:opacity-75 disabled:opacity-40"
                          }
                        >
                          <Text
                            class={
                              active()
                                ? "text-primary-foreground text-[11px] font-semibold"
                                : "text-stage-fg text-[11px] font-medium"
                            }
                          >
                            {label()}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>

                {/* 2nd-Level Mapping Strategy Panel (shown only when user opens 建图 or is mapping) */}
                <If when={mappingPickerOpen() || isMappingMode()}>
                  <View
                    testID="body-mapping-strategy-panel"
                    class="rounded-xl bg-stage-tile border border-stage-pill-border p-2 gap-1.5"
                  >
                    <View class="flex-row items-center justify-between gap-1.5">
                      <Text class="text-stage-pill-muted text-[10px] font-medium">
                        {isMappingMode() ? `当前：${currentModeLabel()}` : "选择建图方式"}
                      </Text>
                      <Button
                        testID="body-mapping-advanced-toggle"
                        onPress={() => advancedMappingOpen.update((v) => !v)}
                        class="px-1.5 py-0.5 rounded-full active:opacity-75"
                      >
                        <Text class="text-stage-pill-muted text-[10px]">
                          {advancedMappingOpen() ? "收起算法 ▲" : "更多算法 ▾"}
                        </Text>
                      </Button>
                    </View>
                    <View class="flex-row items-center gap-1.5">
                      <Button
                        testID="body-quick-mode-LIFELONG_EXPLORE_REIMPL"
                        selected={currentMode().toUpperCase() === "LIFELONG_EXPLORE_REIMPL"}
                        disabled={!status().connected || mgmtLocked()}
                        onPress={() => void switchRobotMode("LIFELONG_EXPLORE_REIMPL")}
                        class={
                          currentMode().toUpperCase() === "LIFELONG_EXPLORE_REIMPL"
                            ? "flex-1 h-7 px-1.5 rounded-lg bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                            : "flex-1 h-7 px-1.5 rounded-lg bg-stage-bg border border-stage-pill-border items-center justify-center active:opacity-75 disabled:opacity-40"
                        }
                      >
                        <Text
                          class={
                            currentMode().toUpperCase() === "LIFELONG_EXPLORE_REIMPL"
                              ? "text-primary-foreground text-[10px] font-semibold"
                              : "text-stage-fg text-[10px] font-medium"
                          }
                        >
                          快速轮廓
                        </Text>
                      </Button>
                      <Button
                        testID="body-quick-mode-LIFELONG_EXPLORE_EXHAUSTIVE"
                        selected={currentMode().toUpperCase() === "LIFELONG_EXPLORE_EXHAUSTIVE"}
                        disabled={!status().connected || mgmtLocked()}
                        onPress={() => void switchRobotMode("LIFELONG_EXPLORE_EXHAUSTIVE")}
                        class={
                          currentMode().toUpperCase() === "LIFELONG_EXPLORE_EXHAUSTIVE"
                            ? "flex-1 h-7 px-1.5 rounded-lg bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                            : "flex-1 h-7 px-1.5 rounded-lg bg-stage-bg border border-stage-pill-border items-center justify-center active:opacity-75 disabled:opacity-40"
                        }
                      >
                        <Text
                          class={
                            currentMode().toUpperCase() === "LIFELONG_EXPLORE_EXHAUSTIVE"
                              ? "text-primary-foreground text-[10px] font-semibold"
                              : "text-stage-fg text-[10px] font-medium"
                          }
                        >
                          全屋精扫
                        </Text>
                      </Button>
                      <Button
                        testID="body-quick-mode-MANUAL_MAP"
                        selected={currentMode().toUpperCase() === "MANUAL_MAP"}
                        disabled={!status().connected || mgmtLocked()}
                        onPress={() => void switchRobotMode("MANUAL_MAP")}
                        class={
                          currentMode().toUpperCase() === "MANUAL_MAP"
                            ? "flex-1 h-7 px-1.5 rounded-lg bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                            : "flex-1 h-7 px-1.5 rounded-lg bg-stage-bg border border-stage-pill-border items-center justify-center active:opacity-75 disabled:opacity-40"
                        }
                      >
                        <Text
                          class={
                            currentMode().toUpperCase() === "MANUAL_MAP"
                              ? "text-primary-foreground text-[10px] font-semibold"
                              : "text-stage-fg text-[10px] font-medium"
                          }
                        >
                          手动建图
                        </Text>
                      </Button>
                    </View>
                    <If when={advancedMappingOpen()}>
                      <View class="flex-row items-center gap-1.5">
                        <Button
                          testID="body-quick-mode-LIFELONG_EXPLORE"
                          selected={currentMode().toUpperCase() === "LIFELONG_EXPLORE"}
                          disabled={!status().connected || mgmtLocked()}
                          onPress={() => void switchRobotMode("LIFELONG_EXPLORE")}
                          class={
                            currentMode().toUpperCase() === "LIFELONG_EXPLORE"
                              ? "flex-1 h-7 px-2 rounded-lg bg-primary items-center justify-center active:opacity-75"
                              : "flex-1 h-7 px-2 rounded-lg bg-stage-bg border border-stage-pill-border items-center justify-center active:opacity-75 disabled:opacity-40"
                          }
                        >
                          <Text
                            class={
                              currentMode().toUpperCase() === "LIFELONG_EXPLORE"
                                ? "text-primary-foreground text-[10px] font-semibold"
                                : "text-stage-pill-muted text-[10px] font-medium"
                            }
                          >
                            原厂自动建图
                          </Text>
                        </Button>
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            </If>

            {/* Main HUD Body: Joystick + Capability-Gated Head & Fill Light */}
            <Scroll class="flex-1" contentClass="gap-2">
              <View class="flex-row items-stretch gap-2">
                {/* 360° Stepless Analog Wheel */}
                <View class="flex-1 rounded-xl bg-stage-tile border border-stage-pill-border p-2 items-center justify-between gap-1">
                  <SteplessWheel
                    testID="body-wheel-joystick"
                    accessibilityLabel={t("directionalWheel")}
                    disabled={!canControlMotion()}
                    resetToken={wheelResetToken()}
                    size={cockpitWheelSize()}
                    onVectorChange={(speed, turn) => {
                      handleWheelVectorChange(speed, turn);
                    }}
                    onRelease={() => {
                      wheelDraft.set(null);
                      void props.store.stopBody();
                    }}
                  />
                  <Text
                    testID="body-wheel-vector"
                    class="w-full text-stage-fg text-[11px] font-medium text-center"
                    style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
                  >
                    {wheelVectorLabel()}
                  </Text>
                </View>

                {/* Head Pitch (Grayed Out + Disabled When Unsupported) */}
                <View
                  testID="body-head-card"
                  class={
                    hwCaps().headPitch
                      ? "w-28 rounded-xl bg-stage-tile border border-stage-pill-border px-2 py-1.5 justify-between gap-1"
                      : "w-28 rounded-xl bg-stage-tile border border-stage-pill-border px-2 py-1.5 justify-between gap-1 opacity-40"
                  }
                >
                  <View class="flex-row items-center justify-between gap-1">
                    <View class="flex-1 justify-between">
                      <Button
                        testID="body-head-up"
                        disabled={!canControlHead()}
                        onPress={() => setHeadPreset("head_up")}
                        class="min-h-8 justify-center active:opacity-75 disabled:opacity-45"
                      >
                        <Text class="text-stage-fg text-[11px] font-medium">{t("headUp")}</Text>
                      </Button>
                      <Button
                        testID="body-head-center"
                        disabled={!canControlHead()}
                        accessibilityLabel={t("headCenter")}
                        onPress={() => setHeadPreset("head_center")}
                        class="min-h-8 justify-center active:opacity-75 disabled:opacity-45"
                      >
                        <Text
                          testID="body-head-degrees"
                          class="text-stage-fg text-base font-bold"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {hwCaps().headPitch
                            ? `${Math.round((headDraft() ?? status().headDegrees) * 10) / 10}°`
                            : "--"}
                        </Text>
                      </Button>
                      <Button
                        testID="body-head-down"
                        disabled={!canControlHead()}
                        onPress={() => setHeadPreset("head_down")}
                        class="min-h-8 justify-center active:opacity-75 disabled:opacity-45"
                      >
                        <Text class="text-stage-fg text-[11px] font-medium">{t("headDown")}</Text>
                      </Button>
                    </View>
                    <VerticalPitchSlider
                      testID="body-head-slider"
                      accessibilityLabel={t("headPitchSlider")}
                      min={25}
                      max={85}
                      step={0}
                      value={headDraft() ?? status().headDegrees}
                      disabled={!canControlHead()}
                      onChange={(deg) => {
                        void requestHead(deg);
                      }}
                      onChangeEnd={(deg) => {
                        const finished = requestHead(deg);
                        const revision = headRevision;
                        void finished.finally(() => {
                          if (revision === headRevision) headDraft.set(null);
                        });
                      }}
                    />
                  </View>
                  <If when={!hwCaps().headPitch}>
                    <Text
                      testID="body-head-unsupported-label"
                      class="text-stage-pill-muted text-[10px] text-center"
                      style={{ numberOfLines: 2 }}
                    >
                      {t("headPitchUnsupported")}
                    </Text>
                  </If>
                </View>
              </View>

              {/* Fill Light Card (Grayed Out + Disabled When Unsupported) */}
              <View
                testID="body-light-card"
                class={
                  hwCaps().fillLight
                    ? "rounded-xl bg-stage-tile border border-stage-pill-border px-2.5 py-1.5 gap-1"
                    : "rounded-xl bg-stage-tile border border-stage-pill-border px-2.5 py-1.5 gap-1 opacity-40"
                }
              >
                <Button
                  testID="body-light-toggle"
                  selected={effectiveLightOn()}
                  disabled={!canControlLight()}
                  onPress={() => toggleLight()}
                  class={
                    effectiveLightOn()
                      ? "min-h-9 w-full rounded-lg bg-primary px-2.5 flex-row items-center justify-between gap-2 active:opacity-75 disabled:opacity-45"
                      : "min-h-9 w-full rounded-lg bg-stage-bg border border-stage-pill-border px-2.5 flex-row items-center justify-between gap-2 active:opacity-75 disabled:opacity-45"
                  }
                >
                  <Text
                    testID="body-light-status-label"
                    class={
                      effectiveLightOn()
                        ? "text-primary-foreground text-[11px] font-semibold flex-1"
                        : "text-stage-fg text-[11px] font-medium flex-1"
                    }
                    style={{ numberOfLines: 1 }}
                  >
                    {hwCaps().fillLight
                      ? effectiveLightOn()
                        ? t("fillLightOn")
                        : t("fillLightOff")
                      : t("fillLightUnsupported")}
                  </Text>
                  <Text
                    testID="body-light-brightness-value"
                    class={
                      effectiveLightOn()
                        ? "text-primary-foreground text-[11px] font-semibold"
                        : "text-stage-pill-muted text-[11px] font-medium"
                    }
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {hwCaps().fillLight ? `${effectiveLightPercent()}%` : t("hardwareUnsupportedTag")}
                  </Text>
                </Button>
                <HorizontalValueSlider
                  testID="body-light-slider"
                  accessibilityLabel={t("fillLightBrightness")}
                  min={0}
                  max={100}
                  step={1}
                  value={effectiveLightPercent()}
                  disabled={!canControlLight()}
                  onChange={(pct) => {
                    void requestLightPercent(pct);
                  }}
                  onChangeEnd={(pct) => {
                    const finished = requestLightPercent(pct);
                    const revision = lightRevision;
                    void finished.finally(() => {
                      if (revision === lightRevision) lightDraft.set(null);
                    });
                  }}
                />
              </View>
                </Scroll>
          </View>
        </If>
        </If>
      </View>

      {/* 5. Top-Layer Centered Modals (zIndex: 60 — NEVER obscured by top-left/bottom-left overlays) */}
      <If when={markPlaceOpen() || resetConfirmOpen()}>
        <View
          testID="body-map-modal-backdrop"
          class="absolute inset-0 items-center justify-center px-4 bg-backdrop"
          style={{ zIndex: 60, pointerEvents: "auto" }}
        >
          <If when={markPlaceOpen()}>
            <View
              testID="body-mark-place-card"
              class="rounded-2xl bg-card border border-border p-3.5 gap-3"
              style={{ width: 300, maxWidth: "100%" }}
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-foreground text-sm font-semibold">{t("markCurrentPlace")}</Text>
                <Button
                  testID="body-mark-place-close"
                  accessibilityLabel="关闭"
                  onPress={() => {
                    markPlaceOpen.set(false);
                    markPlaceName.set("");
                  }}
                  class="min-w-7 min-h-7 px-2 rounded-full bg-muted border border-border items-center justify-center active:opacity-75"
                >
                  <Text class="text-foreground text-xs font-semibold">×</Text>
                </Button>
              </View>
              <Input
                testID="body-mark-place-input"
                value={markPlaceName()}
                onChange={(e) => markPlaceName.set(e.value)}
                placeholder="输入地点名，如 客厅"
                class="h-10 rounded-xl border border-border bg-background px-3 text-foreground text-xs"
              />
              <View class="flex-row items-center gap-2">
                <Button
                  testID="body-mark-place-cancel"
                  onPress={() => {
                    markPlaceOpen.set(false);
                    markPlaceName.set("");
                  }}
                  class="flex-1 h-9 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75"
                >
                  <Text class="text-foreground text-xs font-medium">取消</Text>
                </Button>
                <Button
                  testID="body-mark-place-save"
                  disabled={mgmtLocked() || !markPlaceName().trim()}
                  onPress={() => void saveCurrentPosePlace(markPlaceName())}
                  class="flex-1 h-9 rounded-xl bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                >
                  <Text class="text-primary-foreground text-xs font-semibold">保存</Text>
                </Button>
              </View>
            </View>
          </If>

          <If when={resetConfirmOpen()}>
            <View
              testID="body-reset-map-confirm"
              class="rounded-2xl bg-card border border-destructive p-3.5 gap-3"
              style={{ width: 300, maxWidth: "100%" }}
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-foreground text-sm font-semibold">{t("resetMapConfirmTitle")}</Text>
                <Button
                  accessibilityLabel="关闭"
                  onPress={() => resetConfirmOpen.set(false)}
                  class="min-w-7 min-h-7 px-2 rounded-full bg-muted border border-border items-center justify-center active:opacity-75"
                >
                  <Text class="text-foreground text-xs font-semibold">×</Text>
                </Button>
              </View>
              <Text class="text-muted-foreground text-xs">{t("resetMapConfirmDesc")}</Text>
              <View class="flex-row items-center gap-2">
                <Button
                  onPress={() => resetConfirmOpen.set(false)}
                  class="flex-1 h-9 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75"
                >
                  <Text class="text-foreground text-xs font-medium">取消</Text>
                </Button>
                <Button
                  testID="body-reset-map-confirm-btn"
                  disabled={mgmtLocked()}
                  onPress={() => void confirmResetMap()}
                  class="flex-1 h-9 rounded-xl bg-destructive items-center justify-center active:opacity-75 disabled:opacity-40"
                >
                  <Text class="text-primary-foreground text-xs font-semibold">确认重置</Text>
                </Button>
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );

  // =========================================================================
  // Tab 2: Places & Persons
  // =========================================================================
  const renderPlacesPersonsTab = () => (
    <Scroll class="flex-1" contentClass="gap-3 pb-6">
      {/* Semantic Places Card */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
        <View class="flex-row items-center justify-between">
          <Text class="text-foreground text-sm font-semibold">已标注语义地点</Text>
          <Button
            onPress={() => void refreshPlacesAndPersons()}
            class="min-h-8 px-2.5 rounded-full border border-border bg-muted items-center justify-center active:opacity-75"
          >
            <Text class="text-foreground text-xs font-medium">{t("refreshPower")}</Text>
          </Button>
        </View>

        <View class="flex-row items-center gap-2">
          <Input
            testID="body-new-place-input"
            value={newPlaceName()}
            onChange={(e) => newPlaceName.set(e.value)}
            placeholder="地点名称（如 客厅、充电座）"
            class="flex-1 h-10 rounded-xl border border-border bg-background px-3 text-foreground text-xs"
          />
          <Button
            testID="body-save-place-btn"
            disabled={!status().connected || mgmtLocked() || !newPlaceName().trim()}
            onPress={() => void saveCurrentPosePlace(newPlaceName())}
            class="h-10 px-3.5 rounded-xl bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
          >
            <Text class="text-primary-foreground text-xs font-semibold">标记当前位置</Text>
          </Button>
        </View>

        <If
          when={placesList().length > 0}
          else={
            <View class="rounded-xl border border-border bg-muted px-3 py-2.5">
              <Text class="text-muted-foreground text-xs">
                暂无已标注地点。将小车开到房间中心后点击「标记当前位置」即可保存。
              </Text>
            </View>
          }
        >
          <View class="gap-2">
            <Each of={placesList()} key={(p) => p.name}>
              {(place) => (
                <View class="rounded-xl border border-border bg-muted px-3 py-2 flex-row items-center justify-between gap-2">
                  <View class="flex-1 min-w-0">
                    <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                      {place().name}
                    </Text>
                    <Text
                      class="text-muted-foreground text-[11px]"
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {`x=${place().x.toFixed(2)}m, y=${place().y.toFixed(2)}m`}
                    </Text>
                  </View>
                  <Button
                    disabled={!status().connected || mgmtLocked()}
                    onPress={() => void navigateToPlace(place().name)}
                    class="min-h-9 px-3 rounded-full bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                  >
                    <Text class="text-primary-foreground text-xs font-semibold">前往</Text>
                  </Button>
                  <Button
                    disabled={!status().connected || mgmtLocked()}
                    onPress={() => void deletePlace(place().name)}
                    class="min-h-9 px-2.5 rounded-full border border-border bg-card items-center justify-center active:opacity-75 disabled:opacity-40"
                  >
                    <Text class="text-destructive text-xs font-medium">删除</Text>
                  </Button>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* ReID Persons Card */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
        <Text class="text-foreground text-sm font-semibold">已建档人员 (ReID 跟随)</Text>
        <View class="flex-row items-center gap-2">
          <Input
            testID="body-new-person-input"
            value={newPersonName()}
            onChange={(e) => newPersonName.set(e.value)}
            placeholder="成员称呼（如 爸爸、小高）"
            class="flex-1 h-10 rounded-xl border border-border bg-background px-3 text-foreground text-xs"
          />
          <Button
            testID="body-enroll-person-btn"
            disabled={!status().connected || mgmtLocked() || !newPersonName().trim()}
            onPress={() => void enrollPerson()}
            class="h-10 px-3.5 rounded-xl bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
          >
            <Text class="text-primary-foreground text-xs font-semibold">建档登记</Text>
          </Button>
        </View>

        <If
          when={personsList().length > 0}
          else={
            <View class="rounded-xl border border-border bg-muted px-3 py-2.5">
              <Text class="text-muted-foreground text-xs">
                暂无已建档人员。站在小车正前方后输入称呼点击「建档登记」。
              </Text>
            </View>
          }
        >
          <View class="gap-2">
            <Each of={personsList()} key={(p) => p.id}>
              {(person) => (
                <View class="rounded-xl border border-border bg-muted px-3 py-2 flex-row items-center justify-between gap-2">
                  <View class="flex-1 min-w-0">
                    <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                      {person().name || person().id}
                    </Text>
                    <Text class="text-muted-foreground text-[11px]">
                      {`ID: ${person().id}${person().anchor_count ? ` · 样本 ${person().anchor_count}` : ""}`}
                    </Text>
                  </View>
                  <Button
                    disabled={!status().connected || mgmtLocked()}
                    onPress={() => void followPerson(person())}
                    class="min-h-9 px-3 rounded-full bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                  >
                    <Text class="text-primary-foreground text-xs font-semibold">跟随</Text>
                  </Button>
                  <Button
                    disabled={!status().connected || mgmtLocked()}
                    onPress={() => void deletePerson(person().id)}
                    class="min-h-9 px-2.5 rounded-full border border-border bg-card items-center justify-center active:opacity-75 disabled:opacity-40"
                  >
                    <Text class="text-destructive text-xs font-medium">删除</Text>
                  </Button>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </Scroll>
  );

  // =========================================================================
  // Tab 3: Capabilities & Link
  // =========================================================================
  const renderCapabilitiesTab = () => (
    <Scroll class="flex-1" contentClass="gap-3 pb-6">
      {/* Connection & LAN Scan Card */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
              {status().deviceName}
            </Text>
            <View class="flex-row items-center gap-1.5">
              <View class={statusDotClass()} />
              <Text class="text-muted-foreground text-xs">{statusLabel()}</Text>
            </View>
          </View>
          <View class="flex-row items-center gap-1.5">
            <If when={status().connected}>
              <Button
                testID="body-disconnect-btn"
                onPress={() => void props.store.disconnectBody()}
                class="min-h-10 px-3 rounded-full border border-border bg-muted items-center justify-center active:opacity-75"
              >
                <Text class="text-foreground text-xs font-medium">{t("disconnectDockBtn")}</Text>
              </Button>
            </If>
            <Button
              testID="body-tab3-scan-btn"
              disabled={connectionBusy()}
              onPress={() => void props.store.scanBodyDevices()}
              class="min-h-10 px-3 rounded-full bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
            >
              <Text class="text-primary-foreground text-xs font-semibold">
                {status().scanning ? t("scanningNearbyDocks") : t("x5ScanBtn")}
              </Text>
            </Button>
          </View>
        </View>

        <If when={status().error !== null && !status().connected}>
          <View class="rounded-xl border border-destructive bg-muted px-3 py-2">
            <Text class="text-destructive text-xs font-medium">{status().error ?? ""}</Text>
          </View>
        </If>

        <SwitchRow
          testID="body-autoconnect-toggle"
          label={t("connectSavedOnLaunch")}
          checked={config().autoConnect}
          onChange={(value) => void props.store.configureBody({ autoConnect: value })}
        />

        <If when={status().candidates.length > 0}>
          <View class="gap-1.5">
            <Text class="text-muted-foreground text-xs font-medium">
              {isX5Ws() ? t("x5NearbyRobots") : t("nearbyDocks")}
            </Text>
            <Each
              of={status().candidates as ReadonlyArray<{ id: string; name: string; rssi: number | null }>}
              key={(c) => c.id}
            >
              {(candidate) => (
                <View class="rounded-xl border border-border bg-muted px-3 py-2 flex-row items-center justify-between gap-2">
                  <View class="flex-1 min-w-0">
                    <Text class="text-foreground text-xs font-medium" style={{ numberOfLines: 1 }}>
                      {candidate().name}
                    </Text>
                    <Text class="text-muted-foreground text-[11px]" style={{ numberOfLines: 1 }}>
                      {candidate().id}
                    </Text>
                  </View>
                  <SignalBars rssi={candidate().rssi} />
                  <Button
                    disabled={connectionBusy()}
                    onPress={() =>
                      void props.store.connectBodyDevice({
                        deviceId: candidate().id,
                        deviceName: candidate().name,
                      })
                    }
                    class="min-h-9 px-3 rounded-full bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
                  >
                    <Text class="text-primary-foreground text-xs font-semibold">
                      {t("connectDockBtn")}
                    </Text>
                  </Button>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* Visual Runtime Stack Card (Robot SSOT /api/mgmt/v1/stack, default FAST_1MS) */}
      <If when={isX5Ws()}>
        <View class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-sm font-semibold">视觉运行栈（默认 1m/s 高速）</Text>
            <Text class="text-muted-foreground text-xs">{currentStackShortLabel()}</Text>
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Each of={availableStacks()} key={(stk) => stk.id}>
              {(stk) => {
                const active = () => currentStackKind() === stk().id;
                return (
                  <Button
                    testID={`body-stack-${stk().id}`}
                    selected={active()}
                    disabled={!status().connected || mgmtLocked() || active()}
                    onPress={() => requestSelectVisualStack(stk().id)}
                    class={
                      active()
                        ? "flex-1 min-w-32 min-h-11 rounded-xl bg-primary items-center justify-center px-2.5 py-1.5 active:opacity-75 disabled:opacity-40"
                        : "flex-1 min-w-32 min-h-11 rounded-xl border border-border bg-muted items-center justify-center px-2.5 py-1.5 active:opacity-75 disabled:opacity-40"
                    }
                  >
                    <Text
                      class={
                        active()
                          ? "text-primary-foreground text-xs font-semibold"
                          : "text-foreground text-xs font-medium"
                      }
                    >
                      {stk().short_label || stk().label}
                    </Text>
                    <Text
                      class={
                        active()
                          ? "text-primary-foreground text-[10px]"
                          : "text-muted-foreground text-[10px]"
                      }
                    >
                      {`${stk().cruise_speed_mps ?? 1.0}m/s · ${stk().camera_hz ?? 10}Hz`}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>
      </If>

      {/* Speed Gear Card (Default High 1.0 m/s) */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
        <Text class="text-foreground text-sm font-semibold">底盘速度档位（默认高速 1.0 m/s）</Text>
        <View class="flex-row items-center gap-2">
          <Each of={SPEED_GEARS} key={(g) => g.id}>
            {(gear) => {
              const active = () => activeSpeedGear() === gear().id;
              return (
                <Button
                  testID={`body-speed-gear-${gear().id}`}
                  selected={active()}
                  disabled={isX5Ws() && status().connected && mgmtLocked()}
                  onPress={() => void setSpeedGear(gear().id)}
                  class={
                    active()
                      ? "flex-1 min-h-11 rounded-xl bg-primary items-center justify-center px-2 active:opacity-75 disabled:opacity-40"
                      : "flex-1 min-h-11 rounded-xl border border-border bg-muted items-center justify-center px-2 active:opacity-75 disabled:opacity-40"
                  }
                >
                  <Text
                    class={
                      active()
                        ? "text-primary-foreground text-xs font-semibold"
                        : "text-foreground text-xs font-medium"
                    }
                  >
                    {gear().label}
                  </Text>
                  <Text
                    class={
                      active()
                        ? "text-primary-foreground text-[10px]"
                        : "text-muted-foreground text-[10px]"
                    }
                  >
                    {gear().desc}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </View>

      {/* Hardware Capabilities Matrix */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-2">
        <Text class="text-foreground text-sm font-semibold">当前底盘硬件能力</Text>
        <View class="flex-row flex-wrap gap-2">
          <Each
            of={[
              { label: "麦轮驱动", ok: hwCaps().chassisDrive },
              { label: "原地自旋", ok: hwCaps().inPlaceSpin },
              { label: "横向平移", ok: hwCaps().lateralStrafe },
              { label: "VSLAM 建图", ok: hwCaps().mapBuilding },
              { label: "抬头俯仰云台", ok: hwCaps().headPitch },
              { label: "机载补光灯", ok: hwCaps().fillLight },
            ]}
            key={(item) => item.label}
          >
            {(item) => (
              <View
                class={
                  item().ok
                    ? "px-2.5 py-1.5 rounded-full border border-verified bg-muted"
                    : "px-2.5 py-1.5 rounded-full border border-border bg-muted opacity-50"
                }
              >
                <Text
                  class={
                    item().ok
                      ? "text-foreground text-xs font-medium"
                      : "text-muted-foreground text-xs"
                  }
                >
                  {`${item().label} · ${item().ok ? "支持" : t("hardwareUnsupportedTag")}`}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </View>

      {/* Collapsible Manual X5 Endpoint */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
        <Button
          testID="body-manual-x5-toggle"
          onPress={() => manualConnectOpen.update((v) => !v)}
          class="flex-row items-center justify-between min-h-9"
        >
          <Text class="text-foreground text-xs font-semibold">手动填写 X5 IP / 令牌</Text>
          <Text class="text-muted-foreground text-xs">
            {manualConnectOpen() ? "收起" : "展开"}
          </Text>
        </Button>
        <If when={manualConnectOpen()}>
          <View class="gap-2">
            <View class="flex-row gap-2">
              <Input
                testID="body-x5-host-input"
                value={x5HostDraft()}
                onChange={(e) => x5HostDraft.set(e.value)}
                placeholder="192.168.43.100"
                class="flex-1 h-10 rounded-xl border border-border bg-background px-3 text-foreground text-xs"
              />
              <Input
                testID="body-x5-port-input"
                value={x5PortDraft()}
                onChange={(e) => x5PortDraft.set(e.value)}
                placeholder="18095"
                class="w-24 h-10 rounded-xl border border-border bg-background px-3 text-foreground text-xs"
              />
            </View>
            <Input
              testID="body-x5-token-input"
              value={x5TokenDraft()}
              onChange={(e) => x5TokenDraft.set(e.value)}
              placeholder={t("x5TokenLabel")}
              class="h-10 rounded-xl border border-border bg-background px-3 text-foreground text-xs"
            />
            <Button
              testID="body-x5-connect-btn"
              disabled={connectionBusy()}
              onPress={() => void connectX5Ws()}
              class="min-h-10 rounded-xl bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
            >
              <Text class="text-primary-foreground text-xs font-semibold">{t("x5ConnectBtn")}</Text>
            </Button>
          </View>
        </If>
      </View>

      {/* Collapsible Developer Transport Modes (BLE / X5 / Simulation tucked away from top bar) */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
        <Button
          testID="body-dev-transport-toggle"
          onPress={() => devTransportOpen.update((v) => !v)}
          class="flex-row items-center justify-between min-h-9"
        >
          <Text class="text-muted-foreground text-xs font-medium">{t("devTransportModes")}</Text>
          <Text class="text-muted-foreground text-xs">
            {devTransportOpen() ? "收起" : "展开"}
          </Text>
        </Button>
        <If when={devTransportOpen()}>
          <View class="flex-row items-center gap-2">
            <Button
              testID="body-mode-x5"
              selected={status().mode === "x5_ws"}
              onPress={() => void props.store.configureBody({ mode: "x5_ws" })}
              class={
                status().mode === "x5_ws"
                  ? "flex-1 min-h-10 rounded-xl bg-primary items-center justify-center"
                  : "flex-1 min-h-10 rounded-xl border border-border bg-muted items-center justify-center"
              }
            >
              <Text
                class={
                  status().mode === "x5_ws"
                    ? "text-primary-foreground text-xs font-semibold"
                    : "text-foreground text-xs"
                }
              >
                {t("x5WsDock")}
              </Text>
            </Button>
            <Button
              testID="body-mode-ble"
              selected={status().mode === "real_ble"}
              onPress={() => void props.store.configureBody({ mode: "real_ble" })}
              class={
                status().mode === "real_ble"
                  ? "flex-1 min-h-10 rounded-xl bg-primary items-center justify-center"
                  : "flex-1 min-h-10 rounded-xl border border-border bg-muted items-center justify-center"
              }
            >
              <Text
                class={
                  status().mode === "real_ble"
                    ? "text-primary-foreground text-xs font-semibold"
                    : "text-foreground text-xs"
                }
              >
                {t("bleDock")}
              </Text>
            </Button>
            <Button
              testID="body-mode-sim"
              selected={status().mode === "simulation"}
              onPress={() => void props.store.configureBody({ mode: "simulation" })}
              class={
                status().mode === "simulation"
                  ? "flex-1 min-h-10 rounded-xl bg-primary items-center justify-center"
                  : "flex-1 min-h-10 rounded-xl border border-border bg-muted items-center justify-center"
              }
            >
              <Text
                class={
                  status().mode === "simulation"
                    ? "text-primary-foreground text-xs font-semibold"
                    : "text-foreground text-xs"
                }
              >
                {t("simulationMode")}
              </Text>
            </Button>
          </View>
          <If when={isSimulation() && status().connected}>
            <SwitchRow
              testID="body-sim-dock-switch"
              label={t("simulatePlaceOnDock")}
              checked={status().isDocked}
              onChange={(docked) => void props.store.setSimulatedDock(docked)}
            />
          </If>
        </If>
      </View>
    </Scroll>
  );

  const pendingStackMeta = () => {
    const targetId = pendingStackKind();
    if (!targetId) return null;
    return availableStacks().find((s) => s.id === targetId) ?? null;
  };

  return (
    <View class="flex-1 min-h-0">
      <If
        when={
          activeTab() !== "cockpit" &&
          (isStackTransitioning() ||
            (isX5Ws() && status().connected && Boolean(status().x5LeaseConflict)) ||
            mgmtBanner() !== null)
        }
      >
        <View class="px-3 pt-2 gap-1.5">
          <If when={isX5Ws() && isStackTransitioning()}>
            <View
              testID="body-global-stack-transition-banner"
              class="rounded-xl bg-amber-500/20 border border-amber-400/60 px-3 py-2"
            >
              <Text class="text-amber-200 text-xs font-medium" style={{ numberOfLines: 2 }}>
                {`⏳ ${stackTransitionLabel()}`}
              </Text>
            </View>
          </If>
          <If when={isX5Ws() && status().connected && Boolean(status().x5LeaseConflict)}>
            <View
              testID="body-global-lease-conflict-banner"
              class="rounded-xl bg-amber-500/20 border border-amber-400/60 px-3 py-2 flex-row items-center justify-between gap-2"
            >
              <Text class="text-amber-200 text-xs flex-1" style={{ numberOfLines: 2 }}>
                {`⚠ 控制权被「${status().x5LeaseConflict?.holderClientId ?? "其他客户端"}」占用（剩 ${Math.ceil(status().x5LeaseConflict?.remainingSec ?? 0)}s）`}
              </Text>
              <Button
                testID="body-global-lease-takeover-btn"
                disabled={mgmtLocked()}
                onPress={() => void takeoverControlLease()}
                class="px-2.5 py-1 rounded-full bg-amber-400 active:opacity-75 disabled:opacity-40"
              >
                <Text class="text-black text-[11px] font-semibold">接管控制权</Text>
              </Button>
            </View>
          </If>
          <If when={mgmtBanner() !== null}>
            <View
              testID="body-global-mgmt-banner"
              class="rounded-xl bg-card border border-border px-3 py-2 flex-row items-center justify-between gap-2"
            >
              <Text class="text-foreground text-xs flex-1" style={{ numberOfLines: 2 }}>
                {mgmtBanner() ?? ""}
              </Text>
              <Button onPress={() => mgmtBanner.set(null)} class="px-1.5 py-0.5">
                <Text class="text-muted-foreground text-xs">×</Text>
              </Button>
            </View>
          </If>
        </View>
      </If>
      <RetainedPage active={activeTab() === "cockpit"}>{renderCockpitTab()}</RetainedPage>
      <If when={activeTab() === "places_persons"}>{renderPlacesPersonsTab()}</If>
      <If when={activeTab() === "capabilities"}>{renderCapabilitiesTab()}</If>
      <If when={pendingStackKind() !== null}>
        <View
          class="absolute inset-0 items-center justify-center px-4"
          style={{ backgroundColor: "rgba(0,0,0,0.55)" }}
        >
          <View
            testID="body-stack-switch-confirm"
            class="rounded-2xl bg-card border border-amber-400/70 p-3.5 gap-3"
            style={{ width: 300, maxWidth: "100%" }}
          >
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-foreground text-sm font-semibold">切换视觉运行栈</Text>
              <Button
                accessibilityLabel="关闭"
                onPress={() => pendingStackKind.set(null)}
                class="min-w-7 min-h-7 px-2 rounded-full bg-muted border border-border items-center justify-center active:opacity-75"
              >
                <Text class="text-foreground text-xs font-semibold">×</Text>
              </Button>
            </View>
            <Text class="text-muted-foreground text-xs">
              {`切换至「${pendingStackMeta()?.label || pendingStackKind() || ""}」将触发硬件急停并冷重启视觉栈（约 45–60 秒），期间无法移动。确认切换？`}
            </Text>
            <View class="flex-row items-center gap-2">
              <Button
                onPress={() => pendingStackKind.set(null)}
                class="flex-1 h-9 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75"
              >
                <Text class="text-foreground text-xs font-medium">取消</Text>
              </Button>
              <Button
                testID="body-stack-switch-confirm-btn"
                disabled={mgmtLocked()}
                onPress={() => {
                  const target = pendingStackKind();
                  if (target) void selectVisualStack(target);
                }}
                class="flex-1 h-9 rounded-xl bg-primary items-center justify-center active:opacity-75 disabled:opacity-40"
              >
                <Text class="text-primary-foreground text-xs font-semibold">确认切换</Text>
              </Button>
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}
