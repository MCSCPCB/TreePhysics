import type { Vector3 } from "@minecraft/server";
import type {
  PhysicsContraptionBlock,
  PhysicsBodyBuoyancyPoint,
  PhysicsInertiaTensor
} from "@src/physics/core/Types";

const DEFAULT_LEAF_BUOYANCY_VOLUME = 0.125;
const DEFAULT_LOG_BUOYANCY_VOLUME = 1;
const DEFAULT_OTHER_BLOCK_MASS = 0.25;
const DEFAULT_OTHER_BLOCK_BUOYANCY_VOLUME = 0.25;

function normalizeBlockBuoyancyVolume(block: PhysicsContraptionBlock): number {
  if (Number.isFinite(block.buoyancyVolume) && block.buoyancyVolume! >= 0) {
    return block.buoyancyVolume!;
  }
  switch (classifyBlockPhysicsDefaults(block.typeId)) {
    case "leaf": return DEFAULT_LEAF_BUOYANCY_VOLUME;
    case "log": return DEFAULT_LOG_BUOYANCY_VOLUME;
    case "other": return DEFAULT_OTHER_BLOCK_BUOYANCY_VOLUME;
  }
}

export function createDefaultContraptionBuoyancyPoints(
  blocks: readonly PhysicsContraptionBlock[]
): PhysicsBodyBuoyancyPoint[] {
  return blocks
    .map(block => ({
      localLocation: { ...block.localLocation },
      volume: normalizeBlockBuoyancyVolume(block)
    }))
    .filter(point => point.volume > 0);
}

// Six independent entries about the grid origin. A cell contributes its own
// unit-cube inertia even when it is omitted from the contact solver (leaves).
export class CellInertia {
  xx = 0; yy = 0; zz = 0; xy = 0; xz = 0; yz = 0;

  add({ x, y, z }: Vector3, m: number): void {
    this.xx += m * (y*y + z*z + 1/6);
    this.yy += m * (x*x + z*z + 1/6);
    this.zz += m * (x*x + y*y + 1/6);
    this.xy -= m*x*y;
    this.xz -= m*x*z;
    this.yz -= m*y*z;
  }

  centered(m: number, { x, y, z }: Vector3): PhysicsInertiaTensor {
    const xy = this.xy + m*x*y, xz = this.xz + m*x*z, yz = this.yz + m*y*z;
    return {
      m00: this.xx - m*(y*y + z*z), m01: xy, m02: xz,
      m10: xy, m11: this.yy - m*(x*x + z*z), m12: yz,
      m20: xz, m21: yz, m22: this.zz - m*(x*x + y*y)
    };
  }
}

export function computeContraptionMassProperties(blocks: readonly PhysicsContraptionBlock[]) {
  let mass = 0;
  const moment = { x: 0, y: 0, z: 0 };
  const inertia = new CellInertia();
  for (const block of blocks) {
    const m = block.mass ?? DEFAULT_OTHER_BLOCK_MASS;
    mass += m;
    moment.x += block.localLocation.x * m;
    moment.y += block.localLocation.y * m;
    moment.z += block.localLocation.z * m;
    inertia.add(block.localLocation, m);
  }
  return { mass, moment, inertia };
}

function classifyBlockPhysicsDefaults(typeId: string): "leaf" | "log" | "other" {
  const name = typeId.slice(typeId.indexOf(":") + 1);
  if (name.endsWith("_leaves") || name === "leaves" || name === "leaves2") return "leaf";
  if (name.endsWith("_log") || name.endsWith("_wood") || name.endsWith("_stem") || name.endsWith("_hyphae")) {
    return "log";
  }
  return "other";
}
