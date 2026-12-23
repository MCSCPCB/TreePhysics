import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import input from "./input-fixture.cjs";
import save from "./save-fixture.cjs";

const source = buildSync({
  stdin: { contents: `
    export * from './src/content/tree/contraption/EditTopology';
    export { rayTouchesChanges } from './src/content/contraption/interaction/OutlineController';
    export * from './src/render/contraption/shared/PoseHistory';
    export * from './src/physics/contraption/Mass';`,
    loader: "ts", resolveDir: process.cwd() },
  bundle: true, write: false, platform: "node", external: ["@minecraft/*"], format: "cjs"
}).outputFiles[0].text;
const api = {};
new Function("module", "require", source)(api, () => ({}));
const { TreeEditTopologyIndex, PoseHistory, toLocal, computeContraptionMassProperties } = api.exports;
const zero = { x: 0, y: 0, z: 0 };
const cell = (x, y, z, typeId = "minecraft:oak_log") => ({ localLocation: { x, y, z }, typeId, mass: 1 });

test("corner logs stay connected, corner chests do not, local and full plans agree", () => {
  for (const [type, count] of [["minecraft:oak_log", 1], ["minecraft:chest", 2]]) {
    const blocks = [cell(0,0,0), cell(1,1,0), cell(1,1,1,type)];
    for (const fast of [true,false]) {
      const index = new TreeEditTopologyIndex(blocks, fast);
      const snapshots = new Map(blocks.map(block => [Object.values(block.localLocation).join(","), {
        typeId:block.typeId, location:block.localLocation, states:{},
        kind:block.typeId === "minecraft:chest" ? "block" : "log"
      }]));
      const plan = index.createPlanAfterRemoving([blocks[1].localLocation], snapshots);
      assert.equal(plan.components.length, count);
    }
  }
});

test("cell inertia includes products and intrinsic inertia, reversible edits", () => {
  const { inertia, mass } = computeContraptionMassProperties([cell(-1,-1,0),cell(1,1,0)]);
  const tensor = inertia.centered(mass, zero);
  assert.equal(tensor.m01, -2);
  assert.ok(Math.abs(tensor.m22 - 13/3) < 1e-10);
  inertia.add({x:1,y:1,z:0}, -1);
  const one = inertia.centered(1, {x:-1,y:-1,z:0});
  assert.ok(Math.abs(one.m11 - 1/6) < 1e-10);
  assert.equal(one.m01, 0);
});

test("subtrees inherit three poses, same-hemisphere quaternions and swept bounds", () => {
  let command;
  const dim = { runCommand(text) { command = text; return {successCount:1}; } };
  const parent = new PoseHistory(1), child = new PoseHistory(2);
  child.includeCell({x:4,y:0,z:0});
  for (let tick = 0; tick < 3; tick++) parent.sample(tick, {...zero,x:tick}, {...zero,w:tick===1?-1:1});
  child.inherit(parent);
  child.sample(2, {...zero,x:2}, {...zero,w:1});
  child.publish(dim,zero,2);
  assert.deepEqual(toLocal(child.display, zero), zero);
  assert.match(command,/v.tp_x0=-2;/);
  assert.match(command,/v.tp_x1=-1;/);
  assert.match(command,/v.tp_qw1=1;/);
  assert.ok(child.bounds.min.z <= -4 && child.bounds.max.x >= 6);
  child.sample(3, {...zero,x:3}, {...zero,w:1});
  assert.equal(child.display.origin.x,1);
});

