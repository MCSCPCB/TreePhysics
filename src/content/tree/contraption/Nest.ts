import { system, world, type Block, type Dimension, type ItemStack, type Vector3 } from "@minecraft/server";
import type { PhysicsContraption } from "@src/Physics";
import type { CapturedTreeBlock } from "../block/Blocks";

// Vanilla bee occupants belong to the native block actor. Keep a single-cell
// world structure, excluding free entities. No world tick runs inside a save.
const NEST = "minecraft:bee_nest";
const PREFIX = "treephysics:nest_";
const pending = new Set<string>();
let sequence = 0;

function honeyLevel(snapshot: CapturedTreeBlock): number {
  return Number(snapshot.states.honey_level ?? snapshot.states["minecraft:honey_level"] ?? 0);
}

export function isFullNest(snapshot: CapturedTreeBlock): boolean {
  return snapshot.typeId === NEST && honeyLevel(snapshot) === 5;
}

export function dripHoney(contraption: PhysicsContraption, nests: ReadonlyMap<string, Vector3>): void {
  const dimension = contraption.body.dimension.dimension;
  for (const { x, y, z } of nests.values()) {
    if (Math.random() < 0.3) continue;
    const below = contraption.getBlockAtLocalLocation({ x, y: y - 1, z });
    if (below?.collisionShape === "full" && below.collisionResponse !== false) continue;
    const point = contraption.displayPoint({
      x: x + Math.random() * 0.8 - 0.4, y: y - 0.55, z: z + Math.random() * 0.8 - 0.4
    });
    try {
      dimension.spawnParticle("minecraft:honey_drip_particle", point);
    } catch {
      // An off-edge particle must not interrupt the tree lifecycle.
    }
  }
}

export function captureNest(dimension: Dimension, snapshot: CapturedTreeBlock): void {
  const id = `${PREFIX}${Date.now().toString(36)}_${(sequence++).toString(36)}`;
  world.structureManager.createFromWorld(id, dimension, snapshot.location, snapshot.location,
    { includeEntities: false, includeBlocks: true });
  snapshot.nestStructure = id;
}

export function discardNest(snapshot: CapturedTreeBlock): boolean {
  const id = snapshot.nestStructure;
  if (!id?.startsWith(PREFIX)) return true;
  if (!world.structureManager.delete(id) && world.structureManager.get(id)) return false;
  delete snapshot.nestStructure;
  return true;
}

/** A cancelled preparation never owns a hive already handed off to a release job. */
export function discardPreparedNest(snapshot: CapturedTreeBlock): boolean {
  const id = snapshot.nestStructure;
  if (snapshot.typeId !== NEST || !id?.startsWith(PREFIX) || pending.has(id)
    || world.getDynamicProperty(`${id}_release`) !== undefined) return true;
  return discardNest(snapshot);
}

export function restoreNest(dimension: Dimension, snapshot: CapturedTreeBlock): boolean {
  const id = snapshot.nestStructure;
  if (!id?.startsWith(PREFIX) || !world.structureManager.get(id)) return false;
  world.structureManager.place(id, dimension, snapshot.location, { includeEntities: false });
  return true;
}

interface Release {
  dimensionId: string;
  origin: Vector3;
  honey: number;
  silkDrop?: Vector3;
}

/** Only blocked releases get a persistent retry address. A saved tree also
 * has a structure, but no release address until it has actually broken. */
export function resumeNestReleases(): void {
  for (const id of world.structureManager.getWorldStructureIds()) {
    if (!id.startsWith(PREFIX) || pending.has(id)) continue;
    const raw = world.getDynamicProperty(`${id}_release`);
    if (typeof raw !== "string") continue;
    try {
      const job = JSON.parse(raw) as Release;
      if (![job.origin.x, job.origin.y, job.origin.z, job.honey].every(Number.isSafeInteger)
        || job.honey < 0 || job.honey > 5) continue;
      if (job.silkDrop && ![job.silkDrop.x, job.silkDrop.y, job.silkDrop.z].every(Number.isFinite)) continue;
      retryRelease(world.getDimension(job.dimensionId), id, job, true);
    } catch {
      // Keep unreadable records for recovery without blocking other nests.
    }
  }
}

