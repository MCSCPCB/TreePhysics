import { GameMode, ItemStack, type Container, type Player, type Vector3 } from "@minecraft/server";
import { damageSelectedToolForContraptionBreak } from "@src/content/contraption/editing/Permissions";
import type { PhysicsContraptionBlock } from "@src/Physics";
import { visualItemTypeId, type CapturedTreeBlock } from "../block/Blocks";
import { isVanillaAxe } from "../felling/Speed";

type Action = "strip" | "grow" | "bottle" | "shear";

export function treeItemAction(typeId: string | undefined): Action | undefined {
  if (!typeId) return undefined;
  if (typeId === "minecraft:glass_bottle") return "bottle";
  if (typeId === "minecraft:shears") return "shear";
  if (typeId === "minecraft:bone_meal") return "grow";
  return isVanillaAxe(typeId) ? "strip" : undefined;
}

// Only existing attachments can grow. Leaves and support faces are never targets.
const GROWTH: Readonly<Record<string, readonly [string, number]>> = {
  "minecraft:cocoa": ["age", 2],
  "minecraft:mangrove_propagule": ["propagule_stage", 4],
  "minecraft:shelf_mushroom": ["growth", 1]
};

export function acceptsTreeItem(action: Action, block: PhysicsContraptionBlock): boolean {
  if (action === "grow") return GROWTH[block.typeId] !== undefined;
  if (action === "strip") {
    // Only vanilla logs and all-bark wood have this descriptor. Hearts use an attachment.
    return block.visual?.renderer === "log_fragment" && !block.typeId.startsWith("minecraft:stripped_");
  }
  return block.typeId === "minecraft:bee_nest";
}

export function changeTreeBlock(action: Action, snapshot: CapturedTreeBlock): CapturedTreeBlock | undefined {
  const { typeId, states } = snapshot;
  if (action === "strip") {
    const original = visualItemTypeId(snapshot);
    if (!/^minecraft:(?!stripped_)[a-z_]+_(log|wood)$/.test(original)) return;
    const next = { ...states };
    if (typeId === "minecraft:log" || typeId === "minecraft:log2") {
      delete next.old_log_type;
      delete next.new_log_type;
    }
    return { ...snapshot, typeId: original.replace("minecraft:", "minecraft:stripped_"), states: next };
  }
  if (typeId === "minecraft:mangrove_propagule") {
    const hanging = states.hanging ?? states["minecraft:hanging"];
    if (hanging !== true && hanging !== 1) return;
  }
  const growth = GROWTH[typeId];
  if (action === "grow" && !growth) return;
  if (action !== "grow" && typeId !== "minecraft:bee_nest") return;
  const [name, maximum] = growth ?? ["honey_level", 5];
  const key = states[name] === undefined ? `minecraft:${name}` : name;
  const value = states[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return;
  if (growth ? value >= maximum : value !== maximum) return;
  return { ...snapshot, states: { ...states, [key]: growth ? value + 1 : 0 } };
}

/** Inventory and audiovisual effects are only applied after the state is durable. */
export function finishTreeItemAction(
  action: Action, player: Player, container: Container, item: ItemStack, location: Vector3
): void {
  const creative = player.getGameMode() === GameMode.Creative;
  const slot = player.selectedSlotIndex;
  const dimension = player.dimension;
  if (action === "strip" || action === "shear") {
    damageSelectedToolForContraptionBreak(player, item);
    if (action === "shear") dimension.spawnItem(new ItemStack("minecraft:honeycomb", 3), location);
    dimension.playSound(action === "strip" ? "use.wood" : "block.beehive.shear", location);
    return;
  }
  const replaceBottle = !creative && action === "bottle" && item.amount === 1;
  if (!creative) {
    if (item.amount === 1) {
      container.setItem(slot, replaceBottle ? new ItemStack("minecraft:honey_bottle") : undefined);
    } else {
      item.amount--;
      container.setItem(slot, item);
    }
  }
  if (action === "grow") {
    dimension.playSound("item.bone_meal.use", location, { pitch: 0.9 + Math.random() * 0.2 });
    try {
      dimension.spawnParticle("minecraft:crop_growth_emitter", location);
    } catch {
      // The growth and inventory change have already committed.
    }
    return;
  }
  if (!replaceBottle && !(creative && hasHoneyBottle(container))) {
    const extra = container.addItem(new ItemStack("minecraft:honey_bottle"));
    if (extra) dimension.spawnItem(extra, location);
  }
  dimension.playSound("bottle.fill", location);
}

function hasHoneyBottle(container: Container): boolean {
  for (let i = 0; i < container.size; i++) {
    if (container.getItem(i)?.typeId === "minecraft:honey_bottle") return true;
  }
  return false;
}