for (const mode of input.modes) {
  test(`${mode} honey bottles drag on hit and allow drinking on a miss`, () => {
    const f = input.fixture(mode);
    f.b.item = { typeId: "minecraft:honey_bottle",
      getComponent: id => id === "minecraft:food" ? { canAlwaysEat: true } : undefined };
    assert.equal(f.act("IE"), "xx");
    assert.ok(f.drag());
    f.tick();
    assert.equal(f.act("EI"), "xx");
    assert.ok(!f.drag());
    f.b.wall = true;
    f.tick();
    assert.equal(f.act("I"), "o");
    assert.ok(!f.drag());
  });

  test(`${mode} slime input has priority over another player's open inventory`, () => {
    for (const gesture of ["E", "I", "EI", "IE", "EE", "II", "EII"]) {
      const f = input.fixture(mode);
      assert.equal(f.act(gesture), "x".repeat(gesture.length));
      assert.ok(f.drag());
      f.tick();
      assert.equal(f.act(gesture), "x".repeat(gesture.length));
      assert.ok(!f.drag());
    }
  });
}

test("each drag follows its own cell, including a pure chest, replacing a cell releases it", () => {
  const f = input.fixture();
  f.act("I"); f.act("I",f.d);
  const {left,right} = f.split();
  assert.ok(f.drag(f.b,left) && f.drag(f.d,right));
  assert.ok(!f.drag(f.b,right) && !f.drag(f.d,left));
  left.blocks.set(0,{...left.blocks.get(0)});
  f.tick(); f.step();
  assert.ok(!f.drag(f.b,left) && f.drag(f.d,right));
});

test("a new wall occludes an otherwise cached ray", () => {
  const f = input.fixture();
  f.act("I-I-");
  f.b.wall = true;
  f.act("I");
  assert.ok(!f.drag());
});

test("a wall on only the live ray prevents a delayed display grab in every input mode", () => {
  for (const mode of input.modes) {
    const f = input.fixture(mode);
    const cast = f.parent.raycast;
    f.parent.raycast = (...args) => {
      const hit = cast(...args);
      if (hit) return {...hit,displayLocation:hit.location,location:{...hit.location,x:hit.location.x+.8}};
    };
    let blocked = true, count = 0;
    f.b.dimension.getBlockFromRay = (origin, dir, opts) => {
      count++;
      assert.ok(dir.x > .1 && opts.maxDistance > 3);
      return blocked ? {} : undefined;
    };
    f.act("I");
    assert.ok(count && !f.drag());
    blocked = false;
    f.tick();
    f.act("I");
    assert.ok(f.drag());
  }
});

test("terrain invalidation covers both finite rays without evicting neighboring views", () => {
  const result = {origin:{x:.25,y:.5,z:-4},hit:{
    displayLocation:{x:.25,y:.5,z:0}, location:{x:1.6,y:.5,z:0}
  }};
  const touches = (x,y,z) => api.exports.rayTouchesChanges(result,[{x,y,z}]);
  assert.ok(touches(0,0,-1) && touches(1,0,-1));
  assert.ok(!touches(1,0,-4) && !touches(0,0,1) && !touches(0,1,-2));
});

test("hive harvest accepts a native block event alone and coalesces item use", () => {
  for (const item of ["minecraft:shears", "minecraft:glass_bottle"]) {
    for (const both of [false,true]) {
      const f = input.fixture();
      const block = f.parent.blocks.get(0);
      block.typeId = "minecraft:bee_nest";
      f.b.item = {typeId:item, amount:1};
      let harvests = 0;
      f.input.useTreeItem = (_,tree,hit) => {
        assert.equal(tree,f.parent);
        assert.equal(hit,block);
        harvests++;
      };
      const event = { player:f.b, itemStack:f.b.item, block:{ getComponent() {} }, cancel:false };
      f.before.playerInteractWithBlock.fire(event);
      assert.equal(event.cancel,true);
      if (both) assert.equal(f.act("I"),"x");
      f.flush();
      assert.equal(harvests,1);
    }
  }
});

