import {
  EquipmentSlot,
  system,
  world,
  type Container,
  type Entity,
  type ItemStack,
  type Player
} from "@minecraft/server";
import type { ActivePlayerRegistry } from "@src/service/ActivePlayerRegistry";
import { VANILLA_DIMENSION_IDS } from "@src/utils/WorldBlock";

export const PLACEMENT_CARRIER_BLOCK_TYPE_ID = "treephysics:interaction_placement_carrier";
export const PLACEMENT_CARRIER_ITEM_TYPE_ID = "treephysics:interaction_placement_item";
export const PLACEMENT_STORAGE_ENTITY_TYPE_ID = "treephysics:interaction_placement_storage";
// Recovery addresses remain stable when the pack's entity/block names change.
const STORAGE_PROPERTY = "treephysics:placement_storage";
const OWNER_PROPERTY = "treephysics:placement_owner";
const SLOT_PROPERTY = "treephysics:placement_slot";
const DROP_PROPERTY = "treephysics:placement_drop";

/**
 * Native inventory custody, like projected chest storage, but owned by a player
 * rather than a sub-level cell. The original stack is moved, never reconstructed
 * from JSON or returned from an in-memory clone. Container contents also identify
 * interrupted exchanges: a carrier/empty slot means the original was not taken
 * or has already been returned.
 */
export class PlacementItemStorage {
  readonly #entitiesByPlayer = new Map<string, Entity>();
  readonly #activePlayers = new Set<string>();
  readonly #changingPlayers = new Set<string>();
  readonly #viewedContainers = new Map<string, Container>();
  readonly #players: ActivePlayerRegistry;
  readonly #interrupt: (playerId: string) => void;
  #started = false;

