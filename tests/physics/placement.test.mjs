import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';

const code = buildSync({
  stdin: { resolveDir: process.cwd(), loader: 'ts', contents: [
    "export { PlayerInteractionController } from './src/content/player/Interaction';",
    "export { ContraptionOutlineController } from './src/content/contraption/interaction/OutlineController';",
    "export { PlacementItemStorage, PLACEMENT_CARRIER_ITEM_TYPE_ID } from './src/content/player/PlacementItemStorage';"
  ].join('\n') },
  bundle: true, write: false, platform: 'node', external: ['@minecraft/*'], format: 'cjs', target: 'es2022'
}).outputFiles[0].text;

function signals() {
  return new Proxy({}, { get(bank, key) {
    const listeners = [];
    return bank[key] ??= {
      subscribe: fn => listeners.push(fn),
      fire(event) { for (const fn of listeners) fn(event); }
    };
  } });
}

// Drive the real event subscriptions. Stub only the engine, raycasts and native inventory transfer.
function fixture(mode) {
  const timers = new Map();
  const system = {
    beforeEvents: signals(), currentTick: 10,
    run: fn => system.runTimeout(fn, 1),
    runTimeout(fn, delay) {
      const tick = system.currentTick + delay;
      if (!timers.has(tick)) timers.set(tick, []);
      timers.get(tick).push(fn);
    }
  };
  function advance(count = 1) {
    for (let i = 0; i < count; i++) {
      const tick = ++system.currentTick;
      for (const fn of timers.get(tick) ?? []) fn();
      timers.delete(tick);
    }
  }
  class ItemStack {
    constructor(typeId, amount) { Object.assign(this, { typeId, amount }); }
    setCanPlaceOn(ids) { this.canPlaceOn = ids; }
  }
  const chest = new ItemStack('minecraft:chest', 4);
  const inventory = { size: 1, getItem: () => player.item };
  const player = {
    id: 'p', typeId: 'minecraft:player', isValid: true, isSneaking: true, selectedSlotIndex: 0,
    item: chest, inputInfo: { lastInputModeUsed: mode }, dimension: { id: 'minecraft:overworld' },
    getGameMode: () => 'Survival', getDynamicProperty() {},
    getComponent: key => key === 'minecraft:inventory' ? { container: inventory } : undefined
  };
  const before = signals(), after = signals();
  const server = {
    world: { beforeEvents: before, afterEvents: after, getPlayers: () => [player], getDimension: () => ({ getEntities: () => [] }) }, system, ItemStack,
    InputMode: { Touch: 'Touch', KeyboardAndMouse: 'KeyboardAndMouse', Gamepad: 'Gamepad' },
    InputButton: { Sneak: 'Sneak' }, GameMode: { Spectator: 'Spectator', Adventure: 'Adventure' },
    BlockTypes: { get: id => id === chest.typeId || id === 'minecraft:stone' ? {} : undefined },
    EntitySwingSource: { Attack: 'Attack', Mine: 'Mine', Build: 'Build' }
  };
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => server);
  const { PlayerInteractionController, ContraptionOutlineController, PlacementItemStorage,
    PLACEMENT_CARRIER_ITEM_TYPE_ID } = mod.exports;
  const placed = [], broken = [];
  const state = { target: { contraptionId: 1, blockKey: '0,0,0', face: 'up' } };
  Object.assign(ContraptionOutlineController.prototype, {
    start() {}, tick() {}, clearPlayer() {}, canPrepareChest: () => true,
    captureActionTarget: () => state.target,
    handlePlace: (_, item, target) => placed.push({ item, target }),
    handleBreak: (_, item) => broken.push(item)
  });
  let stored;
  Object.assign(PlacementItemStorage.prototype, {
    swap(p, slot, carrier) { stored = p.item; p.item = carrier; return stored; },
    restore(p) {
      if (!stored) return false;
      p.item = stored;
      stored = undefined;
      return !state.failRestore;
    }
  });
  const input = new PlayerInteractionController({ getExistingDimension() {} });
  input.start();
  advance();
  const prepare = () => input.tick(system.currentTick);
  function interact() {
    const event = { player, block: { getComponent() {} }, itemStack: player.item, cancel: false };
    before.playerInteractWithBlock.fire(event);
    assert.equal(event.cancel, true);
  }
  const swing = (swingSource = 'Build', heldItemStack = player.item) =>
    after.playerSwingStart.fire({ player, swingSource, heldItemStack });
  const prepared = () => player.item.typeId === PLACEMENT_CARRIER_ITEM_TYPE_ID;
  return { player, chest, state, placed, broken, prepare, prepared, interact, swing, advance, after };
}

