import { Canvas, Image, Text, View, computed, effect, signal, token } from "nsh";
import { Button } from "nsh/base";
import type {
  EbcMapSnapshotGrid,
  EbcMapSnapshotResponse,
  EbcPlaceEntry,
} from "../plugins/petrobot-x5/contracts";

export interface VslamMapCanvasProps {
  snapshot: () => EbcMapSnapshotResponse | null;
  connected: () => boolean;
  isX5Mode: () => boolean;
  tapToGoMode: () => boolean;
  zoomScale?: () => number;
  onTapWorld?: (x: number, y: number) => void;
  onCancelTapToGo?: () => void;
  onPressPlace?: (place: EbcPlaceEntry) => void;
}

interface MapViewportRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function computeImageRect(
  boxW: number,
  boxH: number,
  gridW: number,
  gridH: number,
  zoom: number,
): MapViewportRect {
  if (boxW <= 0 || boxH <= 0 || gridW <= 0 || gridH <= 0) {
    return { x: 0, y: 0, w: Math.max(0, boxW), h: Math.max(0, boxH) };
  }
  const pad = 16;
  const availW = Math.max(40, boxW - pad * 2);
  const availH = Math.max(40, boxH - pad * 2);
  const scale = Math.min(availW / gridW, availH / gridH) * Math.max(0.6, Math.min(2.5, zoom));
  const w = gridW * scale;
  const h = gridH * scale;
  return {
    x: (boxW - w) / 2,
    y: (boxH - h) / 2,
    w,
    h,
  };
}

function worldToCanvas(
  wx: number,
  wy: number,
  grid: NonNullable<EbcMapSnapshotResponse["grid"]>,
  rect: MapViewportRect,
): { px: number; py: number } {
  const res = Number.isFinite(grid.resolution_m) && grid.resolution_m > 0 ? grid.resolution_m : 0.05;
  const ox = Number.isFinite(grid.origin_x_m) ? grid.origin_x_m : 0;
  const oy = Number.isFinite(grid.origin_y_m) ? grid.origin_y_m : 0;
  const gx = (wx - ox) / res;
  const gy = (wy - oy) / res;
  const u = grid.width > 0 ? gx / grid.width : 0.5;
  const v = grid.height > 0 ? 1 - gy / grid.height : 0.5;
  return {
    px: rect.x + u * rect.w,
    py: rect.y + v * rect.h,
  };
}

function canvasToWorld(
  px: number,
  py: number,
  grid: NonNullable<EbcMapSnapshotResponse["grid"]>,
  rect: MapViewportRect,
): { wx: number; wy: number } | null {
  if (rect.w <= 0 || rect.h <= 0 || grid.width <= 0 || grid.height <= 0) return null;
  const ox = grid.origin_x_m;
  const oy = grid.origin_y_m;
  if (!Number.isFinite(ox) || !Number.isFinite(oy)) return null;
  const u = (px - rect.x) / rect.w;
  const v = (py - rect.y) / rect.h;
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  const res = Number.isFinite(grid.resolution_m) && grid.resolution_m > 0 ? grid.resolution_m : 0.05;
  const gx = u * grid.width;
  const gy = (1 - v) * grid.height;
  return {
    wx: Number((ox + gx * res).toFixed(3)),
    wy: Number((oy + gy * res).toFixed(3)),
  };
}

interface MapImageSlot {
  readonly uri: string;
  readonly grid: EbcMapSnapshotGrid;
}

function sameGridGeometry(
  a: EbcMapSnapshotGrid | null | undefined,
  b: EbcMapSnapshotGrid | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.resolution_m === b.resolution_m &&
    a.origin_x_m === b.origin_x_m &&
    a.origin_y_m === b.origin_y_m &&
    (a.origin_yaw_rad ?? 0) === (b.origin_yaw_rad ?? 0)
  );
}

