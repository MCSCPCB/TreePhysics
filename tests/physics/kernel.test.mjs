import assert from "node:assert/strict";
import { test } from "node:test";
import { kernel } from "./load-kernel.mjs";

function dimensionWithLoadSwitch() {
  let loaded = false;
  const dimension = {
    id: "test:overworld",
    get loaded() { return loaded; },
    set loaded(value) { loaded = value; },
    getBlock(location) {
      if (!loaded) throw new Error("chunk unavailable");
      return {
        isAir: location.y >= 0,
        typeId: location.y >= 0 ? "minecraft:air" : "minecraft:stone"
      };
    }
  };
  return dimension;
}

function createBody(runtime, dimension) {
  return runtime.createBody(dimension, {
    collider: { halfExtents: { x: .4, y: .4, z: .4 }, type: "box" },
    location: { x: .5, y: 3, z: .5 },
    mass: 1,
    visual: false,
    velocity: { x: 0, y: 0, z: 0 }
  });
}

function impactRuntime(steps) {
  return new kernel.CannonKernelRuntime({
    fixedTimeStep: 1 / (20 * steps), tickSteps: steps,
    worldMeshCache: true, worldMeshWaitForMissingChunks: steps === 1
  });
}

function fallingCube(runtime, dimension, y, center = 4.5, velocity) {
  return runtime.createBody(dimension, {
    location: { x: center, y, z: center }, velocity, visual: false, mass: 1,
    collider: { type: "box", halfExtents: { x: .5, y: .5, z: .5 } }
  });
}

test("off-center logs on stepped ground settle without cycling between support points", () => {
  const air = { isAir: true, typeId: "minecraft:air" };
  const stone = { isAir: false, typeId: "minecraft:stone" };
  // All three kept resetting the quiet interval past tick 650 at 20 Hz.
  for (const steps of [1, 3]) {
    for (const [length, width, x, z, pitch, yaw, roll] of [
      [3, 1, 3.8, 2.55, 88, 34, 39],
      [3, 1, 4.25, 2.55, 88, -16, -21],
      [7, 2, 4.4, 2.15, 86, -30, 25]
    ]) {
      const runtime = impactRuntime(steps);
      const dimension = {
        id: "test:overworld",
        getBlock({ x, y, z }) {
          const floor = -Math.min(4, Math.max(0, Math.floor((z - 3) / width)));
          return y < floor || (x === 2 && z === 4 && y < 5) ? stone : air;
        }
      };
      const mass = length + 2;
      const log = runtime.createBody(dimension, {
        location: { x, y: 1.25, z }, rotation: { x: pitch, y: yaw, z: roll },
        collider: { type: "box", halfExtents: { x: .5, y: length / 2, z: .5 } },
        mass, visual: false
      });
      // Extra crown mass near the tip, without a second solid collider.
      const center = (length ** 2 / 2 + 2 * (length - 1)) / mass;
      const inertia = length * ((length ** 2 + 1) / 12 + (length / 2 - center) ** 2)
        + 2 * (1.7 + (length - 1 - center) ** 2);
      log.setCenterOfMass({ x: 0, y: center, z: 0 });
      log.setInertia({ x: inertia, y: length / 6 + 6, z: inertia });
      for (let tick = 0; tick < 300 && !log.isSleeping; tick++) runtime.step();
      assert.ok(log.isSleeping, `still moving at ${steps} substeps, yaw ${yaw}`);
      const position = log.location;
      const rotation = log.getRenderQuaternion();
      for (let tick = 0; tick < 60; tick++) runtime.step();
      assert.ok(log.isSleeping);
      assert.deepEqual(log.location, position);
      assert.deepEqual(log.getRenderQuaternion(), rotation);
    }
  }
});

