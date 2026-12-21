import { BODY_REGIONS, type BodyMark, type BodyRegion, type BodyType } from "@sob/contracts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { useI18n } from "~/i18n/react";
import { cn } from "~/lib/cn";
import { type BodyMesh, loadBodyMesh, MARK_COLORS, regionOf } from "./body-mesh";

export interface BodyPick {
  region: BodyRegion;
  x: number;
  y: number;
  z: number;
}

export interface BodyViewerProps {
  bodyType: BodyType;
  marks: readonly BodyMark[];
  selectedId: string | null;
  /** A region to tint, e.g. the IPL zone being recorded. */
  focusRegion: BodyRegion | null;
  /** Clicking the body proposes a new note there. */
  placing: boolean;
  onPick: (pick: BodyPick) => void;
  onSelect: (id: string) => void;
  /** Lets the parent place notes chosen from the region list on this body. */
  onMesh?: (mesh: BodyMesh) => void;
}

const SKIN = new THREE.Color("#eedbd0");
const HOVER = new THREE.Color("#d9a6b8");
const FOCUS = new THREE.Color("#c77d98");

interface Scene {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  body: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  pins: THREE.Group;
  mesh: BodyMesh;
  /** Azimuth tween in progress (radians), if any. */
  turn: { from: number; to: number; started: number } | null;
  frame: number;
  render: () => void;
}

