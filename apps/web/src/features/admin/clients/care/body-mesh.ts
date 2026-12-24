import { BODY_REGIONS, type BodyMarkKind, type BodyRegion, type BodyType } from "@sob/contracts";

/**
 * The mannequins exported by Desktop (`cargo run -p sob-core --example export_body`), so both
 * apps draw the same body and name its regions alike. Format: `SOBBODY1`, vertex and index
 * counts, the bounding box, positions quantised to u16 within it, a region byte per vertex and
 * u16 triangle indices (little endian).
 */
export interface BodyMesh {
  positions: Float32Array;
  regions: Uint8Array;
  indices: Uint16Array;
  min: [number, number, number];
  max: [number, number, number];
}

export function decodeBodyMesh(buffer: ArrayBuffer): BodyMesh {
  const view = new DataView(buffer);
  const magic = new TextDecoder().decode(new Uint8Array(buffer, 0, 8));
  if (magic !== "SOBBODY1") throw new Error("Invalid body model");
  const vertices = view.getUint32(8, true);
  const indexCount = view.getUint32(12, true);
  const bounds = Array.from({ length: 6 }, (_, i) => view.getFloat32(16 + i * 4, true));
  const min: [number, number, number] = [bounds[0] ?? 0, bounds[1] ?? 0, bounds[2] ?? 0];
  const max: [number, number, number] = [bounds[3] ?? 0, bounds[4] ?? 0, bounds[5] ?? 0];
  let at = 40;
  const expected = at + vertices * 7 + indexCount * 2;
  if (buffer.byteLength < expected || indexCount % 3 !== 0) throw new Error("Truncated body model");
  const positions = new Float32Array(vertices * 3);
  for (let i = 0; i < vertices; i++) {
    for (let axis = 0; axis < 3; axis++) {
      const q = view.getUint16(at, true) / 65535;
      at += 2;
      const lo = min[axis] ?? 0;
      positions[i * 3 + axis] = lo + q * ((max[axis] ?? 0) - lo);
    }
  }
  const regions = new Uint8Array(buffer.slice(at, at + vertices));
  at += vertices;
  const indices = new Uint16Array(indexCount);
  for (let i = 0; i < indexCount; i++) {
    indices[i] = view.getUint16(at, true);
    at += 2;
  }
  return { positions, regions, indices, min, max };
}

const cache = new Map<BodyType, Promise<BodyMesh>>();

export function loadBodyMesh(body: BodyType): Promise<BodyMesh> {
  let pending = cache.get(body);
  if (!pending) {
    pending = fetch(`/models/body-${body}.bin`)
      .then((response) => {
        if (!response.ok) throw new Error(`Body model unavailable (${response.status})`);
        return response.arrayBuffer();
      })
      .then(decodeBodyMesh);
    pending.catch(() => cache.delete(body));
    cache.set(body, pending);
  }
  return pending;
}

export const regionOf = (id: number): BodyRegion => BODY_REGIONS[id] ?? "abdomen";

/** Marker colours, readable on the skin tone in light and dark themes (Desktop matches). */
export const MARK_COLORS: Record<BodyMarkKind, string> = {
  tattoo: "#6d4bc2",
  mole: "#6b4226",
  scar: "#c27a1a",
  pigmentation: "#d0612f",
  precaution: "#d12f45",
  other: "#2f6fd1",
};

/** A representative point on the surface of each region, for notes added from the list. */
export function regionCentre(mesh: BodyMesh, region: BodyRegion): [number, number, number] {
  const id = BODY_REGIONS.indexOf(region);
  let sum: [number, number, number] = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < mesh.regions.length; i++) {
    if (mesh.regions[i] !== id) continue;
    sum = [
      sum[0] + (mesh.positions[i * 3] ?? 0),
      sum[1] + (mesh.positions[i * 3 + 1] ?? 0),
      sum[2] + (mesh.positions[i * 3 + 2] ?? 0),
    ];
    count++;
  }
  if (!count) return [0, 1, 0];
  const centre: [number, number, number] = [sum[0] / count, sum[1] / count, sum[2] / count];
  // Move onto the surface: the nearest vertex of the region, nudged to the side people look at.
  const front = !["upper_back", "lower_back", "buttocks"].includes(region);
  let best = -1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 0; i < mesh.regions.length; i++) {
    if (mesh.regions[i] !== id) continue;
    const dx = (mesh.positions[i * 3] ?? 0) - centre[0];
    const dy = (mesh.positions[i * 3 + 1] ?? 0) - centre[1];
    const z = mesh.positions[i * 3 + 2] ?? 0;
    const score = dx * dx + dy * dy - (front ? z : -z) * 0.5;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return [
    mesh.positions[best * 3] ?? 0,
    mesh.positions[best * 3 + 1] ?? 0,
    mesh.positions[best * 3 + 2] ?? 0,
  ];
}