test("tree tools coalesce both input orders, target hanging plants and reject stale gestures", () => {
  for (const mode of input.modes) {
    for (const [tool, target] of [["copper_axe","oak_wood"], ["bone_meal","mangrove_propagule"]]) {
      for (const cancel of ["none","slot","turn","sneak","split"]) {
        const f = input.fixture(mode);
        const block = f.parent.blocks.get(0);
        block.typeId = `minecraft:${target}`;
        block.visual = { renderer: tool === "bone_meal" ? "attachment_fragment" : "log_fragment" };
        const raycast = f.parent.raycast.bind(f.parent);
        f.parent.raycast = (o,d,m,opts) => {
          if (tool === "bone_meal" && opts.ignorePassableBlocks) return;
          return raycast(o,d,m,opts);
        };
        f.b.item = {typeId:`minecraft:${tool}`,amount:2};
        let uses = 0;
        f.input.useTreeItem = (player, tree, hit) => {
          assert.equal(player,f.b);
          assert.equal(tree,f.parent);
          assert.equal(hit,block);
          uses++;
        };
        const event = {player:f.b,itemStack:f.b.item,block:{getComponent() {}},cancel:false};
        if (mode === "Touch") f.before.playerInteractWithBlock.fire(event);
        assert.equal(f.act("I"), "x");
        if (mode !== "Touch") f.before.playerInteractWithBlock.fire(event);
        assert.ok(event.cancel);
        if (cancel === "slot") f.b.selectedSlotIndex = 1;
        if (cancel === "turn") f.b.dir = {x:1,y:0,z:0};
        if (cancel === "sneak") f.b.isSneaking = true;
        if (cancel === "split") f.split();
        f.flush();
        assert.equal(uses,cancel === "none" ? 1 : 0);
      }
    }
  }
});

test("standing tools can acquire the native air proxy before the first click without sneaking", () => {
  for (const mode of input.modes) {
    const f = input.fixture(mode,false);
    const block = f.parent.blocks.get(0);
    block.typeId = "minecraft:oak_log";
    block.visual = {renderer:"log_fragment",state:2};
    f.b.item = {typeId:"minecraft:iron_axe",amount:1};
    const air = {}, writes = [];
    const cell = {typeId:"minecraft:air",isAir:true,permutation:air,
      setPermutation(value) {
        this.isAir = value === air;
        this.typeId = this.isAir ? "minecraft:air" : "treephysics:interaction_target";
        writes.push(this.typeId);
      }};
    f.b.dimension.getBlock = ()=>cell;
    f.input.tick(f.system.currentTick,false);
    assert.equal(writes.length,0);
    f.input.tick(f.system.currentTick+=2,true);
    assert.deepEqual(writes,["treephysics:interaction_target"]);
    f.b.dir = {x:1,y:0,z:0};
    f.input.tick(++f.system.currentTick,true);
    assert.deepEqual(writes,["treephysics:interaction_target","minecraft:air"]);
  }
});

test("a same-tick reopen cancels the delayed sound and a missing close source releases the last viewer", () => {
  const f = input.fixture();
  f.b.item = undefined;
  f.tick();
  assert.equal(f.act("E", f.b), "o");
  f.closed(f.a); f.opened(f.b); f.flush();
  assert.ok(!f.log.includes("random.chestclosed"));
  f.after.entityContainerClosed.fire({entity:f.entity,closeSource:{}});
  f.flush();
  assert.ok(f.log.includes("random.chestclosed"));
});

test("legacy tilt timers are accepted on reload and dropped when saving a tree or a replayed edit", () => {
  const { state, structure, journal } = save.data("T", true);
  const tree = { ...structure, ...state };
  const legacy = { ...tree, tiltGravityTicks: 400 };
  assert.ok(save.base.isSerializedContraption(legacy));
  assert.deepEqual(save.base.splitSerializedContraption(legacy), { state, structure });
  const edited = save.base.applySerializedContraptionEditJournal(tree, journal);
  journal.entries[0].state.tiltGravityTicks = 237;
  assert.ok(save.base.isSerializedContraptionEditJournal(journal));
  const replayed = save.base.applySerializedContraptionEditJournal(legacy, journal);
  assert.ok(save.base.isSerializedContraption(replayed));
  assert.deepEqual(save.base.splitSerializedContraption(replayed), save.base.splitSerializedContraption(edited));
});

