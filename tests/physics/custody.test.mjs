import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";

const code = buildSync({
  stdin: { contents: `
    export * from './src/content/player/PlacementItemStorage';
    export * from './src/content/contraption/interaction/ContainerInteraction';
    export * from './src/content/tree/contraption/Nest';
    export * from './src/storage/ContraptionSerialization';
    export * from './src/storage/DynamicPropertyJsonStore';`,
    loader: "ts", resolveDir: process.cwd() },
  bundle: true, write: false, platform: "node", external: ["@minecraft/*"], format: "cjs"
}).outputFiles[0].text;
const zero = { x:0,y:0,z:0 };
function setup() {
  const api = {}, queue = [], actors = new Map();
  const world = { getEntity: id => actors.get(id) };
  const system = { run: fn => queue.push(fn), runTimeout: fn => queue.push(fn) };
  new Function("module", "require", code)(api, () => ({world,system}));
  const dimension = { id:"test", isChunkLoaded: () => true, spawnEntity(typeId) { return actor(typeId); } };
  function actor(typeId) {
    const id = `e${actors.size}`, props = new Map(), contents = [];
    const container = {
      size: 2, getItem: slot => contents[slot], setItem(slot,item) { contents[slot] = item; },
      swapItems(i,j,other) {
        const value = other.getItem(j);
        other.setItem(j,contents[i]); contents[i] = value;
      }
    };
    const entity = {
      id, typeId, isValid:true, dimension, location:zero, container, kills:0,
      getDynamicProperty: key => props.get(key), setDynamicProperty: (key,value) => props.set(key,value),
      getComponent: key => key === "minecraft:inventory" ? {container} : undefined,
      triggerEvent() {}, teleport(point) { this.location = point; },
      kill() { this.kills++; this.isValid = false; return true; },
      remove() { this.isValid = false; }
    };
    actors.set(id,entity);
    return entity;
  }
  function box(owner, cell) {
    const entity = actor("treephysics:chest");
    entity.setDynamicProperty("treephysics:storage_id",entity.id);
    entity.setDynamicProperty("treephysics:storage_owner",owner);
    entity.setDynamicProperty("treephysics:storage_location",cell);
    return { entity, binding: {storageId:entity.id,localLocation:cell} };
  }
  return { ...api.exports, actor, dimension, actors, box, world, flush() { for (const fn of queue.splice(0)) fn(); } };
}

test("placement exchange survives script reload, occupied slot, full inventory and retry", () => {
  const f = setup(), player = f.actor("minecraft:player");
  const original = {typeId:"minecraft:chest",amount:8,nameTag:"real",lore:["hello"]};
  const proxy = {typeId:f.PLACEMENT_CARRIER_ITEM_TYPE_ID,amount:8};
  player.container.setItem(0, original);
  const open = () => new f.PlacementItemStorage({},()=>{});
  assert.equal(open().swap(player,0,proxy), original);
  assert.equal(player.container.getItem(0), proxy);
  assert.equal(open().swap(player,0,proxy),undefined);
  const other = {typeId:"minecraft:stone"};
  player.container.setItem(0,other); player.container.setItem(1,other);
  assert.equal(open().restore(player),false);
  player.container.setItem(1,undefined);
  assert.equal(open().restore(player),true);
  assert.equal(player.container.getItem(0), other);
  assert.equal(player.container.getItem(1), original);
  assert.equal(open().restore(player),true);
  assert.equal(f.actors.get("e1").container.getItem(0),undefined);
});

test("a late second inventory and a failed second kill never duplicate the first drop", () => {
  const f = setup(), controller = new f.ContraptionContainerInteractionController();
  const a = f.box("tree",zero), b = f.box("tree",{...zero,y:1});
  const bindings = [a.binding,b.binding];
  controller.registerSavedBindings("tree",bindings);
  controller.handleEntityLoad(a.entity);
  const settle = () => controller.settleStorages("tree",bindings,f.dimension,v=>v);
  assert.throws(settle,/unavailable/);
  assert.equal(a.entity.kills,0);
  const kill = b.entity.kill; b.entity.kill = () => false;
  controller.handleEntityLoad(b.entity);
  assert.throws(settle,/native inventory settlement/);
  b.entity.kill = kill;
  settle(); f.flush();
  assert.equal(a.entity.kills,1);
  assert.equal(b.entity.kills,1);
});