test("falling cubes keep shallow floor and stack contacts without losing the impact event", () => {
  const dimension = dimensionWithLoadSwitch();
  dimension.loaded = true;
  for (const steps of [1, 3]) {
    for (const stack of [false, true]) {
      for (const height of [1, 1.1, 1.2, 1.3, 1.4, 2, 3, 4, 5, 6, 7, 8]) {
        const runtime = impactRuntime(steps);
        const base = stack ? fallingCube(runtime, dimension, .01) : undefined;
        if (base) {
          for (let i = 0; i < 60; i++) runtime.step();
          assert.ok(base.isSleeping);
        }
        const cube = fallingCube(runtime, dimension, height + (stack ? 1 : 0));
        let impact = 0, overlap = 0;
        runtime.afterEvents.collision.subscribe(event => {
          if (event.body === cube || event.otherBody === cube) impact = Math.max(impact, event.impactSpeed);
        });
        for (let i = 0; i < 100; i++) {
          runtime.step();
          const support = base?.getAabb();
          overlap = Math.max(overlap, (support?.max.y ?? 0) - cube.getAabb().min.y, -(support?.min.y ?? 0));
          if (cube.isSleeping && (!base || base.isSleeping)) break;
        }
        const scenario = `${steps} substeps, stack ${stack}, height ${height}`;
        assert.ok(overlap < 1 / 64, `${scenario}: overlap ${overlap}`);
        assert.ok(impact > 4 * Math.sqrt(height), `${scenario}: impact ${impact}`);
        assert.ok(cube.isSleeping && (!base || base.isSleeping), scenario);
      }
    }
  }
});

test("fast cubes cannot clear a one-block floor between samples, or stick to sensors", () => {
  const air = { isAir: true, typeId: "minecraft:air" };
  for (const steps of [1, 3]) {
    // Include a substep ending just inside the opposite face and travel
    // beyond the previous three-block terrain scan cap.
    for (const [y, speed] of [[128.75, 0], [.15, -52 * steps], [.35, -55 * steps],
      [.75, -55 * steps], [.77, -55 * steps], [3.1, -55 * steps], [7, -55 * steps]]) {
      const runtime = impactRuntime(steps);
      const dimension = {
        id: "test:floor", getBlock: p => p.y === -1 ? { isAir:false, typeId:"minecraft:stone" } : air
      };
      const cube = fallingCube(runtime, dimension, y, 4.5, {x:0,y:speed,z:0});
      let impact = 0;
      runtime.afterEvents.collision.subscribe(e => { impact = Math.max(impact, e.impactSpeed); });
      for (let i = 0; i < 220 && !cube.isSleeping; i++) {
        runtime.step();
        assert.ok(cube.getAabb().min.y > -.04, `miss at ${steps} steps, y=${y}, speed=${speed}, tick=${i}`);
      }
      assert.ok(impact > 30 && cube.isSleeping);
    }
    const runtime = impactRuntime(steps);
    runtime.setWorldBlockSensorPredicate(b => b.typeId === "minecraft:oak_leaves");
    const dimension = { id:"test:leaves", getBlock:p => p.y === -1 ? {isAir:false,typeId:"minecraft:oak_leaves"} : air };
    const cube = fallingCube(runtime, dimension, .15, 4.5, {x:0,y:-54*steps,z:0});
    runtime.step();
    assert.ok(cube.location.y < -2);
  }
});

test("sleeping stack still wakes on support removal after other trees have erased its contact list", () => {
  for (const steps of [1,3]) {
    const runtime = impactRuntime(steps), dimension = dimensionWithLoadSwitch();
    dimension.loaded = true;
    const base = fallingCube(runtime,dimension,.001);
    const top = fallingCube(runtime,dimension,1.01);
    const separate = fallingCube(runtime,dimension,.001,7);
    for (let i = 0; i < 100; i++) runtime.step();
    assert.ok(base.isSleeping && top.isSleeping && separate.isSleeping);
    fallingCube(runtime,dimension,4,15);
    for (let i = 0; i < 4; i++) runtime.step();
    base.remove();
    assert.ok(!top.isSleeping && separate.isSleeping);
    for (let i = 0; i < 80; i++) runtime.step();
    assert.ok(top.isSleeping && Math.abs(top.location.y) < .01);
  }
});

test("sleeping stacks restored in either order retain their supports without a physics step", () => {
  for (const order of [[0, 1, 2], [2, 1, 0], [0, 2, 1]]) {
    const runtime = impactRuntime(1), dimension = dimensionWithLoadSwitch();
    dimension.loaded = true;
    const stack = [];
    const separate = fallingCube(runtime, dimension, 0, 6);
    separate.sleep();
    for (const i of order) {
      stack[i] = fallingCube(runtime, dimension, i * .997);
      stack[i].sleep();
    }
    stack[0].remove();
    assert.ok(!stack[1].isSleeping && !stack[2].isSleeping && separate.isSleeping);
  }
});