test("96 single-read faults preserve both native inventories and every stored byte", () => {
  for (const kind of ["manifest", "structure", "state", "journal"]) {
    for (const which of ["first", "last", "index"]) {
      for (const fault of ["throw", "absent", "corrupt", "truncate"]) {
        for (const early of [false,true]) {
          const result = save.simulate({kind,which,fault,early});
          assert.equal(result.hit, 1);
          assert.equal(result.err, undefined);
          assert.equal(result.writes, 0);
          assert.equal(result.removed, "-");
          assert.ok(result.boxes.every(box => box.isValid));
        }
      }
    }
  }
});

function recoveryWorld() {
  const map = new Map(), structures = new Set();
  const dimension = {
    id:"minecraft:overworld", getBlock:()=>({isAir:true}), getEntities:()=>[], playSound(){}
  };
  const world = {
    getDimension:()=>dimension, getAllPlayers:()=>[{dimension,location:zero}],
    getDynamicProperty:key=>map.get(key),
    structureManager:{get:id=>structures.has(id),delete:id=>structures.delete(id)}
  };
  const target = {
    getDynamicPropertyIds:()=>[...map.keys()],getDynamicProperty:key=>map.get(key),
    setDynamicProperty(key,value) {
      if (value===undefined) map.delete(key);
      else map.set(key,value);
    }
  };
  const server = new Proxy({world,system:{currentTick:7,run(){},runTimeout(){}}},
    {get:(t,k)=>t[k]??=new Proxy({},{get:(_,v)=>v})});
  const module = {};
  new Function("module","exports","require",save.code)(module,{},()=>server);
  const {L,C,Store} = module.exports;
  const store = suffix=>new Store("tp"+suffix,128,target);
  const open = () => {
    const chestStorage = new C();
    const lifecycle = new L({store:store(""),chestStorage,crossDomain:true,configureDimension:()=>({})});
    lifecycle.initialize();
    return {lifecycle,chestStorage};
  };
  function write(id,edit) {
    const tree = save.data(id,false);
    edit(tree);
    const ids = store("_manifest").load()?.contraptionIds ?? [];
    store(`_tree_${id}_structure`).saveWithResult(tree.structure);
    store(`_tree_${id}_state`).saveWithResult(tree.state);
    store("_manifest").saveWithResult({contraptionIds:[...ids,id]});
  }
  function loadBox(c,id,storageId="box"+id,x=1) {
    const props = {"treephysics:storage_id":storageId,"treephysics:storage_owner":id,
      "treephysics:storage_location":{...zero,x}};
    const box = {id:storageId,typeId:"treephysics:chest",dimension,isValid:true,kills:0,
      getDynamicProperty:key=>props[key],teleport(){},triggerEvent(){},
      kill(){this.kills++;this.isValid=false;return true;}};
    c.handleEntityLoad(box);
    return box;
  }
  return {map,structures,world,dimension,target,store,open,write,loadBox};
}

test("a late inventory blocks only its own pending settlement, including across a reload", () => {
  const f = recoveryWorld();
  for (const id of ["T","U"]) f.write(id,({state})=>{
    state.automaticLifecyclePaused=true;
    state.pendingSettlement=true;
  });
  const {lifecycle,chestStorage} = f.open();
  const healthy = f.loadBox(chestStorage,"U");
  lifecycle.tick(7);
  assert.equal(healthy.kills,1);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,["T"]);
  assert.equal(f.store("_tree_T_structure").load().chestStorages[0].storageId,"boxT");
  const resumed = f.open();
  resumed.lifecycle.tick(8);
  const late = f.loadBox(resumed.chestStorage,"T");
  resumed.lifecycle.tick(9);
  assert.equal(late.kills,0);
  resumed.lifecycle.tick(28);
  resumed.lifecycle.tick(48);
  assert.equal(late.kills,1);
  assert.equal(healthy.kills,1);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,[]);
});

