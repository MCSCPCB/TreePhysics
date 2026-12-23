import {
  BlockTypes,
  EntitySwingSource,
  GameMode,
  InputButton,
  InputMode,
  system,
  world,
  type Entity,
  type EntityInventoryComponent,
  ItemStack,
  type ItemUseBeforeEvent,
  type Player,
  type PlayerSwingStartAfterEvent,
  type Vector3
} from "@minecraft/server";
import {
  type PhysicsContraption,
  type PhysicsContraptionBlock,
  type PhysicsDimension,
  type PhysicsWorld
} from "@src/Physics";
import { acceptsTreeItem, treeItemAction } from "@src/content/tree/contraption/BlockInteraction";
import {
  getTreePhysicsPerformanceLevel,
  TREE_PHYSICS_PERFORMANCE_LOW
} from "@src/config/Settings";
import {
  ContraptionOutlineController,
  INTERACTION_REACH,
  BLOCK_CRACK_ENTITY_TYPE_ID,
  BLOCK_OUTLINE_ENTITY_TYPE_ID,
  rayTouchesChanges,
  worldBlockPrecedes,
  type ContraptionBlockBreakHandler,
  type ContraptionBlockMiningEffectHandler,
  type ContraptionBlockPlaceHandler,
  type ContraptionBlockPlacementEffectHandler,
  type ContraptionOutlineActionTarget,
  type ContraptionRaycastResult
} from "@src/content/contraption/interaction/OutlineController";
import { PlacementItemStorage, PLACEMENT_CARRIER_ITEM_TYPE_ID, isPlacementCarrier } from "./PlacementItemStorage";
import { ActivePlayerRegistry } from "@src/service/ActivePlayerRegistry";
import {
  normalizeFinite as normalize,
  vectorsEqual
} from "@src/utils/Vector3Math";
import {
  computeAngularDampingTorque,
  computeDragDistance,
  computeDragForce,
  computeStableAngularDampingTorque,
  computeStableDragForce,
  distance,
  DRAG_ANGULAR_DAMPING,
  DRAG_DAMPING,
  DRAG_MAX_FORCE_PER_AXIS,
  DRAG_STIFFNESS,
  DRAG_VALIDATION_REACH,
  getEffectiveInertiaByWorldAxis,
  getEffectiveMassByWorldAxis,
  isDragConstraintAtRest,
  isNegligibleVector,
  resolveDragItemUseAction
} from "@src/content/player/Drag";
import {
  applySableDownwardPunchMultiplier,
  computeTreePunchStrength,
  getContraptionUprightness,
  isPunchCooldownReady
} from "@src/content/player/Punch";
// Break/place gestures can emit the same action from adjacent ticks (native
// event plus deferred swing); treat a same-target repeat inside this window as
// one action.
const PLACE_ACTION_DEDUP_WINDOW_TICKS = 1;
// Only unprepared interaction/Build signals expire, never a prepared carrier.
const PLACE_SIGNAL_PAIR_WINDOW_TICKS = 5;
const DRAG_ITEM_TYPE_IDS = new Set(["minecraft:slime_ball", "minecraft:honey_bottle"]);

interface DragSession {
  contraption: PhysicsContraption;
  dimensionId: string;
  grabDistance: number;
  itemTypeId: string;
  lastSampleTick: number;
  localGrabPoint: Vector3;
  grabbedBlock: PhysicsContraptionBlock;
  player: Player;
  slot: number;
  targetPoint?: Vector3;
}

interface ContraptionRaycastCache {
  readonly contraptionRevision: number;
  readonly dimensionId: string;
  readonly direction: Vector3;
  /** Interaction rays traverse passable foliage; drag and punch rays do not. */
  readonly ignorePassableBlocks: boolean;
  readonly maximumDistance: number;
  readonly origin: Vector3;
  readonly result: ContraptionRaycastResult | undefined;
  occlusionTick: number;
  occluded: boolean;
}

interface PendingPlaceAction {
  readonly itemTypeId: string;
  readonly originTick: number;
  readonly player: Player;
  readonly slot: number;
  readonly target: ContraptionOutlineActionTarget;
}

function placeActionsMatch(first: PendingPlaceAction | undefined, second: PendingPlaceAction | undefined): boolean {
  return first !== undefined && second !== undefined
    && Math.abs(first.originTick - second.originTick) <= PLACE_SIGNAL_PAIR_WINDOW_TICKS
    && first.slot === second.slot && first.itemTypeId === second.itemTypeId
    && first.target.contraptionId === second.target.contraptionId
    && first.target.blockKey === second.target.blockKey && first.target.face === second.target.face;
}

interface PendingTouchBreakAction {
  readonly itemTypeId?: string;
  readonly slot: number;
  readonly target: ContraptionOutlineActionTarget;
}

interface CompletedPlaceAction {
  readonly signature: string;
  readonly tick: number;
}

export type ContraptionEditAction = "break" | "place";

export interface ContraptionBlockInteractionHandler {
  canInteract(contraption: PhysicsContraption, block: PhysicsContraptionBlock): boolean;
  interact(player: Player, contraption: PhysicsContraption, block: PhysicsContraptionBlock): boolean;
  setNativeInteractionGuard?(guard: (
    player: Player, contraption: PhysicsContraption, block: PhysicsContraptionBlock
  ) => boolean): void;
  handleContraptionReplacement?(
    source: PhysicsContraption,
    replacements: readonly PhysicsContraption[]
  ): void;
  /** When false, every syncTarget call would be a no-op and may be skipped. */
  hasSyncTargets?(dimensionId?: string): boolean;
  releasePlayer?(playerId: string): void;
  syncTarget?(
    player: Player,
    contraption: PhysicsContraption | undefined,
    block: PhysicsContraptionBlock | undefined
  ): void;
  tick?(currentTick: number): void;
}

