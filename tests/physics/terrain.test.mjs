import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: { contents: `
    export { CannonKernelRuntime } from "./src/physics/simulation/CannonKernel";
    export { meshVoxels } from "./src/physics/contraption/Mesher";
    export * from "./src/physics/world/MeshCache";`, resolveDir: process.cwd() },
  bundle: true, write: false, platform: "node", external: ["@minecraft/*"], format: "cjs", target: "es2020"
});
class BlockVolume {
  constructor(min, max) { this.min = min; this.max = max; }
}
const api = {};
new Function("module", "require", bundle.outputFiles[0].text)(api, () => ({BlockVolume}));

const {
  CannonKernelRuntime, meshVoxels, scanWorldMeshChunk,
  worldMeshChunkMask, worldMeshChunkRegionSignature, getWorldMeshChunkRequests
} = api.exports;

const air = {isAir: true, typeId: "minecraft:air"};
const stone = {isAir: false, typeId: "minecraft:stone"};
const leaves = {isAir: false, typeId: "minecraft:oak_leaves"};
const water = {isAir: false, isLiquid: true, typeId: "minecraft:water",
  permutation: {getAllStates: () => ({liquid_depth: 3})}};
const point = (x,y,z) => ({x,y,z});
const key = ({x,y,z}) => `${x},${y},${z}`;
const box = {type: "box", halfExtents: point(.5,.5,.5)};
const bounds = (minX,minY,minZ,maxX,maxY,maxZ) => ({minX,minY,minZ,maxX,maxY,maxZ});

function world(steps, options = {}) {
  return new CannonKernelRuntime({
    fixedTimeStep: 1/(steps*20), tickSteps: steps, worldMeshCache: true,
    worldMeshWaitForMissingChunks: steps === 1, ...options
  });
}

function fakeWorld() {
  return {
    id: "test:terrain", loaded: true, cells: new Map(), batches: [], probes: [], reads: 0,
    getBlock(p) {
      this.reads++;
      if (!this.loaded) return undefined;
      return this.cells.get(key(p)) ?? air;
    },
    list({min,max}, partial) {
      if (!this.loaded) {
        if (partial) return [];
        throw new Error("unloaded");
      }
      const hits = [];
      for (const pos of this.cells.keys()) {
        const [x,y,z] = pos.split(",").map(Number);
        if (x >= min.x && y >= min.y && z >= min.z && x <= max.x && y <= max.y && z <= max.z) {
          hits.push(point(x,y,z));
        }
      }
      return hits;
    },
    getBlocks(volume, filter, partial) {
      this.batches.push({volume, filter, partial});
      const hits = this.list(volume, partial);
      return {getBlockLocationIterator: () => hits};
    },
    containsBlock(volume, filter, partial) {
      this.probes.push({volume, filter, partial});
      return this.list(volume, partial).length > 0;
    }
  };
}

test("voxel meshing covers all 2x2x2 subsets once, even with duplicates and disconnected cells", () => {
  const cube = Array.from({length: 8}, (_,i) => point((i&1)-1, (i>>1&1)-1, (i>>2)-1));
  for (let bits = 0; bits < 256; bits++) {
    const cells = cube.filter((_,i) => bits & 1 << i);
    const boxes = meshVoxels(cells);
    assert.deepEqual(meshVoxels([...cells, ...cells].reverse()), boxes);
    const covered = [];
    for (const {min,size} of boxes) {
      for (let y = 0; y < size.y; y++) for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) covered.push(key(point(min.x+x,min.y+y,min.z+z)));
      }
    }
    assert.deepEqual(covered.sort(), cells.map(key).sort());
  }
  assert.equal(meshVoxels([point(-512,0,0), point(511,200,100)]).length, 2);
});

test("chunk mask matches the exact union across negative coordinates, bit 31 and changing gaps", () => {
  const dimension = fakeWorld();
  const outer = bounds(-24,-8,-16,23,15,23);
  const fixed = [bounds(-24,-8,-16,-23,15,-9), bounds(22,0,0,23,14,23)];
  const all = getWorldMeshChunkRequests(dimension, outer);
  const signatures = new Set();
  for (let offset = -17; offset < 17; offset += 8) {
    const members = [...fixed, bounds(offset,-1,-15,offset+2,1,-1)];
    const mask = worldMeshChunkMask(outer, members);
    signatures.add(worldMeshChunkRegionSignature(outer, mask));
    const expected = all.filter(({originX:x,originY:y,originZ:z}) => members.some(m =>
      m.maxX >= x && m.minX < x+8 && m.maxY >= y && m.minY < y+8 && m.maxZ >= z && m.minZ < z+8));
    assert.deepEqual(getWorldMeshChunkRequests(dimension, outer, mask), expected);
  }
  assert.equal(signatures.size, 5);
  assert.equal(worldMeshChunkMask(bounds(0,0,0,15,15,15), fixed), undefined);
  assert.equal(worldMeshChunkMask(bounds(-512,-512,-512,511,511,511), fixed), undefined);
});

test("a complete batch preserves fluid depth, leaf sensors and partial collision shapes", () => {
  const dim = fakeWorld();
  dim.cells.set("0,0,0", water);
  dim.cells.set("1,1,1", leaves);
  dim.cells.set("2,2,2", stone);
  dim.cells.set("3,3,3", {isAir:false, typeId:"test:slab"});
  const properties = new Map([["test:slab", {collisionShape: [{min:point(0,0,0), max:point(1,.5,1)}]}]]);
  const scan = () => scanWorldMeshChunk(dim,0,0,0,1,properties,b => b === leaves);
  const chunk = scan();
  assert.equal(dim.reads, 4);
  assert.equal(dim.probes.length, 0);
  assert.deepEqual(dim.batches[0].filter, {excludeTypes:["minecraft:air"]});
  assert.equal(dim.batches[0].partial, false);
  assert.equal(chunk.fluidSurfaces.get("0,0,0").surfaceY, .625);
  assert.equal(chunk.indexedSensorBoxes.length, 1);
  assert.ok(chunk.groups.some(g => g.boxes.some(b => b.sizeY === .5)));
  dim.getBlocks = () => { throw new Error("batch unavailable"); };
  assert.deepEqual(scan(), chunk);
  assert.equal(dim.reads, 516);
});

