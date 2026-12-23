import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";

const code = buildSync({
  stdin: { contents: `
    export { PhysicsWorld } from "./src/Physics";
    export * from "./src/content/tree/block/Blocks";
    export * from "./src/content/tree/block/AttachmentSupport";
    export * from "./src/content/tree/block/ContraptionBlock";
    export * from "./src/content/tree/felling/Selection";
    export * from "./src/content/tree/felling/MiningProgress";
    export * from "./src/content/tree/felling/MiningTime";
    export { captureTreeFoliageTint } from "./src/content/tree/foliage/TintSampling";
    export { raycastContraptionGrid } from "./src/physics/contraption/GridRaycast";
    export { ContraptionColliderIndex } from "./src/physics/contraption/ColliderIndex";
    export { CannonKernelRuntime } from "./src/physics/simulation/CannonKernel";
    export { generatePermutationDrops } from "./src/content/tree/contraption/SettlementEffects";
    export * from "./src/render/contraption/fragment/FragmentCodec";
    export * from "./src/render/contraption/fragment/FragmentLayout";
    export * from "./src/render/contraption/fragment/FragmentVisual";
    export * from "./src/render/foliage/TintCodec";
    export * from "./src/render/foliage/ParticleColor";
    export * from "./src/data/BlockPhysicsProperties";
    export * from "./src/data/BlockSound";`,
    loader: "ts", resolveDir: process.cwd() },
  bundle: true, write: false, platform: "node", external: ["@minecraft/*"], format: "cjs"
}).outputFiles[0].text;
const module = {};
const loot = [];
const server = {
  system: { currentTick: 0, run() {}, runInterval() {} },
  InputButton: { Jump: "Jump" },
  InputPermissionCategory: { Movement: "Movement" },
  BlockPermutation: { resolve: (typeId, states) => ({ typeId, states }) },
  world: { getLootTableManager: () => ({
    generateLootFromBlockPermutation(permutation) { loot.push(permutation); return []; }
  }) }
};
new Function("module", "require", code)(module, () => server);
const api = module.exports;
const read = file => JSON.parse(readFileSync(`packs/TreePhysics/TreePhysics${file}`, "utf8"));
const client = name => read(`RP/entity/fragments/tree/${name}_fragment.json`)["minecraft:client_entity"].description;
const properties = name => read(`BP/entities/fragments/tree/${name}_fragment.json`)["minecraft:entity"].description.properties;
const controllers = name => read(`RP/render_controllers/fragments/tree/${name}_fragment.render_controllers.json`).render_controllers;
const colors = ["red_poplar", "orange_poplar", "yellow_poplar"];
const zero = { x: 0, y: 0, z: 0 };
const key = ({x, y, z}) => `${x},${y},${z}`;
const shelf = "minecraft:shelf_mushroom";
const mushroom = (direction, growth, location = zero) => ({
  kind: "attachment", typeId: shelf, location, states: { "minecraft:cardinal_direction": direction, growth }
});
const log = (location, typeId = "minecraft:poplar_log") =>
  ({ location, kind: "log", typeId, states: { pillar_axis: "y" } });

test("poplar tree features only mark the two natural soils and retain native decorations", () => {
  for (const family of [...colors, "fallen_poplar"]) {
    const id = `${family}_tree_feature`;
    const tree = read(`BP/features/${id}.json`)["minecraft:tree_feature"];
    assert.equal(tree.description.identifier, `minecraft:${id}`);
    assert.deepEqual(tree.base_block, [0,1].map(i => ({
      name: api.NATURAL_TREE_ROOT_ID, states: { [api.SOIL_VARIANT_STATE]: i }
    })));
    const trunk = tree.poplar_trunk ?? tree.fallen_trunk;
    assert.equal(trunk.trunk_block.name, "minecraft:poplar_log");
    assert.equal(trunk.log_decoration_feature, family === "fallen_poplar"
      ? "minecraft:select_dappled_forest_fallen_tree_decoration" : "minecraft:optional_shelf_mushroom_feature");
    if (tree.poplar_canopy) assert.equal(tree.poplar_canopy.leaf_block.name, `minecraft:${family}_leaves`);
  }
});