export function releaseNest(dimension: Dimension, snapshot: CapturedTreeBlock, point: Vector3, silk = false): void {
  const id = snapshot.nestStructure;
  if (snapshot.typeId !== NEST || !id?.startsWith(PREFIX) || pending.has(id)) return;
  const origin = { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) };
  retryRelease(dimension, id, {
    dimensionId: dimension.id, origin, honey: honeyLevel(snapshot), silkDrop: silk ? { ...point } : undefined
  }, false);
}

// Only the directly mined cell has a player's tool. The felling tool on the
// tree is not evidence of Silk Touch when an attachment breaks on impact.
export function mineOccupiedNest(
  dimension: Dimension, snapshot: CapturedTreeBlock, point: Vector3, tool?: ItemStack
): boolean {
  if (snapshot.typeId !== NEST || !snapshot.nestStructure?.startsWith(PREFIX)
    || !tool?.getComponent("minecraft:enchantable")?.getEnchantment("minecraft:silk_touch")) return false;
  releaseNest(dimension, snapshot, point, true);
  return true;
}

function applyHoney(hive: Block, honey: number): void {
  if (hive.permutation.getState("honey_level") !== honey) {
    hive.setPermutation(hive.permutation.withState("honey_level", honey));
  }
}

function dropOccupiedNest(dimension: Dimension, hive: Block, honey: number, point: Vector3): boolean {
  // The real block actor, not a BlockPermutation, owns the occupants. Remove
  // the temporary cell without destroy, exactly as during tree capture.
  let item: ItemStack | undefined;
  try {
    applyHoney(hive, honey);
    item = hive.getItemStack(1, true);
  } catch {
    // Keep the original structure for a later attempt.
  }
  try {
    hive.setType("minecraft:air");
  } catch {
    // A live occupied hive now owns the bees. Never create a second copy.
    return true;
  }
  if (item?.typeId !== NEST) return false;
  try {
    dimension.spawnItem(item, point);
    return true;
  } catch {
    return false;
  }
}

function retryRelease(dimension: Dimension, id: string, job: Release, saved: boolean): void {
  const { origin, honey } = job;
  const key = `${id}_release`;
  function release(): boolean {
    if (!world.structureManager.get(id)) return true;
    if (!dimension.isChunkLoaded(origin)) return false;
    for (let radius = 0; radius <= 2; radius++) {
      for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
        for (let dy = 0; dy <= radius; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dz), dy) !== radius) continue;
          const cell = { x: origin.x + dx, y: origin.y + dy, z: origin.z + dz };
          let block;
          try { block = dimension.getBlock(cell); } catch { continue; }
          if (!block?.isAir) continue;
          try {
            world.structureManager.place(id, dimension, cell, { includeEntities: false });
          } catch {
            // Check the cell even after an error: a completed placement must
            // not be replayed as a second occupied nest.
          }
          const hive = dimension.getBlock(cell);
          if (hive?.typeId !== NEST) return false;
          if (job.silkDrop) {
            if (!dropOccupiedNest(dimension, hive, honey, job.silkDrop)) return false;
            world.structureManager.delete(id);
            return true;
          }
          // Ownership passes to the real hive even if the destroy command is
          // disabled. A retained hive can still be broken by a player.
          world.structureManager.delete(id);
          try {
            applyHoney(hive, honey);
            dimension.runCommand(`setblock ${cell.x} ${cell.y} ${cell.z} air destroy`);
          } catch {
            // A real, occupied nest is the fallback if commands are disabled.
          }
          return true;
        }
      }
    }
    return false;
  }
  function attempt(): void {
    if (release()) {
      pending.delete(id);
      if (saved) world.setDynamicProperty(key);
      return;
    }
    if (!saved) {
      world.setDynamicProperty(key, JSON.stringify(job));
      saved = true;
    }
    pending.add(id);
    system.runTimeout(attempt, 100);
  }
  attempt();
}