test("an unloaded strict batch cannot permanently cache air, and a loaded retry resumes", () => {
  const runtime = world(1), dim = fakeWorld();
  const body = runtime.createBody(dim, {location:point(4,4,4), collider:box, mass:1, visual:false});
  dim.loaded = false;
  runtime.step();
  assert.ok(runtime.isBodyWorldMeshWaiting(body.id));
  assert.equal(dim.batches[0].partial, false);
  dim.loaded = true;
  runtime.step();
  assert.ok(!runtime.isBodyWorldMeshWaiting(body.id));
  assert.ok(body.location.y < 4);
});

test("empty audits use one strict probe, retry failures and discover new blocks", () => {
  const dim = fakeWorld();
  const audit = {currentTick:0, lastAuditTick:-20, nextSelectionTick:0};
  const runtime = world(1, {gravity:point(0,0,0), worldMeshAuditCoordinator:audit});
  const body = runtime.createBody(dim, {
    location:point(4.5,4,4.5), collider:box, mass:1, visual:false, allowSleep:false
  });
  const advance = n => { while (n--) { audit.currentTick++; runtime.step(); } };
  advance(50);
  audit.targetDimensionId = dim.id;
  audit.targetChunkKey = `${dim.id}|0,0,0`;
  advance(1);
  assert.equal(dim.probes.length, 1);
  assert.equal(dim.probes[0].partial, false);
  assert.equal(dim.batches.length, 1);
  assert.equal(dim.reads, 0);
  audit.targetChunkKey = undefined;
  advance(45);
  audit.targetChunkKey = `${dim.id}|0,0,0`;
  dim.loaded = false;
  advance(1);
  assert.equal(audit.lastAuditTick, 51);
  dim.loaded = true;
  dim.cells.set("4,3,4", stone);
  advance(1);
  assert.equal(audit.lastAuditTick, audit.currentTick);
  assert.equal(dim.probes.length, 3);
  body.setVelocity(point(0,-2,0));
  advance(4);
  assert.ok(body.location.y > 3.95);
});

test("long diagonal logs retain one collider, rest on a single cell at a scan seam and wake on removal", () => {
  for (const steps of [1,3]) {
    const runtime = world(steps), dim = fakeWorld();
    const support = point(-1,-1,-1);
    dim.cells.set(key(support), stone);
    const body = runtime.createBody(dim, {
      collider:{type:"box",halfExtents:point(16,.5,.5)}, mass:32, visual:false,
      location:point(-.5,.15,-.5), rotation:point(0,45,0)
    });
    for (let i = 0; i < 140; i++) runtime.step();
    assert.equal(runtime.getBodyRecord(body.id).collider.shapes.length, 1);
    assert.ok(body.isSleeping && Math.abs(body.location.y) < .04, JSON.stringify(body.location));
    dim.cells.clear();
    runtime.invalidateWorldMeshBatch(dim, [support]);
    for (let i = 0; i < 12; i++) runtime.step();
    assert.ok(!body.isSleeping && body.location.y < -.2);
  }
});

test("a moving branch changes requested chunks inside an unchanged outer box on both edit paths", () => {
  const dim = fakeWorld(), runtime = world(1, {gravity:point(0,0,0)});
  function branch(x) {
    return {type:"compound", children:[-40, x, 40].map(dx => ({location:point(dx,0,0),collider:box}))};
  }
  const body = runtime.createBody(dim, {
    location:point(4,3,4), collider:branch(-8), mass:3, visual:false, allowSleep:false
  });
  for (const [method, x] of [[null,-8],["setCollider",8],["setColliderIncrementally",16]]) {
    if (method) body[method](branch(x));
    runtime.step();
    const chunks = runtime.getBodyRecord(body.id).worldMeshChunks;
    assert.equal(chunks.size, 3);
    assert.ok(chunks.has(`${dim.id}|${x},0,0`));
    assert.ok(!runtime.isBodyWorldMeshWaiting(body.id));
  }
});

test("swept chunks cover both ends and every slice of a rotating, translating trunk", () => {
  const runtime = world(3, {gravity:point(0,0,0)}), dim = fakeWorld();
  const body = runtime.createBody(dim, {
    collider:{type:"box",halfExtents:point(.5,16,.5)}, mass:32, visual:false,
    location:point(-8.1,-3.3,1.9), velocity:point(7,-3,8), angularVelocity:point(.82,.5,-1),
    angularDamping:0, linearDamping:0, allowSleep:false
  });
  body.setCenterOfMass(point(0,20,0));
  const samples = [];
  for (let y = 0; y <= 32; y++) for (const x of [-.5,.5]) for (const z of [-.5,.5]) {
    samples.push(point(x,y,z));
  }
  const origin = n => Math.floor(n / 8) * 8;
  for (let i = 0; i < 100; i++) {
    const start = samples.map(p => body.localPointToWorld(p));
    runtime.step();
    const chunks = runtime.getBodyRecord(body.id).worldMeshChunks;
    for (const p of [...start, ...samples.map(local => body.localPointToWorld(local))]) {
      const request = `${dim.id}|${origin(p.x)},${origin(p.y)},${origin(p.z)}`;
      assert.ok(chunks.has(request), `tick ${i} missed ${request}`);
    }
  }
});