test("aligned four- and eight-layer stacks settle together without buckling or mixing with nearby bodies", () => {
  for (const steps of [1,3]) {
    for (const height of [4,8]) {
      const runtime = impactRuntime(steps), dimension = dimensionWithLoadSwitch();
      dimension.loaded = true;
      const stack = Array.from({length:height},(_,i)=>fallingCube(runtime,dimension,i+.002,4));
      const nearby = fallingCube(runtime,dimension,.002,6.5);
      for (let i=0;i<100;i++) {
        runtime.step();
        const n = stack.filter(c=>c.isSleeping).length;
        assert.ok(n===0 || n===height);
        if (n===height && nearby.isSleeping) break;
      }
      assert.ok(stack.every((c,i)=>c.isSleeping && Math.abs(c.location.y-i)<.12));
      stack[0].wakeUp();
      assert.ok(stack.every(c=>!c.isSleeping) && nearby.isSleeping);
    }
  }
});

test("a loaded stack does not change the motion of an independent neighbor on the same floor", () => {
  // Use one fixed floor in both runs. A cold mesh cache can take different
  // numbers of ticks to populate depending on the height of the stack.
  const air = { isAir: true, typeId: "minecraft:air" };
  const dimension = { id: "test:air", getBlock: () => air };
  for (const steps of [1, 3]) {
    function setup(height) {
      const world = new kernel.CannonKernelRuntime({
        fixedTimeStep: 1 / (20 * steps), tickSteps: steps,
        worldMeshCache: true, worldMeshWaitForMissingChunks: false
      });
      world.addStaticBox({ x: 0, y: -1, z: 0 }, { x: 10, y: 1, z: 10 });
      for (let i = 0; i < height; i++) fallingCube(world, dimension, i + .002, 4);
      return { world, body: fallingCube(world, dimension, .002, 6.5) };
    }
    const a = setup(8), b = setup(0);
    for (let i = 0; i < 60; i++) {
      a.world.step();
      b.world.step();
      assert.equal(a.body.isSleeping, b.body.isSleeping);
      for (const axis of ["x", "y", "z"]) {
        assert.ok(Math.abs(a.body.location[axis] - b.body.location[axis]) < 1e-7);
        assert.ok(Math.abs(a.body.angularVelocity[axis] - b.body.angularVelocity[axis]) < 1e-7);
      }
    }
    assert.ok(a.body.isSleeping);
  }
});

test("landing across four terrain chunks uses the entry face even when side overlap is shallower", () => {
  const dimension = dimensionWithLoadSwitch();
  dimension.loaded = true;
  for (const steps of [1, 3]) {
    const runtime = impactRuntime(steps);
    const cube = fallingCube(runtime, dimension, 8, 8);
    let impact = 0;
    runtime.afterEvents.collision.subscribe(event => { impact = Math.max(impact, event.impactSpeed); });
    for (let i = 0; i < 80; i++) {
      runtime.step();
      assert.ok(cube.getAabb().min.y > -1 / 64);
    }
    assert.ok(impact > 12 && cube.isSleeping);
  }
});

test("impact correction leaves tangential travel, leaf sensors and slime restitution intact", () => {
  const air = { isAir: true, typeId: "minecraft:air" };
  function launch(steps, typeId) {
    const runtime = impactRuntime(steps);
    runtime.setWorldBlockSensorPredicate(block => block.typeId === "minecraft:oak_leaves");
    runtime.setBlockProperties("minecraft:slime", { restitution: 1 });
    const surface = { isAir: false, typeId };
    const dimension = { id: "test:overworld", getBlock: ({ y }) => y === -1 && typeId ? surface : air };
    const cube = fallingCube(runtime, dimension, 1, 4.5, { x: 1, y: -8, z: 0 });
    let impact = 0;
    runtime.afterEvents.collision.subscribe(event => { impact = Math.max(impact, event.impactSpeed); });
    const poses = [];
    for (let i = 0; i < 7; i++) {
      runtime.step();
      poses.push({ position: cube.location, velocity: cube.velocity });
    }
    return { poses, impact };
  }
  for (const steps of [1, 3]) {
    const free = launch(steps);
    const leaves = launch(steps, "minecraft:oak_leaves");
    const slime = launch(steps, "minecraft:slime");
    assert.deepEqual(leaves.poses, free.poses);
    assert.ok(leaves.impact > 8 && free.impact === 0);
    assert.ok(slime.impact > 8 && slime.poses.some(pose => pose.velocity.y > 6));
    if (steps === 1) {
      // First touch at tick three, before the next step applies friction.
      const stone = launch(steps, "minecraft:stone");
      assert.equal(stone.poses[2].position.x, free.poses[2].position.x);
      assert.deepEqual(stone.poses[2].velocity, free.poses[2].velocity);
      assert.ok(stone.poses[2].position.y > -1 / 64 && free.poses[2].position.y < -.3);
    }
  }
});

