import { Canvas, Image, signal, Text, token, View, type CanvasRenderingContext2D, type GestureResponderEvent } from "nsh";
import { Button } from "nsh/base";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  computeFloorplanFit,
  computeSnapshotFitSize,
  floorplanTapToWorld,
  floorplanWorldToCanvas,
  getActiveFloorLabel,
  getActiveRobot,
  hitTestHubFloorplanRoom,
  layoutStageRoomBadges,
  snapshotTapToWorld,
  STAGE_FLOORPLAN_PAD,
  type DeepanoHubCommand,
  type DeepanoHubState,
  type FloorplanCanvasFit,
  type HubFloorplanPolygon,
  type HubFloorplanScene,
  type HubMapSnapshotView,
} from "../contracts";

const STAGE_ROOM_TOKENS = [
  "stage-mist-bg",
  "stage-sage-bg",
  "stage-amber-bg",
  "stage-rose-bg",
  "airflow-bg",
  "air-quality-bg",
  "lighting-bg",
  "stage-tile",
] as const;

function tracePolyOnCanvas(
  cx: CanvasRenderingContext2D,
  poly: HubFloorplanPolygon,
  fit: FloorplanCanvasFit,
): void {
  if (poly.length < 3) return;
  const p0 = floorplanWorldToCanvas(poly[0]![0], poly[0]![1], fit);
  cx.moveTo(p0.x, p0.y);
  for (let i = 1; i < poly.length; i += 1) {
    const pi = floorplanWorldToCanvas(poly[i]![0], poly[i]![1], fit);
    cx.lineTo(pi.x, pi.y);
  }
  cx.closePath();
}

function drawSchemeCFloorplan(
  cx: CanvasRenderingContext2D,
  scene: HubFloorplanScene,
  snap: HubMapSnapshotView,
  width: number,
  height: number,
): void {
  cx.clearRect(0, 0, width, height);
  cx.fillStyle = token("stage-bg");
  cx.fillRect(0, 0, width, height);

  const fit = computeFloorplanFit(scene, width, height, STAGE_FLOORPLAN_PAD);
  if (!fit) return;

  // 1. Clip interior to sharp outer shell minus structural islands
  cx.save();
  cx.beginPath();
  for (const poly of scene.outer_polys) tracePolyOnCanvas(cx, poly, fit);
  for (const poly of scene.island_polys) tracePolyOnCanvas(cx, poly, fit);
  cx.clip("evenodd");

  // Base floor tint inside shell (zero gaps between rooms & outer walls)
  cx.fillStyle = token("stage-tile");
  cx.fillRect(0, 0, width, height);

  // Per-room Morandi stage tints (100% theme.json tokens)
  for (const rm of scene.rooms) {
    cx.beginPath();
    tracePolyOnCanvas(cx, rm.poly, fit);
    const tokName = STAGE_ROOM_TOKENS[rm.color_idx % STAGE_ROOM_TOKENS.length]!;
    cx.fillStyle = token(tokName);
    cx.fill();
  }

  // Straight doorway seam lines between rooms
  if (scene.seams.length > 0) {
    cx.save();
    cx.strokeStyle = token("stage-muted");
    cx.lineWidth = 1.5;
    cx.lineCap = "butt";
    cx.beginPath();
    for (const [a, b] of scene.seams) {
      const sa = floorplanWorldToCanvas(a[0], a[1], fit);
      const sb = floorplanWorldToCanvas(b[0], b[1], fit);
      cx.moveTo(sa.x, sa.y);
      cx.lineTo(sb.x, sb.y);
    }
    cx.stroke();
    cx.restore();
  }
  cx.restore();

  // Cut out structural islands cleanly
  if (scene.island_polys.length > 0) {
    cx.save();
    cx.fillStyle = token("stage-bg");
    cx.beginPath();
    for (const poly of scene.island_polys) tracePolyOnCanvas(cx, poly, fit);
    cx.fill();
    cx.restore();
  }

  // 2. Razor-sharp mitered architectural walls (zero round caps, zero blur)
  cx.save();
  cx.strokeStyle = token("face-ivory-core");
  cx.lineWidth = 2.4;
  cx.lineJoin = "miter";
  cx.lineCap = "square";
  cx.miterLimit = 6;
  cx.beginPath();
  for (const poly of scene.outer_polys) tracePolyOnCanvas(cx, poly, fit);
  for (const poly of scene.island_polys) tracePolyOnCanvas(cx, poly, fit);
  cx.stroke();
  cx.restore();

  // 3. Collision-avoiding room labels inside each zone (zero NSH `measureText` dependency)
  cx.save();
  cx.font = "600 9px sans-serif";
  cx.textAlign = "center";
  cx.textBaseline = "middle";
  const badges = layoutStageRoomBadges(scene.rooms, fit);
  for (const b of badges) {
    cx.fillStyle = token("stage-panel");
    cx.strokeStyle = token("stage-pill-border");
    cx.lineWidth = 1;
    cx.beginPath();
    cx.rect(b.cx - b.bw * 0.5, b.cy - b.bh * 0.5, b.bw, b.bh);
    cx.fill();
    cx.stroke();
    cx.fillStyle = token("stage-fg");
    cx.fillText(b.label, b.cx, b.cy + 0.5, b.bw - 4);
  }
  cx.restore();

  // 4. Live robot pose directional wedge
  if (typeof snap.robotX === "number" && typeof snap.robotY === "number") {
    const rp = floorplanWorldToCanvas(snap.robotX, snap.robotY, fit);
    const yaw = typeof snap.robotYaw === "number" ? snap.robotYaw : 0;
    const screenRad = fit.alignRad - yaw;
    cx.save();
    cx.translate(rp.x, rp.y);
    cx.rotate(screenRad);
    cx.fillStyle = token("eye-iris-bright");
    cx.strokeStyle = token("face-ivory-core");
    cx.lineWidth = 1.4;
    cx.beginPath();
    cx.moveTo(8, 0);
    cx.lineTo(-5.5, -4.8);
    cx.lineTo(-3, 0);
    cx.lineTo(-5.5, 4.8);
    cx.closePath();
    cx.fill();
    cx.stroke();
    cx.restore();
  }
}