test("crossing the loaded boundary retires live bodies even if one chest arrives later", () => {
  const f = recoveryWorld(), {lifecycle,chestStorage} = f.open();
  const players = f.world.getAllPlayers();
  f.world.getAllPlayers=()=>[];
  const actors = ["T","U"].map((id,index)=>{
    const {structure} = save.data(id,false);
    const body = {dimension:{id:f.dimension.id,dimension:f.dimension},location:zero,velocity:zero,
      angularVelocity:zero,isSleeping:false,getRotation:()=>zero,getAabb:()=>({min:zero,max:zero}),
      localPointToWorld:p=>p};
    const tree = {id:index+1,body,isValid:true,visualEntityIds:[],savedVisualEntityIds:[],
      blocks:structure.blocks,getBlockAtLocalLocation:p=>structure.blocks[p.x],
      detachPersistentEntity(){},removeEmptyPersistentEntityCarriers(){},remove(){this.isValid=false;}};
    lifecycle.register(tree,structure.snapshots.map(e=>e.snapshot),zero,{
      chestStorages:structure.chestStorages,persistenceId:id,sleepTimeoutTicks:60
    });
    return tree;
  });
  const healthy = f.loadBox(chestStorage,"U");
  lifecycle.tick(7);
  assert.ok(actors.every(tree=>!tree.isValid));
  assert.equal(healthy.kills,1);
  assert.equal(f.store("_tree_T_state").load().pendingSettlement,true);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,["T"]);
  f.world.getAllPlayers=()=>players;
  const late = f.loadBox(chestStorage,"T");
  lifecycle.tick(27);
  assert.equal(late.kills,1);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,[]);
});

test("a chest unloading after preflight cannot strand an already dropped inventory on reload", () => {
  const f = recoveryWorld(), localLocation={...zero,x:2};
  f.write("T",({state,structure})=>{
    state.pendingSettlement=true;
    structure.chestStorages.push({storageId:"second",localLocation});
    structure.blocks.push({typeId:"minecraft:chest",localLocation});
    structure.snapshots.push({localLocation,snapshot:{...structure.snapshots[1].snapshot,location:localLocation}});
  });
  const {lifecycle,chestStorage}=f.open();
  const first=f.loadBox(chestStorage,"T"), second=f.loadBox(chestStorage,"T","second",2);
  second.teleport=()=>{second.isValid=false;throw Error("unloaded");};
  lifecycle.tick(7);
  assert.equal(first.kills,1);
  assert.equal(second.kills,0);
  assert.deepEqual(f.store("_tree_T_structure").load().chestStorages,[{storageId:"second",localLocation}]);
  const resumed=f.open(), late=f.loadBox(resumed.chestStorage,"T","second",2);
  resumed.lifecycle.tick(8);
  assert.equal(late.kills,1);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,[]);
});

function firstTree(lifecycle,dimension) {
  const id = lifecycle.allocateContraptionId();
  const body = {dimension,location:zero,velocity:zero,angularVelocity:zero,isSleeping:false,
    getRotation:()=>zero,getAabb:()=>({min:zero,max:zero})};
  const tree = {id:1,body,isValid:true,visualEntityIds:[],savedVisualEntityIds:[],blocks:[cell(0,0,0)]};
  const log = {kind:"log",location:zero,typeId:"minecraft:oak_log",states:{pillar_axis:"y"}};
  lifecycle.register(tree,[log],zero,{persistenceId:id,sourceCommitted:false,sleepTimeoutTicks:60});
  lifecycle.commitRegistration(tree);
  return id;
}

test("a failed first write never blocks initialization on the next world load", () => {
  for (const [suffix,skip] of [["_structure_active",0],["_state_active",0],["_manifest_active",0],
    ["_manifest_active",1],["_structure_g_",0]]) {
    const f = recoveryWorld(), set = f.target.setDynamicProperty;
    let hits = 0;
    f.target.setDynamicProperty = (key,value) => {
      if (value!==undefined && key.includes(suffix) && hits++===skip) throw Error("interrupted");
      set(key,value);
    };
    assert.throws(()=>firstTree(f.open().lifecycle,f.dimension),/persist/);
    f.target.setDynamicProperty = set;
    assert.ok(hits>skip);
    const id = firstTree(f.open().lifecycle,f.dimension);
    assert.deepEqual(f.store("_manifest").load().contraptionIds,[id]);
    assert.equal(f.store(`_tree_${id}_state`).load().sourceCommitted,true);
  }
});