for (const mode of ['KeyboardAndMouse', 'Gamepad']) {
  for (const first of ['interact', 'swing']) {
    const second = first === 'interact' ? 'swing' : 'interact';
    test(mode + ' pairs ' + first + ' first through tick five, only once', () => {
      for (const gap of [0, 1, 5]) {
        const f = fixture(mode);
        f[first]();
        f.advance(gap);
        f[second]();
        if (second === 'interact') {
          assert.equal(f.placed.length, 0, 'before-event cannot commit');
          f.prepare();
          assert.equal(f.prepared(), false, 'the queued pair owns this click');
        }
        f[second]();
        f.advance(6);
        assert.deepEqual(f.placed, [{ item: f.chest, target: f.state.target }], 'gap ' + gap);
      }
    });
    test(mode + ' discards stale or interrupted ' + first + ' evidence', () => {
      for (const interrupt of [f => f.advance(6), f => f.advance(20), f => f.swing('Mine'),
        f => f.swing('Attack'), f => f.after.playerHotbarSelectedSlotChange.fire({ player: f.player })]) {
        const f = fixture(mode);
        f[first]();
        interrupt(f);
        f[second]();
        f.advance();
        assert.equal(f.placed.length, 0, String(interrupt));
      }
      const f = fixture(mode);
      f[first]();
      f.prepare();
      assert.ok(f.prepared(), 'one signal cannot block a fresh swap');
      f.advance(20);
      assert.ok(f.prepared());
      assert.equal(f.placed.length, 0, 'preparation cannot inherit earlier input');
    });
  }
  test(mode + ' placement requires matching inputs and a live selection', () => {
    for (const change of [{ face: 'north' }, { blockKey: '1,0,0' }, { contraptionId: 2 }]) {
      const f = fixture(mode);
      f.interact();
      f.state.target = { ...f.state.target, ...change };
      f.swing();
      f.advance();
      assert.equal(f.placed.length, 0);
    }
    for (const change of [p => p.selectedSlotIndex++, p => p.item = { typeId: 'minecraft:stone' },
      p => p.getGameMode = () => 'Spectator']) {
      const f = fixture(mode);
      f.swing();
      f.interact();
      change(f.player);
      f.advance();
      assert.equal(f.placed.length, 0);
    }
  });
  test(mode + ' ignores unrelated swings before and after the preparation gate', () => {
    for (const wait of [0, 20]) {
      const f = fixture(mode);
      f.prepare();
      f.advance(wait);
      if (!wait) f.swing();
      for (const source of ['Interact', 'None', 'UseItem', 'Event', 'DropItem', 'ThrowItem']) f.swing(source);
      assert.ok(f.prepared());
      assert.equal(f.placed.length, 0);
      if (wait) f.swing();
      f.advance();
      assert.equal(f.player.item, f.chest);
      assert.deepEqual(f.placed, [{ item: f.chest, target: f.state.target }]);
    }
  });
  test(mode + ' mining and failed restoration interrupt buffered placement', () => {
    for (const source of ['Mine', 'Attack']) {
      const f = fixture(mode);
      f.prepare();
      f.swing();
      f.swing(source);
      f.advance();
      assert.deepEqual(f.broken, [f.chest]);
      assert.equal(f.placed.length, 0);
    }
    const f = fixture(mode);
    f.prepare();
    f.state.failRestore = true;
    f.swing();
    f.advance();
    assert.equal(f.placed.length, 0);
  });
}

test('touch still places from native interaction alone, without swapping', () => {
  const f = fixture('Touch');
  f.prepare();
  assert.equal(f.prepared(), false);
  f.interact();
  f.advance();
  assert.deepEqual(f.placed, [{ item: f.chest, target: f.state.target }]);
});