test("old family indices stay stable, all poplar variants fit the existing fragment layouts", () => {
  assert.deepEqual(api.TREE_FRAGMENT_FAMILIES.slice(0,11), ["oak","spruce","birch","jungle","acacia",
    "dark_oak","cherry","mangrove","pale_oak","azalea","flowering_azalea"]);
  assert.deepEqual(api.TREE_ATTACHMENT_FRAGMENT_FAMILIES.slice(0,9), ["bee_nest","cocoa","hanging_roots",
    "mangrove_propagule","pale_hanging_moss","vine","mangrove_roots","muddy_mangrove_roots","creaking_heart"]);
  for (const name of ["poplar_log","poplar_wood","stripped_poplar_log","stripped_poplar_wood"]) {
    for (const [axis, pillar_axis] of ["y","x","z"].entries()) {
      const block = log(zero, `minecraft:${name}`);
      block.states.pillar_axis = pillar_axis;
      assert.equal(api.treeBlockKind(block.typeId), "log");
      const physical = api.createContraptionBlock(block, zero);
      assert.deepEqual(physical.visual, { renderer: "log_fragment", family: 11,
        allBark: name.endsWith("_wood"), state: axis + (name.startsWith("stripped_") ? 5 : 2) });
      assert.ok(api.packFragments([physical]));
    }
  }
  for (const [index, family] of colors.entries()) {
    const block = { location: zero, kind: "leaf", states: {}, typeId: `minecraft:${family}_leaves` };
    assert.equal(api.treeBlockKind(block.typeId), "leaf");
    const [fragment] = api.packFragments([api.createContraptionBlock(block, zero)]);
    assert.equal(fragment.family, 12 + index);
    assert.equal(api.packFragmentFoliageTint(fragment), 0);
    assert.equal(api.resolveTreeParticleFoliageColor(block, zero), undefined);
    assert.equal(api.resolveVanillaBlockBreakSound(block.typeId).sound, "block.poplar_leaves.break");
  }
});

test("fixed biome tints sample matching leaf, vine and particle colors without moving old palette entries", () => {
  const texture = client("leaf").textures.colormap_foliage_fixed;
  const tga = readFileSync(`packs/TreePhysics/TreePhysicsRP/${texture}.tga`);
  assert.equal(tga[2], 2); // uncompressed BGRA
  assert.equal(tga[16], 32);
  const width = tga.readUInt16LE(12);
  const height = tga.readUInt16LE(14);
  const oak = { location:zero, kind:"leaf", states:{}, typeId:"minecraft:oak_leaves" };
  const vine = { location:zero, kind:"attachment", states:{vine_direction_bits:1}, typeId:"minecraft:vine" };
  for (const [biome, u, rgb] of [
    ["cherry_grove", 8, [182,219,97]],
    ["pale_garden", 23, [135,141,118]],
    ["dappled_forest", 16, [230,142,48]]
  ]) {
    const dimension = { getBiome: () => ({ id:`minecraft:${biome}` }) };
    for (const block of [oak, vine]) {
      const field = api.captureTreeFoliageTint(dimension, [block], zero);
      assert.equal(field.mapKind, api.FOLIAGE_COLORMAP_FIXED, biome);
      assert.ok(api.isContraptionFoliageTint(field));
      const [fragment] = api.packFragments([api.createContraptionBlock(block, zero)]);
      const packed = api.packFragmentFoliageTint(fragment, field);
      assert.equal(packed, u + 16 * 32 + u * 1024 + 16 * 32768 + 6 * 1048576);
      const particle = api.resolveTreeParticleFoliageColor(block, zero, field);
      assert.deepEqual([particle.red, particle.green, particle.blue], rgb.map(c => c / 255));
      // Mirror the controller's UV offset. Both adjacent texels must match under linear filtering.
      const x = (0.5 + (packed % 32) * 255 / 31) / 256 * width - 0.5;
      for (const col of [Math.floor(x), Math.ceil(x)]) for (let row = 0; row < height; row++) {
        const p = 18 + (row * width + col) * 4;
        assert.deepEqual([tga[p+2], tga[p+1], tga[p], tga[p+3]], [...rgb,255]);
      }
    }
  }
});