test("committed removals complete independently on late load and transient kill failure", () => {
  const f = setup(), controller = new f.ContraptionContainerInteractionController();
  const a = f.box("tree",zero), b = f.box("tree",{...zero,y:1});
  const bindings = [a.binding,b.binding];
  controller.registerSavedBindings("tree",bindings);
  controller.handleEntityLoad(a.entity);
  const kill = a.entity.kill;
  a.entity.kill = () => false;
  controller.settleRemovedStorages("tree",bindings,f.dimension,p => ({...p,x:11}));
  a.entity.kill = kill;
  controller.handleEntityLoad(b.entity);
  f.flush(); f.flush();
  assert.equal(a.entity.kills,1);
  assert.equal(b.entity.kills,1);
  assert.equal(a.entity.location.x,11);
  assert.equal(b.entity.location.y,1 - 0.875/2);
});

test("a temporarily unreadable save defers an already loaded orphan", () => {
  const f = setup(), controller = new f.ContraptionContainerInteractionController();
  const {entity} = f.box("orphan",zero);
  let readable = false;
  controller.handleEntityLoad(entity);
  controller.completeSavedBindingRegistration(() => readable);
  f.flush();
  assert.equal(entity.kills,0);
  readable = true;
  controller.recheckOrphans();
  assert.equal(entity.kills,0);
  f.flush();
  assert.equal(entity.kills,1);
});

test("only a twice-confirmed orphan dies at its original location", () => {
  for (const late of [false,true]) for (const protectedOnRetry of [false,true]) {
    const f = setup(), controller = new f.ContraptionContainerInteractionController();
    const {entity} = f.box("orphan",zero);
    let checks = 0;
    if (!late) controller.handleEntityLoad(entity);
    controller.completeSavedBindingRegistration(() => ++checks === 1 || !protectedOnRetry);
    if (late) controller.handleEntityLoad(entity);
    assert.equal(entity.kills,0);
    f.flush();
    assert.equal(entity.kills,protectedOnRetry ? 0 : 1);
    assert.equal(entity.location,zero);
  }
});

test("the split manifest recovers a lagging native owner in either load order", () => {
  for (const late of [false,true]) {
    const f = setup(), controller = new f.ContraptionContainerInteractionController();
    const {entity,binding} = f.box("parent",zero);
    if (!late) controller.handleEntityLoad(entity);
    controller.registerSavedBindings("child",[{...binding,previousOwnerId:"parent"}]);
    if (late) controller.handleEntityLoad(entity);
    assert.equal(entity.getDynamicProperty("treephysics:storage_owner"),"child");
    assert.ok(entity.isValid);
  }
});

test("a native chest can miss consecutive splits, including a reload in either load order", () => {
  for (const mode of ["live","entity-first","manifest-first"]) {
    const f = setup(), c = new f.ContraptionContainerInteractionController();
    const {entity,binding} = f.box("A",zero);
    const item = {typeId:"minecraft:diamond",amount:13};
    entity.container.setItem(0,item);
    const tree = id => ({
      id,isValid:true,body:{dimension:f.dimension},detachPersistentEntity(){},
      getBlockAtLocalLocation:()=>({typeId:"minecraft:chest"})
    });
    let parent = tree("A"), saved = binding;
    c.bindContraption("A",parent,[binding]);
    for (const ownerId of ["B","C","D"]) {
      const child = tree(ownerId);
      saved = c.prepareReplacementBinding(parent.id,saved);
      assert.ok(f.isChestStorageBinding(saved));
      saved = JSON.parse(JSON.stringify(f.cloneChestStorageBinding(saved)));
      c.replaceContraptionStorages(parent.id,parent,[{ownerId,contraption:child,bindings:[saved]}]);
      parent = child;
    }
    const loaded = mode==="live" ? c : new f.ContraptionContainerInteractionController();
    if (mode==="entity-first") loaded.handleEntityLoad(entity);
    if (loaded!==c) loaded.registerSavedBindings("D",[saved]);
    if (mode!=="entity-first") loaded.handleEntityLoad(entity);
    assert.equal(entity.getDynamicProperty("treephysics:storage_owner"),"D");
    assert.equal(entity.container.getItem(0),item);
    assert.equal(entity.kills,0);
    const next = loaded.prepareReplacementBinding("D",saved);
    assert.equal(next.previousOwnerId,"D");
    assert.equal(next.earlierOwnerIds,undefined);
  }
});