export class PlayerInteractionController {
  readonly #dimensionSubsteps = new Map<string, () => void>();
  readonly #drags = new Map<string, DragSession>();
  readonly #lastDragToggleTickByPlayer = new Map<string, number>();
  readonly #lastPlaceActionByPlayer = new Map<string, CompletedPlaceAction>();
  readonly #lastPunchTickByPlayer = new Map<string, number>();
  readonly #lastTouchBlockInteractionTickByPlayer = new Map<string, number>();
  readonly #pendingPlaceByPlayer = new Map<string, PendingPlaceAction>();
  readonly #unpairedBuildByPlayer = new Map<string, PendingPlaceAction>();
  readonly #pendingTouchBreakByPlayer = new Map<string, PendingTouchBreakAction>();
  readonly #pendingTreeUse = new Map<string, PhysicsContraptionBlock>();
  readonly #raycastByPlayer = new Map<string, ContraptionRaycastCache>();
  readonly #standingChestGestureTickByPlayer = new Map<string, number>();
  readonly #players = new ActivePlayerRegistry();
  readonly #swaps = new Map<string, {
    player: Player; slot: number; original: ItemStack; ready: boolean;
    build?: { target: ContraptionOutlineActionTarget; tick: number };
  }>();
  readonly #placementItems = new PlacementItemStorage(this.#players, id => {
    this.#swaps.delete(id);
    this.#clearPlaceSignals(id);
  });
  readonly #physicsWorld: PhysicsWorld;
  readonly #outlines: ContraptionOutlineController;
  #interactionHandler?: ContraptionBlockInteractionHandler;
  useTreeItem?: (player: Player, contraption: PhysicsContraption, block: PhysicsContraptionBlock) => void;
  #started = false;

  constructor(physicsWorld: PhysicsWorld) {
    this.#physicsWorld = physicsWorld;
    this.#outlines = new ContraptionOutlineController(physicsWorld, this.#players);
    this.#outlines.resolvePlacementItem = player => this.#swaps.get(player.id)?.original;
  }

  invalidateRays(dimensionId: string, cells: readonly Vector3[]): void {
    this.#outlines.invalidateRays(dimensionId, cells);
    for (const cached of this.#raycastByPlayer.values()) {
      if (cached.dimensionId === dimensionId && cached.result && rayTouchesChanges(cached.result, cells)) {
        cached.occlusionTick = -Infinity;
      }
    }
  }

  tick(currentTick: number, hasLiveContraptions = false): void {
    this.#syncStandingInteractionTargets();
    this.#interactionHandler?.tick?.(currentTick);
    // A tool aimed into open sky may have no native block to click until
    // we prepare the same invisible target that mining already uses.
    if (hasLiveContraptions && currentTick % 2 === 0) {
      for (const player of this.#players.players()) {
        if (player.isSneaking) continue;
        const action = treeItemAction(this.#getSelectedItem(player)?.typeId);
        if (action) this.#outlines.prepareStandingTool(player, block => acceptsTreeItem(action, block));
      }
    }
    this.#outlines.tick(currentTick);
    for (const [id, swap] of this.#swaps) {
      if (!swap.player.isValid) this.#swaps.delete(id);
      else if (!this.#players.hasSneakingPlayer(id)) this.#placementItems.recover(swap.player);
    }
    for (const player of this.#players.sneakingPlayers()) this.#prepareChest(player);
  }

  #prepareChest(player: Player): void {
    const swap = this.#swaps.get(player.id);
    const selected = this.#getSelectedItem(player);
    const item = swap?.original ?? selected;
    if (!item || player.inputInfo.lastInputModeUsed === InputMode.Touch
      || (swap && (!isPlacementCarrier(selected) || player.selectedSlotIndex !== swap.slot))
      || !this.#outlines.canPrepareChest(player, item)) {
      if (swap) this.#placementItems.recover(player);
      return;
    }
    // A complete fallback pair may already be waiting for the writable phase.
    if (swap || placeActionsMatch(
      this.#pendingPlaceByPlayer.get(player.id), this.#unpairedBuildByPlayer.get(player.id)
    )) return;
    const proxy = new ItemStack(PLACEMENT_CARRIER_ITEM_TYPE_ID, item.amount);
    proxy.nameTag = item.nameTag;
    if (player.getGameMode() === GameMode.Adventure) proxy.setCanPlaceOn(["treephysics:interaction_target"]);
    const slot = player.selectedSlotIndex;
    const original = this.#placementItems.swap(player, slot, proxy);
    if (!original) return;
    // A lone signal from before the exchange cannot authorize the new carrier.
    this.#clearPlaceSignals(player.id);
    const prepared = { player, slot, original, ready: false };
    this.#swaps.set(player.id, prepared);
    // Build may precede the inventory notification. Keep custody until it is
    // authorized or the player stops aiming. No five-tick auto-restore.
    system.runTimeout(() => {
      if (this.#swaps.get(player.id) !== prepared) return;
      prepared.ready = true;
      this.#finishPreparedBuild(player);
    }, 1);
  }

  #finishPreparedBuild(player: Player): void {
    const swap = this.#swaps.get(player.id);
    if (!swap?.ready || !swap.build || !player.isValid) return;
    const { build, slot } = swap;
    if (!this.#canInteract(player) || !player.isSneaking || player.inputInfo.lastInputModeUsed === InputMode.Touch
      || player.selectedSlotIndex !== slot || !isPlacementCarrier(this.#getSelectedItem(player))) {
      this.#placementItems.recover(player);
      return;
    }
    const restored = this.#placementItems.restore(player);
    if (!this.#swaps.delete(player.id) || !restored) return;
    const selected = this.#getSelectedItem(player);
    if (selected?.typeId === "minecraft:chest") this.#performPlaceAction(player, selected, build.target, build.tick);
  }

  handleVisualEntityLoad(entity: Entity): void {
    this.#outlines.handleEntityLoad(entity);
  }

  isDraggingContraption(playerId: string, contraption: PhysicsContraption): boolean {
    const drag = this.#drags.get(playerId);
    return drag?.contraption === contraption
      && contraption.getBlockAtLocalLocation(drag.grabbedBlock.localLocation) === drag.grabbedBlock;
  }

  setContraptionBreakHandler(handler: ContraptionBlockBreakHandler): void {
    this.#outlines.setBreakHandler(handler);
  }

  setContraptionMiningEffectHandler(handler: ContraptionBlockMiningEffectHandler): void {
    this.#outlines.setMiningEffectHandler(handler);
  }

  setContraptionPlaceHandler(handler: ContraptionBlockPlaceHandler): void {
    this.#outlines.setPlaceHandler(handler);
  }

  setContraptionPlacementEffectHandler(
    handler: ContraptionBlockPlacementEffectHandler
  ): void {
    this.#outlines.setPlacementEffectHandler(handler);
  }

  setContraptionInteractHandler(handler: ContraptionBlockInteractionHandler): void {
    this.#interactionHandler = handler;
    handler.setNativeInteractionGuard?.((player, contraption, block) => {
      if (!this.#canInteract(player) || player.isSneaking) return false;
      const itemStack = this.#getSelectedItem(player);
      if (itemStack && DRAG_ITEM_TYPE_IDS.has(itemStack.typeId)) {
        // Some devices send both events for one click. Share the same toggle gate.
        this.#handleItemUse({ source: player, itemStack, cancel: false });
        return false;
      }
      const target = this.#findStandingInteractionTarget(player);
      if (target?.contraption !== contraption || target.hit.block !== block) return false;
      this.#claimStandingChestGesture(player);
      return true;
    });
    this.#outlines.setInteractionTargetSuppressor(
      (contraption, block) => handler.canInteract(contraption, block)
    );
  }

  handleContraptionReplacement(
    source: PhysicsContraption,
    replacements: readonly PhysicsContraption[]
  ): void {
    for (const [id, drag] of this.#drags) {
      if (drag.contraption !== source) continue;
      // A face coordinate can be exactly half a cell away. Only the original
      // grid entry distinguishes removal followed by placement at the same cell.
      const cell = drag.grabbedBlock.localLocation;
      const child = source.getBlockAtLocalLocation(cell) === drag.grabbedBlock
        ? replacements.find(candidate => candidate.getBlockAtLocalLocation(cell)) : undefined;
      const block = child?.getBlockAtLocalLocation(cell);
      if (!child || !block || block.typeId !== drag.grabbedBlock.typeId) {
        this.#stopDrag(id);
        continue;
      }
      drag.contraption = child;
      drag.grabbedBlock = block;
      drag.lastSampleTick = -1;
      child.body.wakeUp();
    }
    this.#interactionHandler?.handleContraptionReplacement?.(source, replacements);
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#players.start();
    this.#placementItems.start();
    this.#outlines.start();
    world.beforeEvents.itemUse.subscribe(event => this.#handleItemUse(event));
    world.afterEvents.itemStartUse.subscribe(event => {
      const { itemStack, source } = event;
      if (source.inputInfo.lastInputModeUsed !== InputMode.Touch) return;
      const pending = this.#pendingTouchBreakByPlayer.get(source.id);
      if (
        pending
        && pending.slot === source.selectedSlotIndex
        && pending.itemTypeId === itemStack.typeId
      ) this.#pendingTouchBreakByPlayer.delete(source.id);
    });
    world.beforeEvents.playerBreakBlock.subscribe(event => {
      if (this.#outlines.isManagedInteractionTarget(event.dimension, event.block)) {
        event.cancel = true;
        return;
      }
      if (this.#outlines.captureActionTarget(event.player)) {
        event.cancel = true;
      }
    });
    world.beforeEvents.playerInteractWithBlock.subscribe(event => {
      const { itemStack, player } = event;
      if (isPlacementCarrier(itemStack) || this.#swaps.has(player.id)) {
        event.cancel = true;
        return;
      }
      if (this.#queueTreeItemUse(player, itemStack?.typeId)) {
        event.cancel = true;
        return;
      }
      const heldItemIsBlock = itemStack !== undefined
        && BlockTypes.get(itemStack.typeId) !== undefined;
      if (
        heldItemIsBlock
        && player.inputInfo.lastInputModeUsed === InputMode.KeyboardAndMouse
        && !player.isSneaking
        && this.#canInteract(player)
        && (
          this.#ownsStandingChestGesture(player)
          || this.#findStandingInteractionTarget(player) !== undefined
        )
      ) {
        event.cancel = true;
        this.#claimStandingChestGesture(player);
        return;
      }
      const target = this.#outlines.captureActionTarget(player);
      if (!target) return;
      if (heldItemIsBlock) event.cancel = true;
      if (player.inputInfo.lastInputModeUsed === InputMode.Touch) {
        // Every native block interaction is definitive non-mining evidence on
        // touch. Bedrock may mark rapid follow-up taps as repeated interaction
        // events, so retain the evidence even when isFirstEvent is false.
        this.#lastTouchBlockInteractionTickByPlayer.set(player.id, system.currentTick);
        this.#pendingTouchBreakByPlayer.delete(player.id);
      }
      if (!heldItemIsBlock || !itemStack) return;
      this.#queuePlaceAction(player, itemStack, target);
    });
    world.beforeEvents.entityHurt.subscribe(event => {
      if (this.#isContraptionVisualEntity(event.hurtEntity)) event.cancel = true;
    });
    world.afterEvents.playerSwingStart.subscribe(event => this.#handleSwing(event));
    world.afterEvents.playerHotbarSelectedSlotChange.subscribe(event => {
      this.#placementItems.recoverIfPending(event.player);
      this.#stopDrag(event.player.id);
      this.#clearEditActionState(event.player.id);
    });
    world.afterEvents.playerDimensionChange.subscribe(event => {
      this.#placementItems.recover(event.player);
      this.#stopDrag(event.player.id);
      this.#raycastByPlayer.delete(event.player.id);
      this.#releasePlayerInteractionSession(event.player.id);
      this.#clearEditActionState(event.player.id);
      this.#outlines.clearPlayer(event.player.id, true);
    });
    world.afterEvents.playerButtonInput.subscribe(event => {
      if (event.button !== InputButton.Sneak || !event.player.isSneaking) return;
      this.#interactionHandler?.syncTarget?.(event.player, undefined, undefined);
      this.#outlines.markInteractionTargetDirty(event.player.id);
    }, { buttons: [InputButton.Sneak] });
    world.afterEvents.playerSpawn.subscribe(event => {
      this.#placementItems.recover(event.player);
      this.#stopDrag(event.player.id);
      this.#raycastByPlayer.delete(event.player.id);
      this.#lastDragToggleTickByPlayer.delete(event.player.id);
      this.#lastPunchTickByPlayer.delete(event.player.id);
      this.#releasePlayerInteractionSession(event.player.id);
      this.#clearEditActionState(event.player.id);
      this.#outlines.clearPlayer(event.player.id, true);
    });
    world.afterEvents.entityDie.subscribe(event => {
      if (event.deadEntity.typeId !== "minecraft:player") return;
      this.#placementItems.handleDeath(event.deadEntity as Player);
      this.#stopDrag(event.deadEntity.id);
      this.#raycastByPlayer.delete(event.deadEntity.id);
      this.#lastDragToggleTickByPlayer.delete(event.deadEntity.id);
      this.#lastPunchTickByPlayer.delete(event.deadEntity.id);
      this.#releasePlayerInteractionSession(event.deadEntity.id);
      this.#clearEditActionState(event.deadEntity.id);
      this.#outlines.clearPlayer(event.deadEntity.id, true);
    });
    world.beforeEvents.playerLeave.subscribe(event => {
      const playerId = event.player.id;
      this.#swaps.delete(playerId);
      const leaving = event.player;
      system.run(() => this.#placementItems.releasePlayer(leaving));
      this.#stopDrag(playerId);
      this.#raycastByPlayer.delete(playerId);
      this.#lastDragToggleTickByPlayer.delete(playerId);
      this.#lastPunchTickByPlayer.delete(playerId);
      this.#clearEditActionState(playerId);
      system.run(() => {
        this.#releasePlayerInteractionSession(playerId);
        this.#outlines.clearPlayer(playerId, true);
      });
    });
  }

  // Depending on the device, using a tool can produce just a native block
  // interaction, just an item use, or both before the next writable tick.
  #queueTreeItemUse(player: Player, item?: string): boolean {
    const action = treeItemAction(item);
    if (!action || player.isSneaking || !this.#canInteract(player)) return false;
    // Hanging propagules are passable. Keep the original solid ray for nest tools.
    const raycast = () => action === "grow" || action === "strip"
      ? this.#outlines.captureToolTarget(player)
      : this.#raycastPlayerAssemblies(player, INTERACTION_REACH, true);
    const target = raycast();
    if (!target || !acceptsTreeItem(action, target.hit.block)) return false;
    const id = player.id;
    if (player.inputInfo.lastInputModeUsed === InputMode.Touch) {
      this.#lastTouchBlockInteractionTickByPlayer.set(id, system.currentTick);
    }
    this.#pendingTouchBreakByPlayer.delete(id);
    if (this.#pendingTreeUse.has(id)) return true;
    this.#pendingTreeUse.set(id, target.hit.block);
    const slot = player.selectedSlotIndex;
    system.run(() => {
      if (this.#pendingTreeUse.get(id) !== target.hit.block) return;
      this.#pendingTreeUse.delete(id);
      if (!this.#canInteract(player) || player.isSneaking || slot !== player.selectedSlotIndex
        || this.#getSelectedItem(player)?.typeId !== item) return;
      const current = raycast();
      if (current?.contraption === target.contraption && current.hit.block === target.hit.block) {
        this.useTreeItem?.(player, current.contraption, current.hit.block);
      }
    });
    return true;
  }

  #handleItemUse(event: Pick<ItemUseBeforeEvent, "source" | "itemStack" | "cancel">): void {
    const player = event.source;
    const isDragItem = DRAG_ITEM_TYPE_IDS.has(event.itemStack.typeId);
    if (this.#queueTreeItemUse(player, event.itemStack.typeId)) {
      event.cancel = true;
      return;
    }
    if (
      !isDragItem
      && !player.isSneaking
      && this.#canInteract(player)
      && this.#tryPlayerStandingInteraction(player)
    ) {
      this.#claimStandingChestGesture(player);
      return;
    }
    if (this.#lastDragToggleTickByPlayer.get(player.id) === system.currentTick) {
      event.cancel = true;
      return;
    }
    const current = this.#drags.get(player.id);
    if (resolveDragItemUseAction(current !== undefined, false) === "release") {
      event.cancel = true;
      this.#lastDragToggleTickByPlayer.set(player.id, system.currentTick);
      this.#stopDrag(player.id);
      return;
    }
    if (!this.#canInteract(player)) return;
    // A missed grab must leave the honey bottle available for drinking.
    if (!player.isSneaking && isDragItem) {
      const dragTarget = this.#raycastPlayerAssemblies(player, INTERACTION_REACH);
      if (
        resolveDragItemUseAction(false, dragTarget !== undefined) !== "acquire"
        || !dragTarget
      ) return;
      event.cancel = true;
      this.#lastDragToggleTickByPlayer.set(player.id, system.currentTick);
      const drag: DragSession = {
        contraption: dragTarget.contraption,
        dimensionId: player.dimension.id,
        grabDistance: computeDragDistance(dragTarget.hit.distance),
        itemTypeId: event.itemStack.typeId,
        lastSampleTick: -1,
        localGrabPoint: { ...dragTarget.hit.localLocation },
        grabbedBlock: dragTarget.hit.block,
        player,
        slot: player.selectedSlotIndex
      };
      this.#drags.set(player.id, drag);
      this.#ensureDimensionSubstep(dragTarget.contraption.body.dimension);
      dragTarget.contraption.body.wakeUp();
      return;
    }
    const inputMode = player.inputInfo.lastInputModeUsed;
    if (shouldPrioritizeFoodUse(player, event.itemStack, inputMode === InputMode.Touch)) return;
    const target = this.#outlines.captureActionTarget(player);
    if (!target) return;
    if (inputMode === InputMode.Touch) {
      if (
        this.#pendingPlaceByPlayer.has(player.id)
        || this.#shouldSuppressTouchBreak(
          player.id,
          system.currentTick,
          system.currentTick
        )
      ) {
        event.cancel = true;
        return;
      }
      // Let the engine reveal sustained vanilla use through itemStartUse.
      // The deferred break remains pending only for a plain touch hold.
      this.#queueTouchBreakAction(player, event.itemStack, target);
      return;
    }
    // Non-touch placement uses Build, never itemUse.
  }

  #handleSwing(event: PlayerSwingStartAfterEvent): void {
    const { player, swingSource } = event;
    if (!this.#canInteract(player)) return;
    const touch = player.inputInfo.lastInputModeUsed === InputMode.Touch;
    const mining = swingSource === EntitySwingSource.Attack || swingSource === EntitySwingSource.Mine;
    // Generic/use/drop swings do not move inventory. Actual moves interrupt
    // custody through PlacementItemStorage's native inventory listeners.
    if (!touch && !mining && swingSource !== EntitySwingSource.Build) return;
    const swap = this.#swaps.get(player.id);
    if (!touch && swingSource === EntitySwingSource.Build) {
      const previous = !swap && isPlacementCarrier(event.heldItemStack)
        ? this.#pendingPlaceByPlayer.get(player.id) ?? this.#unpairedBuildByPlayer.get(player.id)
        : undefined;
      const slot = player.selectedSlotIndex;
      if ((swap && swap.slot !== slot) || (previous && previous.slot !== slot)) return;
      const itemTypeId = swap?.original.typeId ?? previous?.itemTypeId
        ?? (event.heldItemStack ?? this.#getSelectedItem(player))?.typeId;
      if (itemTypeId !== "minecraft:chest") return;
      const target = this.#outlines.captureActionTarget(player);
      if (!target) return;
      if (swap) {
        // Capture the real Build once, even during the one-tick preparation gate.
        swap.build = { target, tick: system.currentTick };
        this.#finishPreparedBuild(player);
      } else {
        this.#recordPlaceSignal({ itemTypeId, originTick: system.currentTick, player, slot, target }, true);
        this.#tryPairedPlace(player);
      }
      return;
    }
    if (mining) {
      this.#unpairedBuildByPlayer.delete(player.id);
      if (!touch) this.#pendingPlaceByPlayer.delete(player.id);
    }
    if (!swap && isPlacementCarrier(event.heldItemStack)) return;
    if (swap) {
      const restored = this.#placementItems.restore(player);
      if (!this.#swaps.delete(player.id) || !restored) return;
    }
    const itemStack = swap ? this.#getSelectedItem(player) : event.heldItemStack ?? this.#getSelectedItem(player);
    if (
      !player.isSneaking
      && (!itemStack || DRAG_ITEM_TYPE_IDS.has(itemStack.typeId))
    ) {
      if (
        !itemStack
        && (swingSource === EntitySwingSource.Attack || swingSource === EntitySwingSource.Mine)
      ) {
        this.#applyAttackImpulse(player);
      }
      return;
    }
    this.#stopDrag(player.id);
    const pending = this.#pendingPlaceByPlayer.get(player.id);
    const pendingTouchBreak = this.#pendingTouchBreakByPlayer.get(player.id);
    const editAction = resolveContraptionEditAction(
      swingSource,
      pending !== undefined,
      player.inputInfo.lastInputModeUsed,
      pendingTouchBreak !== undefined,
      itemStack !== undefined && BlockTypes.get(itemStack.typeId) !== undefined
    );
    if (editAction === "break") {
      if (
        player.inputInfo.lastInputModeUsed === InputMode.Touch
        && swingSource === EntitySwingSource.Mine
        && pendingTouchBreak === undefined
      ) {
        const target = this.#outlines.captureActionTarget(player);
        if (!target) {
          this.#outlines.handleBreak(player, itemStack, target);
          return;
        }
        // A tap may report Mine on either side of its native block interaction.
        // Resolve it next tick so the interaction can cancel the pending action.
        this.#queueTouchBreakAction(player, itemStack, target);
        return;
      }
      if (pending) this.#pendingPlaceByPlayer.delete(player.id);
      if (pendingTouchBreak) this.#pendingTouchBreakByPlayer.delete(player.id);
      if (
        pendingTouchBreak
        && (
          pendingTouchBreak.slot !== player.selectedSlotIndex
          || pendingTouchBreak.itemTypeId !== itemStack?.typeId
        )
      ) return;
      const target = pendingTouchBreak?.target ?? this.#outlines.captureActionTarget(player);
      if (!target) {
        this.#outlines.handleBreak(player, itemStack, target);
        return;
      }
      this.#performBreakAction(player, itemStack, target);
      return;
    }
    if (editAction !== "place") return;

    if (pending) this.#pendingPlaceByPlayer.delete(player.id);
    if (pendingTouchBreak) this.#pendingTouchBreakByPlayer.delete(player.id);
    if (!itemStack || !BlockTypes.get(itemStack.typeId)) return;
    if (
      pending
      && (pending.slot !== player.selectedSlotIndex || pending.itemTypeId !== itemStack.typeId)
    ) return;
    const target = pending?.target ?? this.#outlines.captureActionTarget(player);
    if (!target) {
      this.#outlines.handlePlace(player, itemStack);
      return;
    }
    this.#performPlaceAction(
      player,
      itemStack,
      target,
      pending?.originTick ?? system.currentTick
    );
  }

  /** Touch itemUse marks a hold gesture; its deferred action can be superseded by the swing. */
  #queueTouchBreakAction(
    player: Player,
    itemStack: ItemStack | undefined,
    target: ContraptionOutlineActionTarget
  ): void {
    const originTick = system.currentTick;
    if (this.#shouldSuppressTouchBreak(
      player.id,
      originTick,
      originTick
    )) return;
    const pending: PendingTouchBreakAction = {
      itemTypeId: itemStack?.typeId,
      slot: player.selectedSlotIndex,
      target
    };
    this.#pendingTouchBreakByPlayer.set(player.id, pending);
    system.run(() => {
      if (this.#pendingTouchBreakByPlayer.get(player.id) !== pending) return;
      this.#pendingTouchBreakByPlayer.delete(player.id);
      if (this.#shouldSuppressTouchBreak(
        player.id,
        originTick,
        system.currentTick
      )) return;
      const selected = this.#getSelectedItem(player);
      if (
        player.selectedSlotIndex !== pending.slot
        || selected?.typeId !== pending.itemTypeId
      ) return;
      this.#performBreakAction(player, selected, pending.target);
    });
  }

  #performBreakAction(
    player: Player,
    itemStack: ItemStack | undefined,
    target: ContraptionOutlineActionTarget
  ): void {
    this.#outlines.handleBreak(player, itemStack, target);
  }

  #shouldSuppressTouchBreak(
    playerId: string,
    breakOriginTick: number,
    observationTick: number
  ): boolean {
    return shouldSuppressTouchBreak(
      this.#lastTouchBlockInteractionTickByPlayer.get(playerId),
      breakOriginTick,
      observationTick
    );
  }

  /** Touch placement resolves on the next tick; other input modes wait for Build. */
  #queuePlaceAction(
    player: Player,
    itemStack: ItemStack,
    target: ContraptionOutlineActionTarget
  ): void {
    const pending: PendingPlaceAction = {
      itemTypeId: itemStack.typeId,
      originTick: system.currentTick,
      player,
      slot: player.selectedSlotIndex,
      target
    };
    if (player.inputInfo.lastInputModeUsed !== InputMode.Touch) {
      if (itemStack.typeId === "minecraft:chest") this.#recordPlaceSignal(pending, false);
      return;
    }
    this.#pendingPlaceByPlayer.set(player.id, pending);
    system.run(() => {
      if (this.#pendingPlaceByPlayer.get(player.id) !== pending) return;
      this.#pendingPlaceByPlayer.delete(player.id);
      const selected = this.#getSelectedItem(player);
      if (
        player.selectedSlotIndex !== pending.slot
        || selected?.typeId !== pending.itemTypeId
      ) return;
      this.#performPlaceAction(player, selected, pending.target, pending.originTick);
    });
  }

  #recordPlaceSignal(action: PendingPlaceAction, isBuild: boolean): void {
    const { player } = action;
    const id = player.id;
    const signals = isBuild ? this.#unpairedBuildByPlayer : this.#pendingPlaceByPlayer;
    const other = isBuild ? this.#pendingPlaceByPlayer : this.#unpairedBuildByPlayer;
    const previous = signals.get(id);
    if (placeActionsMatch(previous, other.get(id)) && placeActionsMatch(previous, action)) return;
    signals.set(id, action);
    if (!isBuild) {
      // The interaction arrives in a read-only before-event. Build may already
      // be present, or may commit the pair before this callback runs.
      system.run(() => {
        if (signals.get(id) === action) this.#tryPairedPlace(player);
      });
    }
    system.runTimeout(() => {
      if (signals.get(id) === action && !placeActionsMatch(action, other.get(id))) signals.delete(id);
    }, PLACE_SIGNAL_PAIR_WINDOW_TICKS + 1);
  }

  #tryPairedPlace(player: Player): void {
    const id = player.id;
    const pending = this.#pendingPlaceByPlayer.get(id);
    if (!pending || !placeActionsMatch(pending, this.#unpairedBuildByPlayer.get(id))) return;
    this.#clearPlaceSignals(id);
    if (!this.#canInteract(player) || player.inputInfo.lastInputModeUsed === InputMode.Touch
      || player.selectedSlotIndex !== pending.slot) return;
    const selected = this.#getSelectedItem(player);
    if (selected?.typeId !== pending.itemTypeId) return;
    this.#stopDrag(id);
    this.#pendingTouchBreakByPlayer.delete(id);
    this.#performPlaceAction(player, selected, pending.target, pending.originTick);
  }

  #clearPlaceSignals(playerId: string): void {
    this.#pendingPlaceByPlayer.delete(playerId);
    this.#unpairedBuildByPlayer.delete(playerId);
  }

  #performPlaceAction(
    player: Player,
    itemStack: ItemStack,
    target: ContraptionOutlineActionTarget,
    originTick: number
  ): void {
    if (!this.#claimPlaceAction(player.id, target, originTick)) return;
    this.#outlines.handlePlace(player, itemStack, target);
  }

  #claimPlaceAction(
    playerId: string,
    target: ContraptionOutlineActionTarget,
    tick: number
  ): boolean {
    const signature = `${target.contraptionId}:${target.blockKey}:${target.face}`;
    const previous = this.#lastPlaceActionByPlayer.get(playerId);
    if (
      previous?.signature === signature
      && Math.abs(tick - previous.tick) <= PLACE_ACTION_DEDUP_WINDOW_TICKS
    ) return false;
    this.#lastPlaceActionByPlayer.set(playerId, { signature, tick });
    return true;
  }

  #clearEditActionState(playerId: string): void {
    this.#clearPlaceSignals(playerId);
    this.#pendingTreeUse.delete(playerId);
    this.#pendingTouchBreakByPlayer.delete(playerId);
    this.#lastPlaceActionByPlayer.delete(playerId);
    this.#lastTouchBlockInteractionTickByPlayer.delete(playerId);
    this.#standingChestGestureTickByPlayer.delete(playerId);
  }

  #isContraptionVisualEntity(entity: Entity): boolean {
    if (entity.typeId === BLOCK_OUTLINE_ENTITY_TYPE_ID
      || entity.typeId === BLOCK_CRACK_ENTITY_TYPE_ID) return true;
    return this.#physicsWorld
      .getExistingDimension(entity.dimension)
      ?.getContraptionByVisualEntityId(entity.id) !== undefined;
  }

  #tickDrag(drag: DragSession): boolean {
    if (drag.lastSampleTick !== system.currentTick) {
      drag.lastSampleTick = system.currentTick;
      drag.targetPoint = this.#sampleDragTarget(drag);
    }
    const targetPoint = drag.targetPoint;
    if (!targetPoint) return false;
    const grabPoint = drag.contraption.body.localPointToWorld(drag.localGrabPoint);
    if (distance(targetPoint, grabPoint) > DRAG_VALIDATION_REACH) return false;
    const pointVelocity = drag.contraption.body.getVelocityAt(grabPoint);
    const angularVelocity = drag.contraption.body.getAngularVelocity();
    if (isDragConstraintAtRest({
      angularVelocity,
      grabPoint,
      pointVelocity,
      targetPoint
    })) return true;

    let force: Vector3;
    let torque: Vector3;
    if (getTreePhysicsPerformanceLevel() === TREE_PHYSICS_PERFORMANCE_LOW) {
      const timeStep = drag.contraption.body.dimension.fixedTimeStep;
      force = computeStableDragForce({
        damping: DRAG_DAMPING,
        effectiveMass: getEffectiveMassByWorldAxis(drag.contraption.body, grabPoint),
        grabPoint,
        maxForcePerAxis: DRAG_MAX_FORCE_PER_AXIS,
        pointVelocity,
        stiffness: DRAG_STIFFNESS,
        targetPoint,
        timeStep
      });
      torque = computeStableAngularDampingTorque({
        angularVelocity,
        damping: DRAG_ANGULAR_DAMPING,
        effectiveInertia: getEffectiveInertiaByWorldAxis(drag.contraption.body),
        maxTorquePerAxis: DRAG_MAX_FORCE_PER_AXIS,
        timeStep
      });
    } else {
      force = computeDragForce({
        damping: DRAG_DAMPING,
        grabPoint,
        maxForcePerAxis: DRAG_MAX_FORCE_PER_AXIS,
        pointVelocity,
        stiffness: DRAG_STIFFNESS,
        targetPoint
      });
      torque = computeAngularDampingTorque({
        angularVelocity,
        damping: DRAG_ANGULAR_DAMPING,
        maxTorquePerAxis: DRAG_MAX_FORCE_PER_AXIS
      });
    }
    if (!isNegligibleVector(force)) drag.contraption.body.applyForceAt(grabPoint, force);
    if (!isNegligibleVector(torque)) drag.contraption.body.applyTorque(torque);
    return true;
  }

  #sampleDragTarget(drag: DragSession): Vector3 | undefined {
    const { player } = drag;
    if (
      !drag.contraption.isValid
      || drag.contraption.getBlockAtLocalLocation(drag.grabbedBlock.localLocation) !== drag.grabbedBlock
      || !this.#canInteract(player)
      || player.isSneaking
      || player.dimension.id !== drag.dimensionId
      || player.selectedSlotIndex !== drag.slot
      || this.#getSelectedItem(player)?.typeId !== drag.itemTypeId
    ) return undefined;

    try {
      const origin = player.getHeadLocation();
      const direction = normalize(player.getViewDirection());
      const grabPoint = drag.contraption.body.localPointToWorld(drag.localGrabPoint);
      if (distance(origin, grabPoint) > DRAG_VALIDATION_REACH) return undefined;
      const targetPoint = {
        x: origin.x + direction.x * drag.grabDistance,
        y: origin.y + direction.y * drag.grabDistance,
        z: origin.z + direction.z * drag.grabDistance
      };
      return distance(targetPoint, grabPoint) <= DRAG_VALIDATION_REACH
        ? targetPoint
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Interactable blocks consume the gesture before impulse or dragging. */
  #tryPlayerStandingInteraction(player: Player): boolean {
    const handler = this.#interactionHandler;
    const target = this.#findStandingInteractionTarget(player);
    if (!target || !handler) return false;
    if (!handler.interact(player, target.contraption, target.hit.block)) return false;
    this.#stopDrag(player.id);
    return true;
  }

  #findStandingInteractionTarget(player: Player): ContraptionRaycastResult | undefined {
    const handler = this.#interactionHandler;
    if (handler?.hasSyncTargets && !handler.hasSyncTargets(player.dimension.id)) return undefined;
    // Interaction aims through passable foliage: a chest behind leaves should
    // respond to the same crosshair that the drag gesture resolves to a leaf.
    const target = this.#raycastPlayerAssemblies(player, INTERACTION_REACH, true);
    if (!target || !handler?.canInteract(target.contraption, target.hit.block)) return undefined;
    return target;
  }

  #claimStandingChestGesture(player: Player): void {
    if (
      player.inputInfo.lastInputModeUsed !== InputMode.KeyboardAndMouse
      || player.isSneaking
    ) return;
    this.#standingChestGestureTickByPlayer.set(player.id, system.currentTick);
    // A block interaction can arrive before or after itemUse. In either order,
    // a chest-owned gesture must not leave a placement that a later Build swing
    // could commit.
    this.#clearPlaceSignals(player.id);
  }

  #ownsStandingChestGesture(player: Player): boolean {
    const tick = this.#standingChestGestureTickByPlayer.get(player.id);
    if (tick === system.currentTick) return true;
    if (tick !== undefined) this.#standingChestGestureTickByPlayer.delete(player.id);
    return false;
  }

  /** Keep native container entities ready before a standing player interacts. */
  #syncStandingInteractionTargets(): void {
    const handler = this.#interactionHandler;
    if (!handler?.syncTarget) return;
    // Without any live storage the per-player raycasts below feed only no-op
    // syncTarget calls, so the whole pass can be skipped.
    if (handler.hasSyncTargets && !handler.hasSyncTargets()) return;
    for (const player of this.#players.players()) {
      if (handler.hasSyncTargets && !handler.hasSyncTargets(player.dimension.id)) {
        // A player can carry a preview into a dimension with no storage. Keep
        // the release call while avoiding a raycast that cannot find a target.
        handler.syncTarget(player, undefined, undefined);
        continue;
      }
      if (!this.#canInteract(player) || player.isSneaking) {
        handler.syncTarget(player, undefined, undefined);
        continue;
      }
      const itemStack = this.#getSelectedItem(player);
      if (itemStack && DRAG_ITEM_TYPE_IDS.has(itemStack.typeId)) {
        handler.syncTarget(player, undefined, undefined);
        continue;
      }
      const target = this.#raycastPlayerAssemblies(player, INTERACTION_REACH, true, true);
      if (!target || !handler.canInteract(target.contraption, target.hit.block)) {
        handler.syncTarget(player, undefined, undefined);
        continue;
      }
      handler.syncTarget(player, target.contraption, target.hit.block);
    }
  }

  #releasePlayerInteractionSession(playerId: string): void {
    this.#interactionHandler?.releasePlayer?.(playerId);
  }

  #applyAttackImpulse(player: Player): void {
    if (!this.#canInteract(player)) return;
    const previousTick = this.#lastPunchTickByPlayer.get(player.id);
    if (!isPunchCooldownReady(previousTick, system.currentTick)) {
      return;
    }
    const target = this.#raycastPlayerAssemblies(player, INTERACTION_REACH);
    if (!target) return;

    const direction = applySableDownwardPunchMultiplier(target.direction);
    const effectiveMass = target.contraption.body.getEffectiveMassAt(target.hit.location, direction);
    const magnitude = computeTreePunchStrength(
      effectiveMass,
      getContraptionUprightness(target.contraption)
    );
    if (!Number.isFinite(magnitude) || magnitude <= 0) return;

    this.#lastPunchTickByPlayer.set(player.id, system.currentTick);
    target.contraption.body.applyImpulseAt(target.hit.location, {
      x: direction.x * magnitude,
      y: direction.y * magnitude,
      z: direction.z * magnitude
    });
  }

  #raycastPlayerAssemblies(
    player: Player,
    maximumDistance: number,
    ignorePassableBlocks = false,
    preview = false
  ): ContraptionRaycastResult | undefined {
    const dimension = this.#physicsWorld.getExistingDimension(player.dimension);
    // Without assemblies the ray can never hit; skip the native player reads.
    if (!dimension || !dimension.hasAssemblies()) return undefined;
    let origin: Vector3;
    let direction: Vector3;
    try {
      origin = player.getHeadLocation();
      direction = normalize(player.getViewDirection());
    } catch {
      return undefined;
    }
    const contraptionRevision = dimension.contraptionRaycastRevision;
    const cached = this.#raycastByPlayer.get(player.id);
    if (
      cached?.dimensionId === player.dimension.id
      && cached.contraptionRevision === contraptionRevision
      && cached.maximumDistance === maximumDistance
      && cached.ignorePassableBlocks === ignorePassableBlocks
      && vectorsEqual(cached.origin, origin)
      && vectorsEqual(cached.direction, direction)
    ) {
      if (cached.result && (!preview || system.currentTick - cached.occlusionTick >= 4)) {
        cached.occlusionTick = system.currentTick;
        cached.occluded = worldBlockPrecedes(player, cached.result);
      }
      return cached.occluded ? undefined : cached.result;
    }

    let closest: ContraptionRaycastResult | undefined;
    for (const contraption of dimension.getContraptionRaycastCandidates(
      origin,
      direction,
      maximumDistance
    )) {
      if (!contraption.isValid) continue;
      const hit = contraption.raycast(origin, direction, maximumDistance, { ignorePassableBlocks, displayPose: true });
      if (!hit || (closest && hit.distance >= closest.hit.distance)) continue;
      closest = { contraption, direction, hit, origin };
    }
    const occluded = !!closest && worldBlockPrecedes(player, closest);
    this.#raycastByPlayer.set(player.id, {
      contraptionRevision,
      dimensionId: player.dimension.id,
      direction,
      ignorePassableBlocks,
      maximumDistance,
      origin,
      result: closest,
      occluded,
      occlusionTick: system.currentTick
    });
    return occluded ? undefined : closest;
  }

  #canInteract(player: Player): boolean {
    try {
      return player.isValid && player.getGameMode() !== GameMode.Spectator;
    } catch {
      return false;
    }
  }

  #getSelectedItem(player: Player): ItemStack | undefined {
    try {
      return getInventory(player)?.container.getItem(player.selectedSlotIndex);
    } catch {
      return undefined;
    }
  }

  #stopDrag(playerId: string): void {
    const drag = this.#drags.get(playerId);
    if (!drag) return;
    this.#drags.delete(playerId);
    for (const value of this.#drags.values()) {
      if (value.dimensionId === drag.dimensionId) return;
    }
    this.#dimensionSubsteps.get(drag.dimensionId)?.();
    this.#dimensionSubsteps.delete(drag.dimensionId);
  }

  #ensureDimensionSubstep(dimension: PhysicsDimension): void {
    if (this.#dimensionSubsteps.has(dimension.id)) return;
    const stop = dimension.addBeforeSubstepCallback(() => {
      for (const [playerId, drag] of this.#drags) {
        if (drag.dimensionId !== dimension.id) continue;
        if (!this.#tickDrag(drag)) this.#stopDrag(playerId);
      }
    });
    this.#dimensionSubsteps.set(dimension.id, stop);
  }
}