test("a reported write failure after the active pointer changed preserves the committed generation", () => {
  const f=recoveryWorld(), set=f.target.setDynamicProperty;
  f.target.setDynamicProperty=(key,value)=>{
    set(key,value);
    if (value!==undefined && key.endsWith("_active")) throw Error("after write");
  };
  const id=firstTree(f.open().lifecycle,f.dimension);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,[id]);
  assert.equal(f.store(`_tree_${id}_state`).load().sourceCommitted,true);
});

test("only unpublished chunks are safe to ignore when the world index is missing", () => {
  const f = recoveryWorld();
  f.map.set("tp_tree_abc_7_1_state_g_abc_1_0","fragment");
  f.map.set("tp_manifest_g_abc_1_0","partial");
  assert.ok(f.open().lifecycle.allocateContraptionId());
  for (const key of ["tp_tree_abc_7_1_state_active","tp_manifest_active","tp_unknown"]) {
    f.map.set(key,"unexpected");
    const before = new Map(f.map);
    assert.throws(()=>f.open().lifecycle.allocateContraptionId(),/manifest is unreadable/);
    assert.deepEqual(f.map,before);
    f.map.delete(key);
  }
});

test("an interrupted first registration already has a durable empty index before the first tree pointer", () => {
  const f = recoveryWorld(), set = f.target.setDynamicProperty;
  let interrupted;
  f.target.setDynamicProperty = (key,value) => {
    set(key,value);
    if (key.endsWith("_structure_active")) interrupted=new Map(f.map);
  };
  firstTree(f.open().lifecycle,f.dimension);
  f.map.clear();
  for (const [key,value] of interrupted) f.map.set(key,value);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,[]);
  assert.ok(firstTree(f.open().lifecycle,f.dimension));
});

test("cancelled felling discards only its own nest copies and retries a blocked deletion", () => {
  const f = recoveryWorld(), a="treephysics:nest_a", b="treephysics:nest_b", other="treephysics:nest_c";
  const releasing="treephysics:nest_releasing";
  for (const id of [a,b,other,releasing]) f.structures.add(id);
  f.map.set(`${releasing}_release`,"reserved");
  f.write("T",({state,structure})=>{
    state.sourceCommitted=false;
    structure.chestStorages=[];
    structure.blocks[1].typeId="minecraft:bee_nest";
    const entry = structure.snapshots[1];
    Object.assign(entry.snapshot,{kind:"attachment",typeId:"minecraft:bee_nest",nestStructure:a});
    structure.detachedAttachments=[b,releasing].map((nestStructure,i)=>{
      const location={...zero,x:2+i};
      return {localLocation:location,snapshot:{...entry.snapshot,location,nestStructure}};
    });
  });
  f.dimension.getBlock=p=>({typeId:p.x?"minecraft:bee_nest":"minecraft:oak_log"});
  let blocked=true;
  f.world.structureManager.delete=id=>{
    if (blocked && id===b) throw Error("busy");
    return f.structures.delete(id);
  };
  const {lifecycle} = f.open();
  const read = f.dimension.getBlock;
  f.dimension.getBlock=p=>p.x===2 ? undefined : read(p);
  lifecycle.tick(7);
  assert.equal(f.structures.size,4);
  f.dimension.getBlock=read;
  lifecycle.tick(27);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,["T"]);
  blocked=false;
  f.open().lifecycle.tick(47);
  assert.deepEqual(f.store("_manifest").load().contraptionIds,[]);
  assert.deepEqual(f.structures,new Set([other,releasing]));
});