// The support and unrelated edits share one 8x8x8 terrain chunk.
// The far end of the oblique log extends into the next chunk.
function restingLog(steps) {
  const audit = {currentTick:0, lastAuditTick:-20, nextSelectionTick:0};
  const runtime = new kernel.CannonKernelRuntime({
    fixedTimeStep: 1/(20*steps), tickSteps:steps, worldMeshCache:true,
    worldMeshWaitForMissingChunks:steps===1, worldMeshAuditCoordinator:audit
  });
  runtime.setWorldBlockSensorPredicate(block=>block.typeId==="minecraft:oak_leaves");
  const air = {typeId:"minecraft:air", isAir:true};
  const stone = {typeId:"minecraft:stone", isAir:false};
  const edits = new Map();
  const dimension = {
    id:"test:overworld",
    loaded:true,
    getBlock({x,y,z}) {
      if (!this.loaded) throw new Error("unloaded");
      return edits.get(`${x},${y},${z}`) ?? (y<0 ? stone : air);
    }
  };
  const body = runtime.createBody(dimension,{
    collider:{type:"box",halfExtents:{x:.5,y:2.5,z:.5}},
    location:{x:4,y:1.75,z:4},rotation:{x:89,y:27,z:0},mass:5,visual:false
  });
  function advance(ticks, auditKey) {
    for (let i=0;i<ticks;i++) {
      audit.currentTick++;
      audit.targetDimensionId=dimension.id;
      audit.targetChunkKey=i===0 ? auditKey : undefined;
      runtime.step();
    }
    if (auditKey) assert.equal(audit.lastAuditTick,audit.currentTick-ticks+1);
  }
  advance(50);
  assert.ok(body.isSleeping);
  return {runtime,body,dimension,edits,air,stone,advance,floor:`${dimension.id}|0,-8,0`};
}

test("periodic mesh audits leave a sleeping log still across unrelated changes in the same chunk", () => {
  for (const steps of [1,3]) {
    const {body,edits,air,stone,advance,floor}=restingLog(steps);
    const start=body.location, rotation=body.getRenderQuaternion();
    for (const block of [air,stone,air]) {
      edits.set("7,-1,7",block);
      advance(1,floor);
      assert.equal(body.isSleeping,true);
      assert.deepEqual(body.location,start);
      advance(49);
      assert.deepEqual(body.location,start);
      assert.deepEqual(body.getRenderQuaternion(),rotation);
    }
  }
});

test("a shared terrain rebuild only wakes the sleeper above the changed support", () => {
  for (const steps of [1, 3]) {
    const { body, runtime, dimension, edits, air, advance } = restingLog(steps);
    const start = body.location;
    // Inside the diagonal log's world AABB but clear of the actual trunk.
    const nearby = runtime.createBody(dimension, {
      collider: { type: "box", halfExtents: { x: .4, y: .4, z: .4 } },
      location: { x: 6.5, y: 1, z: 4.5 }, mass: 1, visual: false
    });
    advance(50);
    assert.ok(nearby.isSleeping && body.isSleeping);
    edits.set("6,-1,4", air);
    runtime.invalidateWorldMeshBatch(dimension, [{ x: 6, y: -1, z: 4 }]);
    advance(1);
    assert.ok(!nearby.isSleeping && nearby.velocity.y < 0);
    assert.ok(body.isSleeping);
    assert.deepEqual(body.location, start);
  }
});

