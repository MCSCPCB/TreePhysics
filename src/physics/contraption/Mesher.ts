import type { Vector3 } from "@minecraft/server";
import { blockKey, parseBlockKey } from "@src/utils/BlockKey";

export interface VoxelBox {
  readonly min: Vector3;
  readonly size: Vector3;
}
type Axis = "x" | "y" | "z";

const AXIS_ORDERS: readonly (readonly [Axis, Axis, Axis])[] = [
  ["x", "z", "y"],
  ["x", "y", "z"],
  ["y", "x", "z"],
  ["y", "z", "x"],
  ["z", "x", "y"],
  ["z", "y", "x"]
];

/**
 * Covers integer voxels exactly with deterministic, non-overlapping boxes.
 * Keep the first smallest result of the six axis orders. The box order
 * matters to the contact solver, including when two orders tie.
 */
export function meshVoxels(locations: readonly Vector3[]): VoxelBox[] {
  if (!locations.length) return [];
  let { x, y, z } = locations[0]!;
  let maxX = x, maxY = y, maxZ = z;
  for (const cell of locations) {
    x = Math.min(x, cell.x);
    y = Math.min(y, cell.y);
    z = Math.min(z, cell.z);
    maxX = Math.max(maxX, cell.x);
    maxY = Math.max(maxY, cell.y);
    maxZ = Math.max(maxZ, cell.z);
  }
  const size = { x: maxX - x + 1, y: maxY - y + 1, z: maxZ - z + 1 };
  // An empty plane after each axis keeps neighbor reads from wrapping rows.
  const stride = { x: 1, z: size.x + 1, y: (size.x + 1) * (size.z + 1) };
  const volume = stride.y * (size.y + 1);
  if (volume > 65536 || volume > locations.length * 128) return meshSparseVoxels(locations);
  const cells = new Uint8Array(volume);
  let count = 0;
  for (const cell of locations) {
    const index = cell.x - x + (cell.y - y) * stride.y + (cell.z - z) * stride.z;
    if (!cells[index]) count++;
    cells[index] = 1;
  }
  const min = { x, y, z };
  if (count === size.x * size.y * size.z) return [{ min, size }];

  // Each exposed (-x,-y,-z) corner must be the minimum of a distinct
  // box. The opposite corners independently bound the number of maxima.
  // Edges, faces and interiors remain occupied and can still support loads.
  let minima = 0, maxima = 0;
  for (let i = 0; i < volume; i++) {
    if (!cells[i]) continue;
    if (!cells[i - 1] && !cells[i - stride.z] && !cells[i - stride.y]) minima++;
    if (!cells[i + 1] && !cells[i + stride.z] && !cells[i + stride.y]) maxima++;
  }
  const lowerBound = Math.max(minima, maxima);
  const remaining = new Uint8Array(volume);
  let best: VoxelBox[] | undefined;
  nextOrder: for (const [a, b, c] of AXIS_ORDERS) {
    remaining.set(cells);
    const da = stride[a], db = stride[b], dc = stride[c];
    const width = size[a], height = size[b], depth = size[c];
    const boxes: VoxelBox[] = [];
    // a is the fastest varying axis, then b, then c, just like the sorted
    // sparse walk. Test only the newly added face on each expansion.
    for (let k = 0; k < depth; k++) {
      for (let j = 0; j < height; j++) {
        for (let i = 0, p = k * dc + j * db; i < width; i++, p += da) {
          if (!remaining[p]) continue;
          if (best && boxes.length + 1 >= best.length) continue nextOrder;
          let na = 1, nb = 1, nc = 1;
          while (remaining[p + na * da]) na++;
          growB: for (;; nb++) {
            for (let u = 0; u < na; u++) {
              if (!remaining[p + nb * db + u * da]) break growB;
            }
          }
          growC: for (;; nc++) {
            for (let v = 0; v < nb; v++) {
              for (let u = 0; u < na; u++) {
                if (!remaining[p + nc * dc + v * db + u * da]) break growC;
              }
            }
          }
          for (let w = 0; w < nc; w++) {
            for (let v = 0; v < nb; v++) {
              for (let u = 0; u < na; u++) remaining[p + w * dc + v * db + u * da] = 0;
            }
          }
          const start = { ...min };
          start[a] += i;
          start[b] += j;
          start[c] += k;
          const extent = { x: 1, y: 1, z: 1 };
          extent[a] = na;
          extent[b] = nb;
          extent[c] = nc;
          boxes.push({ min: start, size: extent });
        }
      }
    }
    if (!best || boxes.length < best.length) best = boxes;
    if (best.length === lowerBound) break;
  }
  return best!;
}

function meshSparseVoxels(locations: readonly Vector3[]): VoxelBox[] {
  let best: VoxelBox[] | undefined;
  for (const order of AXIS_ORDERS) {
    const candidate = meshVoxelsInAxisOrder(locations, order);
    if (!best || candidate.length < best.length) best = candidate;
  }
  return best ?? [];
}

function meshVoxelsInAxisOrder(
  locations: readonly Vector3[],
  order: readonly [Axis, Axis, Axis]
): VoxelBox[] {
  const remaining = new Set(locations.map(blockKey));
  const sortOrder = [order[2], order[1], order[0]] as const;
  const starts = [...remaining]
    .map(parseBlockKey)
    .sort((left, right) =>
      left[sortOrder[0]] - right[sortOrder[0]]
      || left[sortOrder[1]] - right[sortOrder[1]]
      || left[sortOrder[2]] - right[sortOrder[2]]
    );
  const boxes: VoxelBox[] = [];

  for (const start of starts) {
    if (!remaining.has(blockKey(start))) continue;
    const size = { x: 1, y: 1, z: 1 };
    for (const axis of order) {
      while (canGrowBox(remaining, start, size, axis)) size[axis]++;
    }

    for (let y = 0; y < size.y; y++) {
      for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) {
          remaining.delete(blockKey({ x: start.x + x, y: start.y + y, z: start.z + z }));
        }
      }
    }

    boxes.push({
      min: { ...start },
      size
    });
  }

  return boxes;
}

function canGrowBox(
  remaining: ReadonlySet<string>,
  start: Vector3,
  size: Vector3,
  axis: Axis
): boolean {
  for (let y = 0; y < (axis === "y" ? 1 : size.y); y++) {
    for (let z = 0; z < (axis === "z" ? 1 : size.z); z++) {
      for (let x = 0; x < (axis === "x" ? 1 : size.x); x++) {
        const offset = { x, y, z };
        offset[axis] = size[axis];
        if (!remaining.has(blockKey({
          x: start.x + offset.x,
          y: start.y + offset.y,
          z: start.z + offset.z
        }))) return false;
      }
    }
  }
  return true;
}