function pinTexture(color: string, ring: boolean) {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (context) {
    context.beginPath();
    context.arc(size / 2, size / 2, size / 2 - 2, 0, Math.PI * 2);
    context.fillStyle = "#ffffff";
    context.fill();
    context.beginPath();
    context.arc(size / 2, size / 2, ring ? size / 2 - 10 : size / 2 - 7, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
    if (ring) {
      context.beginPath();
      context.arc(size / 2, size / 2, size / 2 - 18, 0, Math.PI * 2);
      context.fillStyle = "#ffffff";
      context.fill();
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** Touch screens zoom with a pinch rather than a wheel. */
function coarsePointer() {
  return typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches === true;
}

function azimuthOf(controls: OrbitControls) {
  return controls.getAzimuthalAngle();
}

export default function BodyViewer({
  bodyType,
  marks,
  selectedId,
  focusRegion,
  placing,
  onPick,
  onSelect,
  onMesh,
}: BodyViewerProps) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const state = useRef<Scene | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const [hover, setHover] = useState<BodyRegion | null>(null);
  const callbacks = useRef({ onPick, onSelect, placing });
  callbacks.current = { onPick, onSelect, placing };
  const hoverRef = useRef<BodyRegion | null>(null);
  const onMeshRef = useRef(onMesh);
  onMeshRef.current = onMesh;

  // Build the scene for a body type.
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let disposed = false;
    let cleanup = () => {};
    setStatus("loading");
    loadBodyMesh(bodyType)
      .then((mesh) => {
        if (disposed) return;
        let renderer: THREE.WebGLRenderer;
        try {
          renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        } catch {
          setStatus("unavailable");
          return;
        }
        onMeshRef.current?.(mesh);
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.domElement.className = "block h-full w-full touch-none";
        element.prepend(renderer.domElement);

        const scene = new THREE.Scene();
        scene.add(new THREE.HemisphereLight("#fff7f2", "#b9a7a0", 1.6));
        const key = new THREE.DirectionalLight("#ffffff", 1.6);
        key.position.set(-1.5, 2.5, 2.5);
        scene.add(key);
        const rim = new THREE.DirectionalLight("#ffe9f0", 0.9);
        rim.position.set(1.8, 1.2, -2.2);
        scene.add(rim);

        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
        geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
        geometry.computeVertexNormals();
        const colors = new Float32Array(mesh.regions.length * 3);
        geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        const material = new THREE.MeshStandardMaterial({
          vertexColors: true,
          roughness: 0.72,
          metalness: 0,
        });
        const body = new THREE.Mesh(geometry, material);
        scene.add(body);
        const pins = new THREE.Group();
        scene.add(pins);

        const height = mesh.max[1] - mesh.min[1];
        const centre = new THREE.Vector3(0, mesh.min[1] + height / 2, 0);
        const camera = new THREE.PerspectiveCamera(28, 1, 0.05, 20);
        const distance = (height / 2 / Math.tan(THREE.MathUtils.degToRad(14))) * 1.13;
        camera.position.set(0, centre.y, distance);
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.target.copy(centre);
        controls.enablePan = false;
        controls.enableDamping = true;
        controls.dampingFactor = 0.12;
        controls.minDistance = distance * 0.3;
        controls.maxDistance = distance * 1.15;
        controls.minPolarAngle = Math.PI / 2 - 0.6;
        controls.maxPolarAngle = Math.PI / 2 + 0.6;
        controls.rotateSpeed = 0.8;

        const s: Scene = {
          renderer,
          scene,
          camera,
          controls,
          body,
          pins,
          mesh,
          turn: null,
          frame: 0,
          render: () => {},
        };
        const tick = () => {
          s.frame = 0;
          let moving = controls.update();
          if (s.turn) {
            const progress = Math.min(1, (performance.now() - s.turn.started) / 450);
            const eased = 1 - (1 - progress) ** 3;
            const angle = s.turn.from + (s.turn.to - s.turn.from) * eased;
            const offset = camera.position.clone().sub(controls.target);
            const radius = Math.hypot(offset.x, offset.z);
            camera.position.set(
              controls.target.x + Math.sin(angle) * radius,
              camera.position.y,
              controls.target.z + Math.cos(angle) * radius,
            );
            camera.lookAt(controls.target);
            if (progress >= 1) s.turn = null;
            moving = true;
          }
          renderer.render(scene, camera);
          if (moving) s.frame = requestAnimationFrame(tick);
        };
        s.render = () => {
          if (!s.frame) s.frame = requestAnimationFrame(tick);
        };
        controls.addEventListener("change", s.render);
        state.current = s;

        const resize = () => {
          const { width, height: h } = element.getBoundingClientRect();
          if (!width || !h) return;
          renderer.setSize(width, h, false);
          camera.aspect = width / h;
          camera.updateProjectionMatrix();
          s.render();
        };
        const observer = new ResizeObserver(resize);
        observer.observe(element);
        resize();

        // Click (not drag) to pick; hover names the region.
        const raycaster = new THREE.Raycaster();
        const pointer = new THREE.Vector2();
        const cast = (event: PointerEvent) => {
          const rect = renderer.domElement.getBoundingClientRect();
          pointer.set(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1,
          );
          raycaster.setFromCamera(pointer, camera);
        };
        const surface = () => {
          const [hit] = raycaster.intersectObject(body, false);
          if (!hit?.face) return null;
          const { a, b, c } = hit.face;
          const nearest = [a, b, c].reduce((best, index) => {
            const d = (i: number) =>
              ((mesh.positions[i * 3] ?? 0) - hit.point.x) ** 2 +
              ((mesh.positions[i * 3 + 1] ?? 0) - hit.point.y) ** 2 +
              ((mesh.positions[i * 3 + 2] ?? 0) - hit.point.z) ** 2;
            return d(index) < d(best) ? index : best;
          }, a);
          return {
            point: hit.point,
            region: regionOf(mesh.regions[nearest] ?? 0),
            distance: hit.distance,
          };
        };
        let down: { x: number; y: number } | null = null;
        const onDown = (event: PointerEvent) => {
          down = { x: event.clientX, y: event.clientY };
          s.turn = null;
        };
        const onUp = (event: PointerEvent) => {
          if (!down || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) {
            down = null;
            return;
          }
          down = null;
          cast(event);
          const hitSurface = surface();
          const [pin] = raycaster
            .intersectObjects(pins.children, false)
            .filter((hit) => !hitSurface || hit.distance <= hitSurface.distance + 0.02);
          if (pin?.object.userData.id) {
            callbacks.current.onSelect(pin.object.userData.id as string);
            return;
          }
          if (hitSurface && callbacks.current.placing)
            callbacks.current.onPick({
              region: hitSurface.region,
              x: hitSurface.point.x,
              y: hitSurface.point.y,
              z: hitSurface.point.z,
            });
        };
        let hoverFrame = 0;
        const onMove = (event: PointerEvent) => {
          if (event.buttons || hoverFrame) return;
          hoverFrame = requestAnimationFrame(() => {
            hoverFrame = 0;
            cast(event);
            const region = surface()?.region ?? null;
            if (region !== hoverRef.current) {
              hoverRef.current = region;
              setHover(region);
            }
          });
        };
        const onLeave = () => {
          hoverRef.current = null;
          setHover(null);
        };
        const canvas = renderer.domElement;
        canvas.addEventListener("pointerdown", onDown);
        canvas.addEventListener("pointerup", onUp);
        canvas.addEventListener("pointermove", onMove);
        canvas.addEventListener("pointerleave", onLeave);
        setStatus("ready");

        cleanup = () => {
          observer.disconnect();
          cancelAnimationFrame(s.frame);
          cancelAnimationFrame(hoverFrame);
          canvas.removeEventListener("pointerdown", onDown);
          canvas.removeEventListener("pointerup", onUp);
          canvas.removeEventListener("pointermove", onMove);
          canvas.removeEventListener("pointerleave", onLeave);
          controls.dispose();
          for (const child of pins.children) {
            const sprite = child as THREE.Sprite;
            sprite.material.map?.dispose();
            sprite.material.dispose();
          }
          geometry.dispose();
          material.dispose();
          renderer.dispose();
          canvas.remove();
          state.current = null;
        };
      })
      .catch(() => {
        if (!disposed) setStatus("unavailable");
      });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [bodyType]);

  // Region tint: the hovered region, and the focus region (an IPL zone).
  useEffect(() => {
    const s = state.current;
    if (!s || status !== "ready") return;
    const colors = s.body.geometry.getAttribute("color") as THREE.BufferAttribute;
    const focusId = focusRegion ? BODY_REGIONS.indexOf(focusRegion) : -1;
    const hoverId = hover ? BODY_REGIONS.indexOf(hover) : -1;
    for (let i = 0; i < s.mesh.regions.length; i++) {
      const region = s.mesh.regions[i];
      const color = region === focusId ? FOCUS : region === hoverId ? HOVER : SKIN;
      const mix = region === focusId ? 0.55 : region === hoverId ? 0.35 : 0;
      colors.setXYZ(
        i,
        SKIN.r + (color.r - SKIN.r) * mix,
        SKIN.g + (color.g - SKIN.g) * mix,
        SKIN.b + (color.b - SKIN.b) * mix,
      );
    }
    colors.needsUpdate = true;
    s.render();
  }, [focusRegion, hover, status]);

  // Pins: an opaque marker where visible and a faint one through the body.
  useEffect(() => {
    const s = state.current;
    if (!s || status !== "ready") return;
    for (const child of [...s.pins.children]) {
      const sprite = child as THREE.Sprite;
      sprite.material.map?.dispose();
      sprite.material.dispose();
      s.pins.remove(child);
    }
    for (const mark of marks) {
      const selected = mark.id === selectedId;
      const texture = pinTexture(MARK_COLORS[mark.kind], selected);
      const size = selected ? 0.075 : 0.055;
      for (const ghost of [true, false]) {
        const sprite = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: texture,
            depthTest: !ghost,
            transparent: true,
            opacity: ghost ? 0.28 : 1,
          }),
        );
        sprite.position.set(mark.x, mark.y, mark.z);
        sprite.scale.set(size, size, 1);
        sprite.renderOrder = ghost ? 1 : 2;
        sprite.userData.id = mark.id;
        s.pins.add(sprite);
      }
    }
    s.render();
  }, [marks, selectedId, status]);

  // Turn to face the selected note, only when the selection changes.
  // marks and turnTo change every render
  useEffect(() => {
    const s = state.current;
    const mark = marks.find((item) => item.id === selectedId);
    if (!s || !mark || status !== "ready") return;
    turnTo(Math.atan2(mark.x, mark.z));
  }, [selectedId, status]);

  function turnTo(target: number) {
    const s = state.current;
    if (!s) return;
    const from = azimuthOf(s.controls);
    let to = target;
    while (to - from > Math.PI) to -= Math.PI * 2;
    while (to - from < -Math.PI) to += Math.PI * 2;
    s.turn = { from, to, started: performance.now() };
    s.render();
  }

  function zoom(factor: number) {
    const s = state.current;
    if (!s) return;
    const offset = s.camera.position.clone().sub(s.controls.target);
    const length = THREE.MathUtils.clamp(
      offset.length() * factor,
      s.controls.minDistance,
      s.controls.maxDistance,
    );
    s.camera.position.copy(s.controls.target).add(offset.setLength(length));
    s.render();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const s = state.current;
    if (!s) return;
    const step = Math.PI / 12;
    const keys: Record<string, number | "in" | "out"> = {
      ArrowLeft: -step,
      ArrowRight: step,
      "+": "in",
      "=": "in",
      "-": "out",
    };
    const key = keys[event.key];
    const action =
      key === undefined
        ? null
        : () => {
            if (key === "in") zoom(0.85);
            else if (key === "out") zoom(1 / 0.85);
            else turnTo(azimuthOf(s.controls) + key);
          };
    if (action) {
      event.preventDefault();
      action();
    }
  }

  const views: { label: string; angle: number }[] = [
    { label: t("care.view.front"), angle: 0 },
    { label: t("care.view.left"), angle: Math.PI / 2 },
    { label: t("care.view.back"), angle: Math.PI },
    { label: t("care.view.right"), angle: -Math.PI / 2 },
  ];

  return (
    <div className="space-y-3">
      <div
        ref={host}
        role="application"
        aria-roledescription={t("care.viewer.role")}
        aria-label={t("care.viewer.label")}
        // the viewer handles arrow keys and zoom
        tabIndex={0}
        onKeyDown={onKeyDown}
        className={cn(
          "body-viewer relative h-[440px] overflow-hidden rounded-2xl border border-line sm:h-[540px]",
          placing ? "cursor-crosshair" : "cursor-grab active:cursor-grabbing",
        )}
      >
        {status !== "ready" && (
          <p className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-muted">
            {status === "loading" ? t("care.viewer.loading") : t("care.viewer.unavailable")}
          </p>
        )}
        {status === "ready" && (
          <p
            aria-live="polite"
            className="pointer-events-none absolute left-3 top-3 rounded-full bg-surface/90 px-3 py-1 text-sm font-medium shadow-sm"
          >
            {hover
              ? t(`care.region.${hover}`)
              : placing
                ? t("care.viewer.placeHint")
                : t(coarsePointer() ? "care.viewer.touchHint" : "care.viewer.dragHint")}
          </p>
        )}
      </div>
      <div
        className="flex flex-wrap items-center gap-2"
        role="toolbar"
        aria-label={t("care.viewer.views")}
      >
        {views.map((view) => (
          <button
            key={view.label}
            type="button"
            className="care-chip"
            disabled={status !== "ready"}
            onClick={() => turnTo(view.angle)}
          >
            {view.label}
          </button>
        ))}
        <span className="mx-1 h-5 w-px bg-line" aria-hidden />
        <button
          type="button"
          className="care-chip"
          disabled={status !== "ready"}
          aria-label={t("care.view.zoomIn")}
          onClick={() => zoom(0.8)}
        >
          +
        </button>
        <button
          type="button"
          className="care-chip"
          disabled={status !== "ready"}
          aria-label={t("care.view.zoomOut")}
          onClick={() => zoom(1.25)}
        >
          −
        </button>
      </div>
    </div>
  );
}