test("a local audit wake has ground contacts on the first step, and removing support lets the log fall", () => {
  for (const steps of [1,3]) {
    const {body,edits,air,advance,floor}=restingLog(steps);
    const y=body.location.y;
    edits.set("4,-1,4",air);
    advance(1,floor);
    assert.ok(!body.isSleeping);
    assert.ok(Math.abs(body.location.y-y)<0.005,`ground missing on wake at ${steps} substeps`);
    advance(49);
    assert.ok(body.isSleeping);
    for (let x=0;x<8;x++) for (let z=0;z<8;z++) edits.set(`${x},-1,${z}`,air);
    advance(1,floor);
    assert.ok(!body.isSleeping && body.velocity.y<0);
    advance(8);
    assert.ok(body.location.y<y-.75);
  }
});

test("repeat invalidation does not disturb sleep or reset the quiet interval, but real edits and forces wake", () => {
  for (const steps of [1,3]) {
    const {body,runtime,dimension,edits,air,advance}=restingLog(steps);
    const notify=()=>runtime.invalidateWorldMeshBatch(dimension,[{x:4,y:-1,z:4}]);
    notify();
    notify();
    assert.ok(runtime.hasPendingWorldMeshBuilds());
    advance(1);
    assert.ok(body.isSleeping);
    body.applyImpulse({x:1,y:0,z:0});
    assert.ok(!body.isSleeping);
    for(let i=0;i<50;i++) {
      if(i%5===0) notify();
      advance(1);
    }
    assert.ok(body.isSleeping);
    for (let x=0;x<8;x++) for (let z=0;z<8;z++) edits.set(`${x},-1,${z}`,air);
    notify();
    advance(1);
    assert.ok(!body.isSleeping && body.velocity.y<0);
  }
});

test("an unavailable passive chunk preserves sleep and rechecks the original terrain after reload", () => {
  for (const steps of [1,3]) {
    const {body,runtime,dimension,edits,air,advance}=restingLog(steps);
    const start=body.location;
    for (const removeSupport of [false,true]) {
      dimension.loaded=false;
      runtime.invalidateWorldMeshBatch(dimension,[{x:4,y:-1,z:4}]);
      advance(8);
      assert.equal(runtime.isBodyWorldMeshWaiting(body.id),false);
      assert.ok(body.isSleeping);
      assert.deepEqual(body.location,start);
      if (removeSupport) {
        for (let x=0;x<8;x++) for (let z=0;z<8;z++) edits.set(`${x},-1,${z}`,air);
      }
      dimension.loaded=true;
      advance(22);
      if (!removeSupport) {
        assert.ok(body.isSleeping);
        assert.deepEqual(body.location,start);
      } else {
        assert.ok(body.location.y<start.y-.1);
      }
    }
  }
});

test("drag forces and dynamic contacts can still wake resting logs", () => {
  for (const steps of [1,3]) {
    const {body,runtime,dimension,advance}=restingLog(steps);
    const start=body.location;
    body.applyForceAt(start,{x:0,y:200,z:0});
    assert.ok(!body.isSleeping);
    advance(1);
    assert.ok(body.location.y>start.y);
    advance(70);
    assert.ok(body.isSleeping);
    const center=body.localPointToWorld(body.getCenterOfMass());
    runtime.createBody(dimension,{
      collider:{type:"box",halfExtents:{x:.4,y:.4,z:.4}},
      location:{...center,y:center.y+1.6},velocity:{x:0,y:-4,z:0},mass:1,visual:false
    });
    advance(6);
    assert.ok(!body.isSleeping);
  }
});

test("non-solid leaves preserve sleep and new water applies buoyancy on the first step", () => {
  for (const steps of [1, 3]) {
    const { body, dimension, runtime, edits, air, advance } = restingLog(steps);
    const location = { x: 4, y: 0, z: 4 };
    const leaf = { typeId: "minecraft:oak_leaves", isAir: false };
    const water = {
      typeId: "minecraft:water", isAir: false, isLiquid: true,
      permutation: { getAllStates: () => ({ liquid_depth: 0 }) }
    };
    body.setBuoyancyPoints([{
      localLocation: body.worldPointToLocal({ x: 4.1, y: .5, z: 4.1 }),
      volume: 15
    }]);
    for (const block of [leaf, air, water]) {
      edits.set("4,0,4", block);
      runtime.invalidateWorldMeshBatch(dimension, [location]);
      advance(1);
      assert.equal(body.isSleeping, block !== water);
    }
    assert.ok(body.velocity.y > .1, "the first step after a fluid wake must include buoyancy");
  }
});