/**
 * Full-bleed dark-cockpit 2D VSLAM map canvas:
 * renders the backend PNG occupancy map (`image_data_uri`) with A/B double-buffered
 * `<Image>` slots so incoming PNG frames decode off-screen before swapping atomically
 * with the `<Canvas>` overlay (zero blink, zero double-image ghosting, zero 1x1pt mosaic lock).
 */
export function VslamMapCanvas(props: VslamMapCanvasProps) {
  const layoutSize = signal({ width: 0, height: 0 });
  const layoutReady = computed(() => layoutSize().width >= 24 && layoutSize().height >= 24);
  const slot0 = signal<MapImageSlot | null>(null);
  const slot1 = signal<MapImageSlot | null>(null);
  const activeSlot = signal<0 | 1>(0);
  const displayedGrid = signal<EbcMapSnapshotGrid | null>(null);

  const slotState: [MapImageSlot | null, MapImageSlot | null] = [null, null];
  let fgIdx: 0 | 1 = 0;
  let pendingSlot: 0 | 1 | null = null;
  let pendingSeq = 0;
  const slotLoadSeq: [number, number] = [0, 0];

  const setSlot = (idx: 0 | 1, val: MapImageSlot | null) => {
    slotState[idx] = val;
    if (idx === 0) {
      slot0.set(val);
    } else {
      slot1.set(val);
    }
  };

  effect(() => {
    const ready = layoutReady();
    const snap = props.snapshot();
    const nextUri = snap?.has_map ? (snap.image_data_uri ?? "") : "";
    const nextGrid = snap?.has_map ? (snap.grid ?? null) : null;

    if (!nextUri || !nextGrid) {
      pendingSeq += 1;
      pendingSlot = null;
      slotLoadSeq[0] = 0;
      slotLoadSeq[1] = 0;
      if (slotState[0] !== null) setSlot(0, null);
      if (slotState[1] !== null) setSlot(1, null);
      if (displayedGrid() !== null) displayedGrid.set(null);
      return;
    }

    if (!ready) {
      return;
    }

    const fgSlot = slotState[fgIdx];
    const bgIdx: 0 | 1 = fgIdx === 0 ? 1 : 0;
    const bgSlot = slotState[bgIdx];

    if (!fgSlot) {
      pendingSeq += 1;
      pendingSlot = null;
      slotLoadSeq[fgIdx] = pendingSeq;
      slotLoadSeq[bgIdx] = 0;
      setSlot(fgIdx, { uri: nextUri, grid: nextGrid });
      if (bgSlot !== null) setSlot(bgIdx, null);
      displayedGrid.set(nextGrid);
      return;
    }

    if (fgSlot.uri === nextUri) {
      if (pendingSlot !== null || bgSlot !== null) {
        pendingSeq += 1;
        pendingSlot = null;
        slotLoadSeq[bgIdx] = 0;
        if (bgSlot !== null) setSlot(bgIdx, null);
      }
      if (!sameGridGeometry(fgSlot.grid, nextGrid)) {
        setSlot(fgIdx, { uri: nextUri, grid: nextGrid });
        displayedGrid.set(nextGrid);
      }
      return;
    }

    if (pendingSlot === bgIdx && bgSlot && bgSlot.uri === nextUri) {
      if (!sameGridGeometry(bgSlot.grid, nextGrid)) {
        setSlot(bgIdx, { uri: nextUri, grid: nextGrid });
      }
      return;
    }

    pendingSeq += 1;
    pendingSlot = bgIdx;
    slotLoadSeq[bgIdx] = pendingSeq;
    setSlot(bgIdx, { uri: nextUri, grid: nextGrid });
  });

  const handleSlotLoad = (idx: 0 | 1) => {
    if (pendingSlot !== idx || slotLoadSeq[idx] !== pendingSeq) {
      return;
    }
    const loaded = slotState[idx];
    if (!loaded) {
      pendingSlot = null;
      return;
    }
    const oldFg: 0 | 1 = idx === 0 ? 1 : 0;
    pendingSlot = null;
    fgIdx = idx;
    slotLoadSeq[oldFg] = 0;
    activeSlot.set(idx);
    displayedGrid.set(loaded.grid);
    setSlot(oldFg, null);
  };

  const handleSlotError = (idx: 0 | 1) => {
    if (pendingSlot === idx && slotLoadSeq[idx] === pendingSeq) {
      pendingSlot = null;
      slotLoadSeq[idx] = 0;
      setSlot(idx, null);
    }
  };

  const currentRect = () => {
    const grid = displayedGrid();
    const sz = layoutSize();
    const zoom = props.zoomScale ? props.zoomScale() : 1;
    if (!grid) {
      return { x: 0, y: 0, w: sz.width, h: sz.height };
    }
    return computeImageRect(sz.width, sz.height, grid.width, grid.height, zoom);
  };

  const slotImageStyle = (slot: MapImageSlot, isForeground: boolean) => {
    const sz = layoutSize();
    const zoom = props.zoomScale ? props.zoomScale() : 1;
    const rect = computeImageRect(sz.width, sz.height, slot.grid.width, slot.grid.height, zoom);
    return {
      position: "absolute" as const,
      left: rect.x,
      top: rect.y,
      width: Math.max(1, rect.w),
      height: Math.max(1, rect.h),
      objectFit: "fill" as const,
      opacity: isForeground ? 1 : 0,
      pointerEvents: "none" as const,
    };
  };

  return (
    <View
      testID="body-vslam-map-canvas"
      class="relative flex-1 min-h-0 bg-stage-bg overflow-hidden"
      onLayout={(e) => {
        const w = e.bounds.size.width;
        const h = e.bounds.size.height;
        if (w <= 0 || h <= 0) return;
        const prev = layoutSize();
        if (Math.abs(prev.width - w) > 0.01 || Math.abs(prev.height - h) > 0.01) {
          layoutSize.set({ width: w, height: h });
        }
      }}
    >
      {/* Double-buffered A/B VSLAM Occupancy PNG slots (no transitions, fadeDuration=0) */}
      <If when={Boolean(layoutReady() && slot0())}>
        <Image
          testID={activeSlot() === 0 ? "body-vslam-map-image" : "body-vslam-map-image-back"}
          src={slot0()?.uri ?? ""}
          fadeDuration={0}
          onLoad={() => handleSlotLoad(0)}
          onError={() => handleSlotError(0)}
          style={slot0() ? slotImageStyle(slot0()!, activeSlot() === 0) : undefined}
        />
      </If>
      <If when={Boolean(layoutReady() && slot1())}>
        <Image
          testID={activeSlot() === 1 ? "body-vslam-map-image" : "body-vslam-map-image-back"}
          src={slot1()?.uri ?? ""}
          fadeDuration={0}
          onLoad={() => handleSlotLoad(1)}
          onError={() => handleSlotError(1)}
          style={slot1() ? slotImageStyle(slot1()!, activeSlot() === 1) : undefined}
        />
      </If>

      {/* Vector Overlay: Reference Grid + Nav Goal + Robot Pose Arrow (synced to displayedGrid) */}
      <Canvas
        testID="body-vslam-map-overlay"
        class="absolute inset-0 w-full h-full"
        onStartShouldSetResponder={() => Boolean(props.tapToGoMode() && displayedGrid())}
        onResponderGrant={(ev) => {
          if (!props.tapToGoMode()) return false;
          const grid = displayedGrid();
          if (!grid || !props.onTapWorld) return false;
          const pt = canvasToWorld(ev.locationX, ev.locationY, grid, currentRect());
          if (pt) {
            props.onTapWorld(pt.wx, pt.wy);
          }
          return true;
        }}
        draw={(cx, size) => {
          const snap = props.snapshot();
          const grid = displayedGrid();
          const hasImage = Boolean(grid);
          const gridColor = token("stage-pill-border");
          const accentColor = token("eye-core");
          const goalColor = token("face-amber-core");
          const bgColor = token("stage-bg");

          // Subtle architectural grid when map is empty or loading
          const step = 36;
          cx.save();
          cx.globalAlpha = hasImage ? 0.14 : 0.24;
          cx.strokeStyle = gridColor;
          cx.lineWidth = 1;
          for (let gx = step; gx < size.width; gx += step) {
            cx.beginPath();
            cx.moveTo(gx, 0);
            cx.lineTo(gx, size.height);
            cx.stroke();
          }
          for (let gy = step; gy < size.height; gy += step) {
            cx.beginPath();
            cx.moveTo(0, gy);
            cx.lineTo(size.width, gy);
            cx.stroke();
          }
          cx.restore();

          if (!grid || !snap) {
            // Subtle center crosshair when waiting for first VSLAM frame
            const cx0 = size.width / 2;
            const cy0 = size.height / 2;
            cx.save();
            cx.globalAlpha = 0.35;
            cx.strokeStyle = accentColor;
            cx.lineWidth = 1.5;
            cx.beginPath();
            cx.arc(cx0, cy0, 26, 0, Math.PI * 2);
            cx.stroke();
            cx.beginPath();
            cx.moveTo(cx0 - 38, cy0);
            cx.lineTo(cx0 + 38, cy0);
            cx.moveTo(cx0, cy0 - 38);
            cx.lineTo(cx0, cy0 + 38);
            cx.stroke();
            cx.restore();
            return;
          }

          const rect = computeImageRect(
            size.width,
            size.height,
            grid.width,
            grid.height,
            props.zoomScale ? props.zoomScale() : 1,
          );

          // Subtle border around active occupancy map
          cx.save();
          cx.globalAlpha = 0.45;
          cx.strokeStyle = gridColor;
          cx.lineWidth = 1;
          cx.strokeRect(rect.x, rect.y, rect.w, rect.h);
          cx.restore();

          // Active nav goal ring (strictly active_nav_goal; never render historical canceled/succeeded goals)
          const goal =
            snap.active_nav_goal !== undefined ? snap.active_nav_goal : snap.nav_goal;
          if (goal && typeof goal.x === "number" && typeof goal.y === "number") {
            const gp = worldToCanvas(goal.x, goal.y, grid, rect);
            cx.save();
            cx.strokeStyle = goalColor;
            cx.lineWidth = 2;
            cx.beginPath();
            cx.arc(gp.px, gp.py, 11, 0, Math.PI * 2);
            cx.stroke();
            cx.globalAlpha = 0.30;
            cx.fillStyle = goalColor;
            cx.beginPath();
            cx.arc(gp.px, gp.py, 6, 0, Math.PI * 2);
            cx.fill();
            cx.restore();
          }

          // Robot pose directional arrow
          const pose = snap.robot_pose;
          if (
            pose &&
            typeof pose.x === "number" &&
            typeof pose.y === "number" &&
            (pose.valid !== false)
          ) {
            const rp = worldToCanvas(pose.x, pose.y, grid, rect);
            const yaw = typeof pose.yaw === "number" ? pose.yaw : 0;
            // Canvas Y increases downward, so heading angle on screen is -yaw
            const ang = -yaw;
            const tipLen = 13;
            const wingLen = 9;
            const tipX = rp.px + Math.cos(ang) * tipLen;
            const tipY = rp.py + Math.sin(ang) * tipLen;
            const leftX = rp.px + Math.cos(ang + 2.45) * wingLen;
            const leftY = rp.py + Math.sin(ang + 2.45) * wingLen;
            const rightX = rp.px + Math.cos(ang - 2.45) * wingLen;
            const rightY = rp.py + Math.sin(ang - 2.45) * wingLen;

            // Soft cyan halo
            cx.save();
            cx.globalAlpha = 0.24;
            cx.fillStyle = accentColor;
            cx.beginPath();
            cx.arc(rp.px, rp.py, 16, 0, Math.PI * 2);
            cx.fill();
            cx.restore();

            // Crisp directional arrow
            cx.save();
            cx.fillStyle = accentColor;
            cx.strokeStyle = bgColor;
            cx.lineWidth = 1.5;
            cx.beginPath();
            cx.moveTo(tipX, tipY);
            cx.lineTo(leftX, leftY);
            cx.lineTo(rp.px, rp.py);
            cx.lineTo(rightX, rightY);
            cx.closePath();
            cx.fill();
            cx.stroke();
            cx.restore();
          }
        }}
      />

      {/* Interactive Semantic Place Chips (synced to displayedGrid) */}
      <If when={Boolean(displayedGrid() && (props.snapshot()?.places?.length ?? 0) > 0)}>
        <View class="absolute inset-0" style={{ pointerEvents: "box-none" }}>
          <Each of={props.snapshot()?.places ?? []} key={(p) => p.name}>
            {(place) => {
              const pt = () => {
                const grid = displayedGrid();
                if (!grid) return { px: 8, py: 8 };
                return worldToCanvas(place().x, place().y, grid, currentRect());
              };
              return (
                <Button
                  testID={`vslam-place-chip-${place().name}`}
                  onPress={() => props.onPressPlace?.(place())}
                  style={{
                    position: "absolute",
                    left: Math.max(8, pt().px - 28),
                    top: Math.max(8, pt().py - 14),
                  }}
                  class="px-2 py-0.5 rounded-full bg-glass-bg border border-stage-pill-border flex-row items-center gap-1 active:opacity-75"
                >
                  <View class="w-1.5 h-1.5 rounded-full bg-verified" />
                  <Text
                    class="text-stage-fg text-[10px] font-semibold"
                    style={{ numberOfLines: 1 }}
                  >
                    {place().name}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>

      {/* Tap-to-go armed anti-misclick prompt pill */}
      <If when={props.tapToGoMode() && props.isX5Mode() && props.connected()}>
        <View
          testID="vslam-taptogo-armed-banner"
          class="absolute top-2.5 left-0 right-0 items-center px-4"
          style={{ pointerEvents: "box-none" }}
        >
          <View
            class="flex-row items-center gap-2 rounded-full bg-primary px-3.5 py-1.5"
            style={{ pointerEvents: "auto" }}
          >
            <Text class="text-primary-foreground text-[11px] font-semibold">
              点图去哪已开启：点击地图任意空白处出发
            </Text>
            <If when={Boolean(props.onCancelTapToGo)}>
              <Button
                testID="vslam-taptogo-armed-cancel"
                onPress={() => props.onCancelTapToGo?.()}
                class="px-2 py-0.5 rounded-full bg-stage-bg active:opacity-75"
              >
                <Text class="text-stage-fg text-[10px] font-semibold">取消</Text>
              </Button>
            </If>
          </View>
        </View>
      </If>

      {/* Non-X5 / Offline Center Hint */}
      <If when={!props.isX5Mode() || !props.connected()}>
        <View
          class="absolute inset-0 items-center justify-center px-6"
          style={{ pointerEvents: "none" }}
        >
          <View class="rounded-2xl bg-glass-bg border border-stage-pill-border px-4 py-3 items-center gap-1">
            <Text class="text-stage-fg text-xs font-semibold">
              {props.isX5Mode() ? "等待连接 PetRobot X5 实时地图…" : "当前处于非 X5 传输模式（无实时 VSLAM 地图）"}
            </Text>
            <Text class="text-stage-pill-muted text-[11px] text-center">
              {props.isX5Mode()
                ? "请点击右上角扫描图标自动发现同网段小车，或前往「能力与连接」手动配置"
                : "可在「能力与连接 → 开发者底盘模式」切回 X5 小车"}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}