test("split recovery rejects unrelated owners, a different cell and a different actor", () => {
  for (const mismatch of ["owner","cell","actor"]) {
    const f = setup(), c = new f.ContraptionContainerInteractionController();
    const {entity,binding} = f.box(mismatch==="owner"?"unrelated":"A",zero);
    c.registerSavedBindings("C",[{...binding,previousOwnerId:"B",earlierOwnerIds:["A"]}]);
    if (mismatch==="cell") entity.setDynamicProperty("treephysics:storage_location",{...zero,y:1});
    if (mismatch==="actor") entity.id="another";
    assert.throws(()=>c.handleEntityLoad(entity), /conflicting persistent ownership/);
    assert.notEqual(entity.getDynamicProperty("treephysics:storage_owner"),"C");
  }
});

test("a reload between splits preserves both possible sides of the previous native write", () => {
  for (const nativeOwner of ["A","B"]) {
    const f = setup(), c = new f.ContraptionContainerInteractionController();
    const {entity,binding} = f.box(nativeOwner,zero);
    const tree = id=>({id,isValid:true,body:{dimension:f.dimension},
      getBlockAtLocalLocation:()=>({typeId:"minecraft:chest"})});
    let parent = tree("B"), saved = {...binding,previousOwnerId:"A"};
    c.registerSavedBindings("B",[saved]);
    c.bindContraption("B",parent,[saved]);
    for (const ownerId of ["C","D"]) {
      const child = tree(ownerId);
      saved = c.prepareReplacementBinding(parent.id,saved);
      c.replaceContraptionStorages(parent.id,parent,[{ownerId,contraption:child,bindings:[saved]}]);
      parent = child;
    }
    c.handleEntityLoad(entity);
    assert.equal(entity.getDynamicProperty("treephysics:storage_owner"),"D");
  }
});

test("hive snapshot is single-use, never includes free entities and never overwrites occupied terrain", () => {
  const f = setup(), blocks = new Map(), hives = new Set(), releases = [];
  const key = v => [v.x,v.y,v.z].join(",");
  const nest = { typeId:"minecraft:bee_nest", states:{honey_level:5}, location:zero,kind:"attachment" };
  f.world.structureManager = {
    createFromWorld(id,dim,a,b,options) {
      assert.equal(options.includeEntities,false);
      assert.equal(a,b); hives.add(id);
    }, get:id=>hives.has(id), delete:id=>hives.delete(id),
    place(id,dim,point) {
      assert.ok(hives.has(id)); assert.ok(!blocks.has(key(point)));
      blocks.set(key(point),{...nest, permutation:{getState:() => 5}});
    }
  };
  blocks.set(key(zero),{typeId:"minecraft:stone"});
  f.dimension.getBlock = p => blocks.get(key(p)) ?? {isAir:true};
  f.dimension.runCommand = cmd => releases.push(cmd);
  f.captureNest(f.dimension,nest);
  const saved = f.cloneSnapshot(nest);
  f.releaseNest(f.dimension,saved,zero);
  f.releaseNest(f.dimension,nest,zero);
  assert.equal(hives.size,0);
  assert.equal(releases.length,1);
  assert.equal(blocks.get(key(zero)).typeId,"minecraft:stone");
});