test("dappled forest only recolors foliage that follows the biome", () => {
  const dimension = { getBiome: () => ({ id:"minecraft:dappled_forest" }) };
  const leaf = family => ({ location:zero, kind:"leaf", states:{}, typeId:`minecraft:${family}_leaves` });
  const field = api.captureTreeFoliageTint(dimension, [leaf("oak")], zero);
  for (const family of ["oak","dark_oak","jungle","acacia","mangrove","birch","spruce",...colors]) {
    const block = leaf(family);
    const [fragment] = api.packFragments([api.createContraptionBlock(block, zero)]);
    const kind = colors.includes(family) ? 0 : family === "birch" ? 4 : family === "spruce" ? 5 : 6;
    for (const entityTypeId of [api.LEAF_FRAGMENT_ENTITY_TYPE_ID, api.COMPACT_LEAF_FRAGMENT_ENTITY_TYPE_ID]) {
      const packed = api.packFragmentFoliageTint({ ...fragment, entityTypeId }, field);
      assert.equal(packed >>> 20, kind, family);
    }
    if (kind !== 6) assert.deepEqual(api.resolveTreeParticleFoliageColor(block, zero, field),
      api.resolveTreeParticleFoliageColor(block, zero), family);
  }
});

test("the tenth attachment flag preserves every old origin and pose bit", () => {
  const props = properties("attachment");
  assert.equal(Object.keys(props).length, 32);
  const pre = client("attachment").scripts.pre_animation;
  const decode = new Function("q", "math", "v", pre.filter(s => /^v\.(pose_ready|family_mask) =/.test(s))
    .join("\n") + "return v;");
  const math = { floor: Math.floor, mod: (a,b) => a % b };
  for (let mask = 0; mask < 1024; ++mask) for (const ready of [false,true]) for (const y of [0,1024,2047]) {
    const packed = api.packAttachmentOriginY(y, mask, ready);
    if (mask < 512) assert.equal(packed, y + mask * 2048 + Number(ready) * 1048576);
    assert.ok(packed <= props["treephysics:origin_y"].range[1]);
    assert.equal(packed % 2048, y);
    const v = decode({property: () => packed}, math, {});
    assert.equal(v.family_mask, mask);
    assert.equal(v.pose_ready, Number(ready));
  }
});

test("shelf mushroom support, visual and actual collision box agree for both sizes and all four directions", () => {
  const directions = ["north","east","south","west"];
  const hosts = [[0,1],[-1,0],[0,-1],[1,0]];
  for (const [turn,direction] of directions.entries()) for (const growth of [0,1]) {
    const snapshot = mushroom(direction, growth);
    const [x,z] = hosts[turn];
    const host = {x,y:0,z};
    const block = api.createContraptionBlock(snapshot, zero);
    assert.deepEqual(block.visual, { renderer:"attachment_fragment", family:9, state:growth*4 + turn });
    assert.equal(api.attachmentFamilyMask(api.packFragments([block])[0].words), 512);
    assert.ok(block.collidable && block.collisionResponse && block.runtimeCollidable);
    const [minX,minZ,maxX,maxZ] = growth
      ? [[1,6,15,16],[0,1,10,15],[1,0,15,10],[6,1,16,15]][turn]
      : [[3,9,13,16],[0,3,7,13],[3,0,13,7],[9,3,16,13]][turn];
    assert.deepEqual(block.collisionShape, [{
      min:{x:minX/16,y:4/16,z:minZ/16}, max:{x:maxX/16,y:11/16,z:maxZ/16}
    }]);
    const blockAt = (x,y,z) => !x && !y && !z ? block : undefined;
    const origin = { x:(minX+maxX)/32-0.5, y:-1, z:(minZ+maxZ)/32-0.5 };
    for (const selection of [true,false]) {
      const hit = api.raycastContraptionGrid(blockAt, origin, {...zero,y:1}, 2, {selection});
      assert.equal(hit.localLocation.y, (selection ? (growth ? 6 : 8) : 4)/16-0.5);
    }
    assert.equal(api.raycastContraptionGrid(blockAt, {...origin,y:1}, {...zero,y:-1}, 2).localLocation.y, 3/16);
    const entries = [snapshot,log(host),log({x:-x,y:0,z:-z})].map(s =>
      ({key:key(s.location),localLocation:s.location,snapshot:s}));
    assert.deepEqual(api.resolveTreeAttachmentSupport(entries).supportKeysByAttachment.get(key(zero)), [key(host)]);
    assert.ok(api.resolveTreeAttachmentSupport(entries, new Set([key(host)])).unsupportedKeys.has(key(zero)));
    api.generatePermutationDrops(snapshot);
    assert.deepEqual(loot.at(-1), { typeId: shelf, states: snapshot.states });
  }
});