test("a restored sleeper retries its first terrain scan without waking, then notices lost support", () => {
  for (const steps of [1, 3]) {
    const runtime = new kernel.CannonKernelRuntime({
      fixedTimeStep: 1 / (20 * steps), tickSteps: steps,
      worldMeshCache: true, worldMeshWaitForMissingChunks: steps === 1
    });
    const dimension = dimensionWithLoadSwitch();
    const body = runtime.createBody(dimension, {
      collider: { type: "box", halfExtents: { x: .5, y: .5, z: .5 } },
      location: { x: -3.5, y: 0, z: -3.5 }, mass: 1, visual: false
    });
    body.sleep();
    const start = body.location;
    for (let tick = 0; tick < 50; tick++) {
      if (tick === 8) dimension.loaded = true;
      runtime.step();
      assert.ok(body.isSleeping);
      assert.deepEqual(body.location, start);
    }
    dimension.getBlock = () => ({ isAir: true, typeId: "minecraft:air" });
    runtime.invalidateWorldMeshBatch(dimension, [{ x: -4, y: -1, z: -4 }]);
    runtime.step();
    assert.ok(!body.isSleeping && body.velocity.y < 0);
  }
});

test("low quality waits without losing velocity, then resumes when all chunks build", () => {
  const runtime = new kernel.CannonKernelRuntime({
    fixedTimeStep: 1 / 20,
    tickSteps: 1,
    worldMeshCache: true,
    worldMeshWaitForMissingChunks: true
  });
  const dimension = dimensionWithLoadSwitch();
  const body = createBody(runtime, dimension);
  const start = body.location;
  body.setVelocity({ x: 1.25, y: -2, z: .5 });
  body.setAngularVelocity({ x: .2, y: 0, z: -.1 });
  runtime.step();
  assert.equal(body.isSleeping, false, "a cache wait must remain active to gameplay");
  assert.deepEqual(body.location, start, "waiting body must not integrate");
  assert.deepEqual(body.velocity, { x: 1.25, y: -2, z: .5 });
  assert.deepEqual(body.angularVelocity, { x: .2, y: 0, z: -.1 });

  dimension.loaded = true;
  runtime.step();
  assert.ok(body.location.x > start.x, "velocity must resume after chunk build");
  assert.ok(body.location.y < start.y, "gravity must resume after chunk build");
  assert.ok(body.isActive);
});

test("an impact in an active chunk cannot unpause a neighbor or damp its stored momentum", () => {
  const runtime = impactRuntime(1);
  const air = { isAir: true, typeId: "minecraft:air" };
  let loaded = false;
  const dimension = { id: "test:boundary", getBlock({ x }) {
    if (x >= 8 && !loaded) throw new Error("unloaded");
    return air;
  } };
  const paused = fallingCube(runtime, dimension, 4, 6.5, { x: 1, y: 0, z: 0 });
  paused.setAngularVelocity({ x: 0, y: .2, z: 0 });
  const start = paused.location;
  const other = fallingCube(runtime, dimension, 4, 5.51, { x: 3, y: 0, z: 0 });
  other.teleport({ ...start, x: 5.51 });
  let impacts = 0;
  runtime.afterEvents.collision.subscribe(() => impacts++);
  for (let i = 0; i < 6; i++) {
    runtime.step();
    assert.ok(runtime.isBodyWorldMeshWaiting(paused.id));
    assert.equal(runtime.getStats().sleepingBodyCount, 0);
    assert.deepEqual(paused.location, start);
    assert.equal(paused.velocity.x, 1);
    assert.equal(paused.angularVelocity.y, .2);
  }
  assert.ok(impacts > 0);
  other.remove();
  loaded = true;
  for (let i = 0; i < 10 && runtime.isBodyWorldMeshWaiting(paused.id); i++) runtime.step();
  assert.ok(paused.location.x > start.x && paused.velocity.x > .99);
});