export function DeepanoStageCompanion(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
}) {
  const st = () => props.ctx.state();
  const robot = () => getActiveRobot(st());
  return (
    <View class="gap-1.5 px-2.5 py-2 rounded-2xl bg-stage-panel border border-stage-pill-border">
      <Text class="text-stage-fg text-xs font-semibold" style={{ numberOfLines: 1 }}>
        {`${getActiveFloorLabel(st())} · ${robot()?.activeMode ?? "IDLE"}`}
      </Text>
      <View class="flex-row gap-1.5">
        <Button
          testID="deepano-comp-teleop"
          onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S3" })}
          class="flex-1 py-1.5 rounded-xl bg-stage-tile border border-stage-pill-border items-center"
        >
          <Text class="text-stage-fg text-xs font-medium">遥控</Text>
        </Button>
        <Button
          testID="deepano-comp-floors"
          onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S5" })}
          class="flex-1 py-1.5 rounded-xl bg-stage-tile border border-stage-pill-border items-center"
        >
          <Text class="text-stage-fg text-xs font-medium">切楼层</Text>
        </Button>
      </View>
    </View>
  );
}

export function DeepanoStageCanvas(props: {
  ctx: PluginViewContext<DeepanoHubState, DeepanoHubCommand>;
}) {
  const viewMode = signal<"floorplan" | "raw">("floorplan");
  const stageSize = signal<{ readonly width: number; readonly height: number }>({ width: 0, height: 0 });
  const st = () => props.ctx.state();
  const snap = () => st().mapSnapshot;
  const hasFloorplan = () => Boolean(snap()?.floorplan && snap()!.floorplan!.outer_polys.length > 0);
  const hasRaw = () => Boolean(snap()?.dataUri);
  const useFloorplan = () => (viewMode() === "floorplan" || !hasRaw()) && hasFloorplan();
  const fitSize = () => {
    const s = snap();
    return s ? computeSnapshotFitSize(s.width, s.height, 260, 220) : { width: 260, height: 220 };
  };
  let grantPageX = 0;
  let grantPageY = 0;
  let grantLocalX = 0;
  let grantLocalY = 0;

  return (
    <View class="flex-1 min-w-0 min-h-0 rounded-2xl bg-stage-panel border border-stage-pill-border overflow-hidden p-2 gap-2">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-stage-fg text-xs font-semibold">
          {`${getActiveFloorLabel(st())} · ${useFloorplan() ? "户型" : "栅格"} · 轻点去哪`}
        </Text>
        <View class="flex-row items-center gap-1.5">
          <If when={hasFloorplan() && hasRaw()}>
            <Button
              testID="deepano-canvas-mode-toggle"
              onPress={() => viewMode.set(viewMode() === "floorplan" ? "raw" : "floorplan")}
              class="px-2 py-1 rounded-lg bg-stage-tile border border-stage-pill-border"
            >
              <Text class="text-stage-fg text-xs">{useFloorplan() ? "原图" : "户型"}</Text>
            </Button>
          </If>
          <Button
            testID="deepano-canvas-refresh"
            onPress={() => void props.ctx.sendCommand({ type: "refresh_snapshot", force: true })}
            class="px-2 py-1 rounded-lg bg-stage-tile border border-stage-pill-border"
          >
            <Text class="text-stage-fg text-xs">刷新</Text>
          </Button>
          <Button
            testID="deepano-canvas-cancel-nav"
            onPress={() => void props.ctx.sendCommand({ type: "nav_cancel" })}
            class="px-2 py-1 rounded-lg bg-stage-rose-bg border border-stage-rose-border"
          >
            <Text class="text-destructive text-xs font-medium">取消导航</Text>
          </Button>
          <Button
            testID="deepano-canvas-qr"
            onPress={() => void props.ctx.sendCommand({ type: "set_stage_mode", mode: "S5" })}
            class="px-2 py-1 rounded-lg bg-stage-mist-bg border border-stage-mist-border"
          >
            <Text class="text-stage-fg text-xs">高阶编辑 QR</Text>
          </Button>
        </View>
      </View>

      <View class="flex-1 min-h-0 rounded-xl bg-stage-bg items-center justify-center overflow-hidden">
        <If
          when={useFloorplan()}
          else={
            <If
              when={Boolean(snap()?.dataUri)}
              else={
                <Text class="text-stage-muted text-xs">
                  暂无地图缩略图（点击右上角刷新或前往高阶编辑）
                </Text>
              }
            >
              <View
                testID="deepano-canvas-map-tap"
                style={{ width: fitSize().width, height: fitSize().height }}
                onStartShouldSetResponder={() => Boolean(snap()?.dataUri)}
                onResponderGrant={(ev: GestureResponderEvent) => {
                  grantPageX = ev.pageX;
                  grantPageY = ev.pageY;
                  grantLocalX = ev.locationX;
                  grantLocalY = ev.locationY;
                  return true;
                }}
                onResponderRelease={(ev: GestureResponderEvent) => {
                  const s = snap();
                  if (!s) return;
                  const dx = ev.pageX - grantPageX;
                  const dy = ev.pageY - grantPageY;
                  if (Math.hypot(dx, dy) > 8) return;
                  const fit = fitSize();
                  const pt = snapshotTapToWorld(s, grantLocalX + dx, grantLocalY + dy, fit.width, fit.height);
                  if (!pt) return;
                  void props.ctx.sendCommand({ type: "nav_goto", x: pt.x, y: pt.y });
                  props.ctx.notify(`已发起指点导航 (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)}) m`);
                }}
              >
                <Image
                  testID="deepano-canvas-map-img"
                  src={snap()!.dataUri!}
                  class="w-full h-full"
                  style={{ width: fitSize().width, height: fitSize().height }}
                />
              </View>
            </If>
          }
        >
          <View
            testID="deepano-canvas-floorplan-tap"
            class="w-full h-full"
            onLayout={(e) => {
              const { width, height } = e.bounds.size;
              if (width > 0 && height > 0) {
                stageSize.set({ width, height });
              }
            }}
            onStartShouldSetResponder={() => Boolean(snap()?.floorplan)}
            onResponderGrant={(ev: GestureResponderEvent) => {
              grantPageX = ev.pageX;
              grantPageY = ev.pageY;
              grantLocalX = ev.locationX;
              grantLocalY = ev.locationY;
              return true;
            }}
            onResponderRelease={(ev: GestureResponderEvent) => {
              const s = snap();
              const fp = s?.floorplan;
              const sz = stageSize();
              if (!fp || sz.width <= 0 || sz.height <= 0) return;
              const dx = ev.pageX - grantPageX;
              const dy = ev.pageY - grantPageY;
              if (Math.hypot(dx, dy) > 8) return;
              const pt = floorplanTapToWorld(
                fp,
                grantLocalX + dx,
                grantLocalY + dy,
                sz.width,
                sz.height,
                STAGE_FLOORPLAN_PAD,
              );
              if (!pt) return;
              const hitRoom = hitTestHubFloorplanRoom(pt.x, pt.y, fp);
              void props.ctx.sendCommand({ type: "nav_goto", x: pt.x, y: pt.y });
              props.ctx.notify(
                hitRoom
                  ? `已前往「${hitRoom.name}」(${pt.x.toFixed(2)}, ${pt.y.toFixed(2)}) m`
                  : `已发起指点导航 (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)}) m`,
              );
            }}
          >
            <Canvas
              testID="deepano-canvas-floorplan-vec"
              class="w-full h-full"
              style={{ pointerEvents: "none" }}
              draw={(cx, sz) => {
                if (sz.width > 0 && sz.height > 0) {
                  const cur = stageSize();
                  if (cur.width !== sz.width || cur.height !== sz.height) {
                    stageSize.set({ width: sz.width, height: sz.height });
                  }
                }
                const s = snap();
                if (!s?.floorplan) {
                  cx.clearRect(0, 0, sz.width, sz.height);
                  return;
                }
                drawSchemeCFloorplan(cx, s.floorplan, s, sz.width, sz.height);
              }}
            />
          </View>
        </If>
      </View>
    </View>
  );
}