export function resolveContraptionEditAction(
  swingSource: EntitySwingSource,
  hasPendingPlace: boolean,
  inputMode: InputMode,
  hasTouchItemUse = false,
  heldItemIsBlock = false
): ContraptionEditAction | undefined {
  // On touch, itemUse marks a hold while native block interaction identifies a tap.
  if (inputMode === InputMode.Touch) {
    // A cancellable native block interaction is stronger than every swing or
    // item-use signal emitted by the same gesture.
    if (hasPendingPlace) return "place";
    // A hold is resolved on the next tick so itemStartUse can preserve food
    // and other sustained vanilla item actions before the break is committed.
    if (hasTouchItemUse) return undefined;
    if (swingSource === EntitySwingSource.Mine) return "break";
    return undefined;
  }
  // Unprepared non-touch placement requires both signals, in either order.
  // The controller handles prepared Builds before touch/break arbitration.
  if (hasPendingPlace && swingSource === EntitySwingSource.Build) return "place";
  return swingSource === EntitySwingSource.Attack
    || swingSource === EntitySwingSource.Mine
    ? "break"
    : undefined;
}

/** A touch break signal adjacent to a native block interaction belongs to that interaction. */
export function shouldSuppressTouchBreak(
  touchTapTick: number | undefined,
  breakOriginTick: number,
  observationTick: number
): boolean {
  if (touchTapTick === undefined) return false;
  return touchTapTick >= breakOriginTick - 1
    && touchTapTick <= observationTick;
}

export function canEatFoodNow(
  canAlwaysEat: boolean,
  currentHunger: number,
  maximumHunger: number
): boolean {
  return canAlwaysEat || currentHunger < maximumHunger;
}

/** May throw on an invalid player; the only caller (#getSelectedItem) catches. */
function getInventory(player: Player): EntityInventoryComponent | undefined {
  return player.getComponent("minecraft:inventory") as EntityInventoryComponent | undefined;
}

function shouldPrioritizeFoodUse(
  player: Player,
  itemStack: ItemStack,
  includeVanillaFoodTag = false
): boolean {
  const food = itemStack.getComponent("minecraft:food");
  if (!food && !(includeVanillaFoodTag && itemStack.hasTag("minecraft:is_food"))) return false;
  const hunger = player.getComponent("minecraft:player.hunger");
  if (!hunger) throw new Error(`Player ${player.id} has no hunger component.`);
  return canEatFoodNow(food?.canAlwaysEat ?? false, hunger.currentValue, hunger.effectiveMax);
}