test("a harvested hive with a blocked exit survives reload and releases with zero honey", () => {
  const f = setup(), props = new Map(), structures = new Set();
  const nest = { typeId:"minecraft:bee_nest", states:{honey_level:5}, location:zero, kind:"attachment" };
  f.world.structureManager = {
    createFromWorld(id) { structures.add(id); },
    get: id => structures.has(id), delete: id => structures.delete(id),
    getWorldStructureIds: () => [...structures],
    place() { placed = true; }
  };
  f.world.getDynamicProperty = key => props.get(key);
  f.world.setDynamicProperty = (key,value) => value === undefined ? props.delete(key) : props.set(key,value);
  f.dimension.getBlock = () => ({isAir:false});
  f.captureNest(f.dimension,nest);
  nest.states.honey_level = 0;
  f.releaseNest(f.dimension,nest,zero);
  assert.equal(props.size,1);
  const resumed = setup();
  Object.assign(resumed.world,f.world);
  resumed.world.getDimension = () => resumed.dimension;
  let placed = false, honey = 5, releases = 0;
  resumed.dimension.getBlock = () => placed ? {
    typeId:nest.typeId,
    permutation:{getState:() => honey, withState:(_,value) => value},
    setPermutation(value) { honey = value; }
  } : {isAir:true};
  resumed.dimension.runCommand = () => { assert.equal(honey,0); releases++; };
  resumed.resumeNestReleases();
  resumed.resumeNestReleases();
  assert.equal(props.size,0);
  assert.equal(structures.size,0);
  assert.equal(releases,1);
});

test("Silk Touch retries a blocked, unreadable or undeliverable native drop without releasing bees", () => {
  const f = setup(), props = new Map(), structures = new Set(), drops = [];
  const nest = { typeId:"minecraft:bee_nest", states:{honey_level:2}, location:zero, kind:"attachment" };
  const point = {x:0.2,y:0.1,z:-0.25};
  const tool = {getComponent:()=>({getEnchantment:name=>name==="minecraft:silk_touch"?{level:1}:undefined})};
  let hive, fail = "blocked";
  f.world.structureManager = {
    createFromWorld(id){ structures.add(id); },
    get:id=>structures.has(id),delete:id=>structures.delete(id),getWorldStructureIds:()=>[...structures],
    place(id,dimension,cell) {
      assert.ok(structures.has(id) && !hive && dimension.getBlock(cell).isAir);
      hive = {
        typeId:nest.typeId,permutation:{getState:()=>2},
        getItemStack(amount,withData) {
          if (fail === "read") throw Error("read");
          return {typeId:nest.typeId,amount,withData};
        },
        setType(type){assert.equal(type,"minecraft:air");hive=undefined;}
      };
    }
  };
  f.world.getDynamicProperty = k=>props.get(k);
  f.world.setDynamicProperty = (k,v)=>v===undefined?props.delete(k):props.set(k,v);
  f.dimension.getBlock = ()=>({isAir:false});
  f.captureNest(f.dimension,nest);
  assert.equal(f.mineOccupiedNest(f.dimension,nest,point),false);
  assert.ok(f.mineOccupiedNest(f.dimension,nest,point,tool));
  assert.equal(props.size,1);
  const resumed = setup();
  Object.assign(resumed.world,f.world);
  resumed.world.getDimension = ()=>resumed.dimension;
  resumed.dimension.getBlock = ()=>hive ?? {isAir:true};
  resumed.dimension.spawnItem = (item,position)=>{
    if (fail==="spawn") throw Error("spawn");
    drops.push({item,position});
  };
  fail = "read";
  resumed.resumeNestReleases();
  assert.equal(hive,undefined);
  assert.equal(structures.size,1);
  fail = "spawn";
  resumed.flush();
  assert.equal(hive,undefined);
  assert.equal(props.size,1);
  assert.equal(structures.size,1);
  fail = undefined;
  resumed.flush();
  resumed.resumeNestReleases();
  assert.deepEqual(drops,[{item:{typeId:nest.typeId,amount:1,withData:true},position:point}]);
  assert.equal(hive,undefined);
  assert.equal(props.size+structures.size,0);
});

test("a failed chunk or manifest write preserves the last committed generation", () => {
  const f = setup(), data = new Map();
  let fail = "";
  const target = {
    getDynamicProperty: key => data.get(key),
    setDynamicProperty(key,value) {
      if (fail && key.includes(fail)) throw Error("write failure");
      data.set(key,value);
    }
  };
  const store = new f.DynamicPropertyJsonStore("test",4,target);
  assert.deepEqual(store.read(),{status:"missing"});
  assert.equal(store.saveWithResult({n:1}),"saved");
  for (fail of ["_g_","_active"]) {
    assert.equal(store.saveWithResult({n:2}),"failed");
    assert.deepEqual(store.load(),{n:1});
  }
  data.set("test_active","corrupt");
  assert.equal(store.read().status,"failed");
});