test("only the supporting poplar takes its own mushroom during felling", () => {
  for (const typeId of ["minecraft:poplar_log","minecraft:oak_log"]) {
    const dimension = { getBlock: () => undefined };
    const root = { kind:"root", typeId:api.NATURAL_TREE_ROOT_ID, states:{}, location:{...zero,y:-1} };
    const cut = log(zero, typeId), top = log({...zero,y:1}, typeId);
    const own = mushroom("north",1,{x:0,y:1,z:-1});
    const neighbor = mushroom("east",0,{x:0,y:1,z:1});
    const reader = api.createTreeBlockReader(dimension,[root,cut,top,own,neighbor]);
    const { plan } = api.createTreeBreakPlanFromTopology({dimension},cut,
      new Map([cut,top].map(b => [key(b.location),b])),
      { markers:new Map([[key(root.location),root]]),supportRoots:new Map() },reader,{has:()=>false});
    assert.deepEqual(plan.components[0].blocks, typeId === "minecraft:poplar_log" ? [top,own] : [top]);
  }
});

test("shelf mushrooms break in one input and keep their own impact and restitution parameters", () => {
  const ticks = api.getTreeMiningTargetTicks("attachment",shelf);
  assert.equal(ticks, 0);
  for (const type of ["touch","attack"]) {
    assert.ok(new api.MiningProgress().advance("test", 1, ticks, { type, playerId:"test" }).completed);
  }
  assert.deepEqual(api.BLOCK_PHYSICS_PROPERTIES[shelf], { fragileImpactSpeed:4,restitution:0.75 });
  assert.equal(api.BLOCK_PHYSICS_PROPERTIES["minecraft:poplar_log"]?.restitution, undefined);
  assert.equal(api.resolveVanillaBlockLandSound(shelf).sound, "block.shelf_mushroom.land");
});