  constructor(players: ActivePlayerRegistry, interrupt: (playerId: string) => void) {
    this.#players = players;
    this.#interrupt = interrupt;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    system.beforeEvents.startup.subscribe(event => {
      event.blockComponentRegistry.registerCustomComponent("treephysics:placement_carrier_cleanup", {
        onTick: event => event.block.setType("minecraft:air")
      });
    });
    world.afterEvents.entityLoad.subscribe(event => this.#handleEntityLoad(event.entity));
    world.afterEvents.entitySpawn.subscribe(event => {
      const { entity } = event;
      if (entity.typeId !== PLACEMENT_STORAGE_ENTITY_TYPE_ID) {
        this.#removeDroppedCarrier(entity);
        return;
      }
      // swap assigns ownership immediately after spawnEntity returns.
      system.run(() => {
        if (!entity.isValid || entity.getDynamicProperty(OWNER_PROPERTY) !== undefined) return;
        const stack = inventory(entity).getItem(0);
        if (!stack || isPlacementCarrier(stack)) entity.remove();
      });
    });
    world.afterEvents.entityDie.subscribe(event => {
      const entity = event.deadEntity;
      if (entity.typeId !== PLACEMENT_STORAGE_ENTITY_TYPE_ID) return;
      const owner = entity.getDynamicProperty(OWNER_PROPERTY) as string;
      const player = this.#players.get(owner);
      this.#interrupt(owner);
      this.#activePlayers.delete(owner);
      this.#entitiesByPlayer.delete(owner);
      if (player?.getDynamicProperty(STORAGE_PROPERTY) === entity.id) {
        player.setDynamicProperty(STORAGE_PROPERTY);
      }
      // Native container death has already dropped its contents.
      if (entity.isValid) entity.remove();
    });
    world.afterEvents.playerInventoryItemChange.subscribe(event => {
      const { player } = event;
      if (this.#changingPlayers.has(player.id)) return;
      const carrierChanged = isPlacementCarrier(event.itemStack) || isPlacementCarrier(event.beforeItemStack);
      if (!carrierChanged && player.getDynamicProperty(STORAGE_PROPERTY) === undefined) return;
      // Do not re-enter an edit's debit/refund transaction from a native
      // inventory notification. Re-read ownership after the operation finishes.
      system.run(() => {
        if (!player.isValid) return;
        const pending = player.getDynamicProperty(STORAGE_PROPERTY) !== undefined;
        const storage = this.#getStorage(player);
        if (this.#activePlayers.has(player.id) && storage) {
          const slot = storage.getDynamicProperty(SLOT_PROPERTY) as number;
          const selected = inventory(player).getItem(slot);
          const original = inventory(storage).getItem(0);
          // Ignore our own delayed native notifications, not moves/splits/drops.
          if (selected && isPlacementCarrier(selected)
            && selected.amount === original?.amount
            && !(isPlacementCarrier(event.itemStack) && event.slot !== slot)) return;
        }
        if (pending) this.recover(player);
        else if (isPlacementCarrier(event.itemStack)) this.#removePlayerCarriers(player);
        const viewed = this.#viewedContainers.get(player.id);
        if (viewed?.isValid) removeCarriers(viewed);
      });
    });
    world.beforeEvents.playerInteractWithBlock.subscribe(event => {
      this.#observeContainer(event.player, event.block.getComponent("minecraft:inventory")?.container);
    });
    world.beforeEvents.playerInteractWithEntity.subscribe(event => {
      if (event.target.typeId === PLACEMENT_STORAGE_ENTITY_TYPE_ID) {
        event.cancel = true;
        return;
      }
      this.#observeContainer(event.player, event.target.getComponent("minecraft:inventory")?.container);
    });
    system.run(() => {
      // As with chest storage, load events do not replay for already-loaded actors.
      for (const dimensionId of VANILLA_DIMENSION_IDS) {
        const dimension = world.getDimension(dimensionId);
        for (const entity of dimension.getEntities({ type: PLACEMENT_STORAGE_ENTITY_TYPE_ID })) this.#handleEntityLoad(entity);
        for (const entity of dimension.getEntities({ type: "minecraft:item" })) this.#removeDroppedCarrier(entity);
      }
      for (const player of this.#players.players()) this.recover(player);
    });
  }

  swap(player: Player, slot: number, carrier: ItemStack): ItemStack | undefined {
    // An unloaded or capacity-blocked previous original must not be replaced by
    // another transaction. Ordinary native placement can still use its own path.
    if (player.getDynamicProperty(STORAGE_PROPERTY) !== undefined) return undefined;
    let entity = this.#entitiesByPlayer.get(player.id);
    if (!entity?.isValid) {
      entity = player.dimension.spawnEntity(PLACEMENT_STORAGE_ENTITY_TYPE_ID, player.location);
      entity.setDynamicProperty(OWNER_PROPERTY, player.id);
      this.#entitiesByPlayer.set(player.id, entity);
    } else {
      entity.teleport(player.location, { dimension: player.dimension });
    }
    const storage = inventory(entity);
    entity.setDynamicProperty(SLOT_PROPERTY, slot);
    entity.setDynamicProperty(DROP_PROPERTY);
    // Persist the recovery address before changing the player's inventory.
    player.setDynamicProperty(STORAGE_PROPERTY, entity.id);
    storage.setItem(0, carrier);
    this.#activePlayers.add(player.id);
    this.#changingPlayers.add(player.id);
    try {
      storage.swapItems(0, slot, inventory(player));
    } catch (error) {
      // A native API failure must not strand custody merely because the
      // caller never reached its normal one-tick restore scheduling.
      this.recover(player);
      throw error;
    } finally {
      this.#changingPlayers.delete(player.id);
    }
    return storage.getItem(0);
  }

  restore(player: Player): boolean {
    this.#activePlayers.delete(player.id);
    if (!player.isValid) return false;
    const address = player.getDynamicProperty(STORAGE_PROPERTY);
    if (address === undefined) return true;
    const entity = this.#getStorage(player);
    if (!entity) return false; // Keep the address until the saved actor loads.
    const storage = inventory(entity);
    const original = storage.getItem(0);
    if (original && !isPlacementCarrier(original)) {
      if (entity.getDynamicProperty(DROP_PROPERTY) === true) {
        this.#dropStorage(player, entity);
        return false;
      }
      const container = inventory(player);
      let slot = entity.getDynamicProperty(SLOT_PROPERTY) as number;
      const current = container.getItem(slot);
      if (current && !isPlacementCarrier(current)) {
        this.#interrupt(player.id);
        slot = -1;
        for (let index = 0; index < container.size; index++) {
          const item = container.getItem(index);
          if (!item || isPlacementCarrier(item)) {
            slot = index;
            break;
          }
        }
      }
      if (slot < 0) return false;
      this.#changingPlayers.add(player.id);
      try {
        storage.swapItems(0, slot, container);
      } finally {
        this.#changingPlayers.delete(player.id);
      }
    }
    // Clear only the returned carrier, never a retained real item. A reload
    // between this swap and metadata cleanup sees no original to return twice.
    storage.setItem(0, undefined);
    player.setDynamicProperty(STORAGE_PROPERTY);
    return true;
  }

  recoverIfPending(player: Player): void {
    if (this.#activePlayers.has(player.id) || player.getDynamicProperty(STORAGE_PROPERTY) !== undefined) {
      this.recover(player);
    }
  }

  recover(player: Player): void {
    if (!player.isValid) return;
    this.#interrupt(player.id);
    this.restore(player);
    this.#removePlayerCarriers(player);
  }

  #removePlayerCarriers(player: Player): void {
    this.#changingPlayers.add(player.id);
    try {
      removeCarriers(inventory(player));
      const equipment = player.getComponent("minecraft:equippable");
      if (equipment && isPlacementCarrier(equipment.getEquipment(EquipmentSlot.Offhand))) {
        equipment.setEquipment(EquipmentSlot.Offhand, undefined);
      }
    } finally {
      this.#changingPlayers.delete(player.id);
    }
  }

  handleDeath(player: Player): void {
    this.#interrupt(player.id);
    this.#activePlayers.delete(player.id);
    const entity = this.#getStorage(player);
    if (!entity) return;
    const original = inventory(entity).getItem(0);
    if (original && !isPlacementCarrier(original)
      && !world.gameRules.keepInventory && !original.keepOnDeath) {
      entity.teleport(player.location, { dimension: player.dimension });
      entity.setDynamicProperty(DROP_PROPERTY, true);
      this.#dropStorage(player, entity);
    } else {
      this.restore(player);
    }
  }

  releasePlayer(player: Player): void {
    if (player.isValid) this.recover(player);
    this.#activePlayers.delete(player.id);
    this.#viewedContainers.delete(player.id);
    const entity = this.#entitiesByPlayer.get(player.id);
    this.#entitiesByPlayer.delete(player.id);
    if (!entity?.isValid) return;
    const item = inventory(entity).getItem(0);
    if (!item || isPlacementCarrier(item)) entity.remove();
  }

  #getStorage(player: Player): Entity | undefined {
    const id = player.getDynamicProperty(STORAGE_PROPERTY);
    if (typeof id !== "string") return undefined;
    const cached = this.#entitiesByPlayer.get(player.id);
    const entity = cached?.id === id && cached.isValid ? cached : world.getEntity(id);
    if (!entity?.isValid) return undefined;
    if (entity.typeId !== PLACEMENT_STORAGE_ENTITY_TYPE_ID || entity.getDynamicProperty(OWNER_PROPERTY) !== player.id) {
      throw new Error(`Placement storage ${id} does not belong to player ${player.id}.`);
    }
    this.#entitiesByPlayer.set(player.id, entity);
    return entity;
  }

  #handleEntityLoad(entity: Entity): void {
    if (entity.typeId !== PLACEMENT_STORAGE_ENTITY_TYPE_ID) {
      this.#removeDroppedCarrier(entity);
      return;
    }
    const owner = entity.getDynamicProperty(OWNER_PROPERTY) as string | undefined;
    if (owner === undefined) {
      const stack = inventory(entity).getItem(0);
      if (!stack || isPlacementCarrier(stack)) entity.remove();
      return;
    }
    const player = this.#players.get(owner);
    const original = inventory(entity).getItem(0);
    if (!original || isPlacementCarrier(original)) {
      if (player?.getDynamicProperty(STORAGE_PROPERTY) === entity.id) player.setDynamicProperty(STORAGE_PROPERTY);
      entity.remove();
      return;
    }
    // Unclaimed originals are retained even while their owner is offline.
    if (!player) return;
    const address = player.getDynamicProperty(STORAGE_PROPERTY);
    if (address !== undefined && address !== entity.id) {
      throw new Error(`Player ${owner} has conflicting placement storage ${address} and ${entity.id}.`);
    }
    player.setDynamicProperty(STORAGE_PROPERTY, entity.id);
    this.#entitiesByPlayer.set(owner, entity);
    this.recover(player);
  }

  #dropStorage(player: Player, entity: Entity): void {
    // Native inventory death owns the drop, not spawnItem + clearing a clone.
    if (!entity.kill()) throw new Error(`Could not settle placement storage ${entity.id}.`);
    player.setDynamicProperty(STORAGE_PROPERTY);
    this.#entitiesByPlayer.delete(player.id);
    // Match chest settlement: allow native drops/death to finish before
    // removing an actor that survived the death event.
    system.run(() => {
      if (entity.isValid) entity.remove();
    });
  }

  #removeDroppedCarrier(entity: Entity): void {
    if (entity.typeId === "minecraft:item"
      && isPlacementCarrier(entity.getComponent("minecraft:item")?.itemStack)) entity.remove();
  }

  #observeContainer(player: Player, container: Container | undefined): void {
    if (!container) return;
    if (!this.#activePlayers.has(player.id) && player.getDynamicProperty(STORAGE_PROPERTY) === undefined) return;
    this.#viewedContainers.set(player.id, container);
    // Both interaction callbacks are before-events; only schedule mutations.
    system.run(() => { if (container.isValid) removeCarriers(container); });
  }
}

export function isPlacementCarrier(item: ItemStack | undefined): boolean {
  return item?.typeId === PLACEMENT_CARRIER_ITEM_TYPE_ID
    || item?.typeId === PLACEMENT_CARRIER_BLOCK_TYPE_ID;
}

function inventory(entity: Entity): Container {
  const container = entity.getComponent("minecraft:inventory")?.container;
  if (!container) throw new Error(`Placement inventory ${entity.id} is unavailable.`);
  return container;
}

function removeCarriers(container: Container): void {
  for (let slot = 0; slot < container.size; slot++) {
    if (isPlacementCarrier(container.getItem(slot))) container.setItem(slot, undefined);
  }
}