test("switching from low to high quality releases a cache wait", () => {
  const runtime = new kernel.CannonKernelRuntime({
    fixedTimeStep: 1 / 20,
    tickSteps: 1,
    worldMeshCache: true,
    worldMeshWaitForMissingChunks: true
  });
  const dimension = dimensionWithLoadSwitch();
  const body = createBody(runtime, dimension);
  const start = body.location;
  body.setVelocity({ x: 0, y: -1, z: 0 });
  runtime.step();
  assert.deepEqual(body.location, start);

  runtime.configure({
    fixedTimeStep: 1 / 60,
    tickSteps: 3,
    worldMeshWaitForMissingChunks: false
  });
  runtime.step();
  assert.ok(body.location.y < start.y, "high quality must resume while cache is missing");
  assert.equal(body.isSleeping, false);
});

test("high quality keeps moving while a missing cache build is pending", () => {
  const runtime = new kernel.CannonKernelRuntime({
    fixedTimeStep: 1 / 60,
    tickSteps: 3,
    worldMeshCache: true,
    worldMeshWaitForMissingChunks: false
  });
  const dimension = dimensionWithLoadSwitch();
  const body = createBody(runtime, dimension);
  const start = body.location;
  runtime.step();
  assert.ok(body.location.y < start.y, "high quality uses the agreed delayed-cache path");
});

test("high quality event invalidation rebuilds referenced cache chunks", () => {
  const runtime = new kernel.CannonKernelRuntime({
    fixedTimeStep: 1 / 60,
    tickSteps: 3,
    worldMeshCache: true,
    worldMeshWaitForMissingChunks: false
  });
  const dimension = dimensionWithLoadSwitch();
  dimension.loaded = true;
  createBody(runtime, dimension);

  // The first step populates the active chunk set for the body.
  runtime.step();
  assert.equal(runtime.hasPendingWorldMeshBuilds(), false);

  // Event driven invalidation must immediately enqueue the referenced chunks
  // at high priority instead of waiting for the periodic audit.
  runtime.invalidateWorldMeshBatch(dimension, [{ x: .5, y: 0, z: .5 }]);
  assert.equal(runtime.hasPendingWorldMeshBuilds(), true);
  runtime.step();
  assert.equal(runtime.hasPendingWorldMeshBuilds(), false);
});

test("full tensor responds to off-axis impulse and rotates with the body", () => {
  const runtime = new kernel.CannonKernelRuntime();
  const body = createBody(runtime, dimensionWithLoadSwitch());
  const tensor = { m00:2,m01:1,m02:0,m10:1,m11:2,m12:0,m20:0,m21:0,m22:3 };
  body.setInertiaTensor(tensor);
  const impulse = () => {
    const center = body.localPointToWorld(body.getCenterOfMass());
    body.applyImpulseAt({...center,y:center.y+1},{x:0,y:0,z:1});
  };
  impulse();
  assert.ok(Math.abs(body.angularVelocity.y + 1/3) < 1e-8);
  body.setAngularVelocity({x:0,y:0,z:0});
  body.setRotation({x:0,y:0,z:90});
  impulse();
  assert.ok(Math.abs(body.angularVelocity.y - 1/3) < 1e-8);
  assert.throws(() => body.setInertiaTensor({...tensor,m00:0}), RangeError);
});

test("gravity is independent of tilt and honors explicit gravity scales at both tick rates", () => {
  const dimension = dimensionWithLoadSwitch();
  dimension.loaded = true;
  for (const steps of [1, 3]) {
    const runtime = new kernel.CannonKernelRuntime({
      fixedTimeStep: 1 / (20 * steps), tickSteps: steps, linearDamping: 0
    });
    const samples = [];
    for (const angle of [0, 60, 90, 180]) {
      for (const gravityScale of [undefined, 0, .5, 2]) {
        const body = runtime.createBody(dimension, {
          collider: { type: "box", halfExtents: { x: .5, y: 1, z: .5 } },
          location: { x: samples.length * 3, y: 5, z: 0 },
          rotation: { x: angle, y: 0, z: 0 }, gravityScale, mass: 2, visual: false
        });
        samples.push({ angle, gravityScale, body });
      }
    }
    runtime.step();
    for (const { angle, gravityScale, body } of samples) {
      const expected = -11 / 20 * (gravityScale ?? 1);
      assert.ok(Math.abs(body.velocity.y - expected) < 1e-8,
        `${steps} substeps, ${angle}°, gravity scale ${gravityScale}: ${body.velocity.y}`);
    }
  }
});