// Keep the shelf level while running the real Solid/Mount contact and landing passes.
function landingFixture(mount = false, snapshot = mushroom("north", 1)) {
  const world = new api.PhysicsWorld();
  world.setPlayerMountEnabledProvider(() => mount);
  world.start({ gravity: zero });
  const impulses = [];
  const top = snapshot.typeId === shelf ? 3/16 : 0.5;
  let seat, feetY, velocityY, nextId = 0;
  const dimension = {
    id: "test", getPlayers: () => [player], getBlock: () => ({ isAir: true, typeId: "minecraft:air" }),
    runCommand: () => ({ successCount: 1 }), playSound() {},
    spawnEntity(typeId, location) {
      const riders = [];
      const entity = {
        id: `entity${++nextId}`, isValid: true, typeId, location, dimension,
        addTag: () => true, setProperty() {}, teleport(p) { this.location = p; },
        remove() { this.isValid = false; }, triggerEvent() {}, playAnimation() {}, setRotation() {},
        getComponent: () => ({
          addRider(rider) { riders.push(rider); return true; }, getRiders: () => riders, ejectRiders() {}
        }),
        clearVelocity() {}, applyImpulse(v) { this.location = { ...this.location, y: this.location.y + v.y }; }
      };
      if (typeId === "treephysics:contraption_mount") seat = entity;
      return entity;
    }
  };
  const player = {
    id: "player", typeId: "minecraft:player", dimension, isValid: true,
    getAABB: () => ({ center: { x: 0, y: (seat?.location.y ?? feetY) + 0.9, z: 0.2 },
      extent: { x: 0.3, y: 0.9, z: 0.3 } }),
    getVelocity: () => ({ ...zero, y: velocityY }), applyImpulse(v) { impulses.push(v.y); },
    inputInfo: { getButtonState: () => "Released", getMovementVector: () => zero },
    getRotation: () => zero, hasTag: () => false, addTag: () => true,
    inputPermissions: { setPermissionCategory() {} }, playAnimation() {}
  };
  const physics = world.getDimension(dimension);
  physics.setBlockProperties(shelf, api.BLOCK_PHYSICS_PROPERTIES[shelf]);
  physics.createContraption({ blocks: [api.createContraptionBlock(snapshot, zero)], location: zero, allowSleep: false });
  return {
    impulses,
    tick(height, velocity, grounded = false) {
      feetY = top + height;
      velocityY = velocity;
      player.isOnGround = grounded;
      server.system.currentTick++;
      physics.step();
      return seat && seat.location.y - top;
    },
    dispose: () => world.stop()
  };
}

test("Solid shelf landings only top up existing upward speed once", () => {
  for (const [vy, expected] of [[-0.42, 0.315], [-0.0784, 0.315], [0, 0.315], [0.1, 0.215], [0.5, 0]]) {
    const f = landingFixture();
    f.tick(0.2, -0.42);
    f.tick(0, vy, true);
    f.tick(0, -0.0784, true);
    assert.equal(f.impulses.length, expected ? 1 : 0);
    assert.ok(Math.abs((f.impulses[0] ?? 0) - expected) < 1e-8, `vy=${vy}: ${f.impulses}`);
  }
  const oak = landingFixture(false, log(zero, "minecraft:oak_log"));
  oak.tick(0.2, -0.42);
  oak.tick(0, -0.42, true);
  assert.deepEqual(oak.impulses, []);
});

test("successive Solid shelf rebounds lose height and settle even with residual downward velocity", () => {
  for (const speed of [0.26886, 0.42, 1.24]) {
    const f = landingFixture();
    const peaks = [];
    let y = 0.2, vy = -speed, peak = 0;
    for (let tick = 0; tick < 200; tick++) {
      f.tick(y, vy);
      y += vy;
      peak = Math.max(peak, y);
      if (y > 0) {
        vy = (vy - 0.08) * 0.98;
        continue;
      }
      if (peak) peaks.push(peak);
      // Native support cancels descent even if getVelocity still reports it.
      f.tick(0, vy, true);
      if (f.impulses.length === peaks.length) break;
      vy = f.impulses.at(-1);
      y = peak = 0;
    }
    assert.equal(peaks.length, f.impulses.length, `did not settle: ${peaks}`);
    if (speed >= 0.42) assert.ok(peaks.length >= 2);
    assert.ok(peaks.every((p, i) => !i || p < peaks[i-1]), `peaks: ${peaks}`);
  }
});

test("Mount uses the incoming player speed once, then the seat's own descent", () => {
  const f = landingFixture(true);
  try {
    f.tick(0.2, -0.42);
    f.tick(0, -0.42);
    // The native rider keeps reporting a stale descent while the seat moves.
    const heights = Array.from({ length: 40 }, () => f.tick(0, -0.42));
    assert.ok(Math.abs(heights[0] - 0.315) < 1e-8);
    const peaks = heights.filter((h, i) => h > heights[i-1] && h > heights[i+1]);
    assert.ok(peaks.length >= 2 && peaks.every((p, i) => !i || p < peaks[i-1]), `peaks: ${peaks}`);
    assert.ok(heights.slice(-10).every(h => Math.abs(h) < 0.002));
    assert.deepEqual(f.impulses, []);
  } finally {
    f.dispose();
  }
});

test("only the shelf shape rebounds on a compound body, including after collider rebuilds", () => {
  const dimension = { id:"test", getBlock:()=>({ isAir:true, typeId:"minecraft:air" }) };
  const blocks = [log({...zero,x:2}),mushroom("north",1)].map(b => api.createContraptionBlock(b,zero));
  const {collider} = new api.ContraptionColliderIndex(blocks);
  for (const edit of [undefined,"setCollider","setColliderIncrementally"]) {
    const runtime = new api.CannonKernelRuntime({fixedTimeStep:1/60, tickSteps:3});
    runtime.setBlockProperties(shelf,api.BLOCK_PHYSICS_PROPERTIES[shelf]);
    const tree = runtime.createBody(dimension, {
      collider: edit ? new api.ContraptionColliderIndex([blocks[0]]).collider : collider,
      location:zero, motionType:"static", visual:false
    });
    if (edit) tree[edit](collider);
    const probes = [0,2].map(x => runtime.createBody(dimension, {
      location:{x,y:1.4,z:0.2}, mass:1, size:{x:0.25,y:0.25,z:0.25}, visual:false
    }));
    const peaks = [0,0];
    for (let frame=0; frame<24; ++frame) {
      runtime.step();
      probes.forEach((p,i) => { peaks[i] = Math.max(peaks[i],p.velocity.y); });
    }
    assert.ok(peaks[0] > 1 && peaks[1] < 1, `upward speeds after ${edit ?? "spawn"}: ${peaks}`);
  }
});

test("new texture slots, models, render controllers and particle identifiers resolve", () => {
  for (const name of ["log","tall_log","leaf","compact_leaf"]) {
    const leaf = name.includes("leaf");
    const textures = client(name).textures;
    assert.equal(properties(name)["treephysics:family"].range[1], leaf ? 30 : 14);
    for (const ctrl of Object.values(controllers(name))) {
      for (const array of Object.values(ctrl.arrays?.textures ?? {})) {
        if (!array[0].endsWith("_oak")) continue;
        assert.equal(array.length, 15);
        for (const id of array) assert.ok(textures[id.split(".")[1]], id);
        if (leaf) assert.deepEqual(array.slice(12).map(id => textures[id.split(".")[1]]),
          colors.map(family => `textures/blocks/${family}_leaves`));
      }
    }
  }
  const rp = client("attachment");
  const geometry = read("RP/models/entity/fragments/tree/attachment_fragment.geo.json")["minecraft:geometry"];
  for (const size of ["small","large"]) {
    const name = `shelf_mushroom_${size}`;
    const id = `controller.render.treephysics.attachment_fragment.${name}`;
    assert.ok(rp.render_controllers.some(c => c[id]));
    const ctrl = controllers("attachment")[id];
    assert.equal(ctrl.part_visibility.length,27);
    assert.equal(rp.textures[ctrl.textures[0].split(".")[1]],`textures/blocks/${name}`);
    const model = geometry.find(g => g.description.identifier === rp.geometry[ctrl.geometry.split(".")[1]]);
    assert.equal(model.bones.filter(b => b.cubes?.length === 2).length,26);
  }
  for (const event of ["tree_collide","tree_block_destruct"]) {
    for (const name of ["poplar_log","stripped_poplar_log","shelf_mushroom",...colors.map(f => `${f}_leaves`)]) {
      const {description} = read(`RP/particles/${event}/${event}_${name}.particle.json`).particle_effect;
      assert.equal(description.identifier, `treephysics:${event}_${name}`);
    }
  }
});
