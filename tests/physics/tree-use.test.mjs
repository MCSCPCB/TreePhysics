import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";

const code = buildSync({
  stdin: { loader: "ts", resolveDir: process.cwd(), contents: `
    export { PhysicsWorld } from "./src/Physics";
    export { ContraptionLifecycle } from "./src/content/tree/contraption/Lifecycle";
    export { createContraptionBlock } from "./src/content/tree/block/ContraptionBlock";
    export { createTreeLeafPhysicsRuntimeRepresentation } from "./src/content/tree/foliage/PhysicsRuntime";
    export { restoreTreeLeafPhysicsPlan } from "./src/content/tree/foliage/PhysicsQuality";
    export { DynamicPropertyJsonStore } from "./src/storage/DynamicPropertyJsonStore";
    export { isSerializedContraption } from "./src/storage/ContraptionSerialization";
    export { changeTreeBlock } from "./src/content/tree/contraption/BlockInteraction";
    export { dripHoney } from "./src/content/tree/contraption/Nest";
    export { packFragments } from "./src/render/contraption/fragment/FragmentLayout";
    export { logFragmentModes } from "./src/render/contraption/fragment/FragmentCodec";
  ` },
  bundle: true, write: false, platform: "node", external: ["@minecraft/*"], format: "cjs"
}).outputFiles[0].text;
const zero = {x:0,y:0,z:0};
const cell = (type, states, location = zero, kind = "attachment") =>
  ({typeId:`minecraft:${type}`, states, location, kind});
const log = (type, axis, x = 0) => cell(type, { pillar_axis: axis }, {...zero,x}, "log");
const nest = (level = 5) => cell("bee_nest",{direction:3,honey_level:level});
class ItemStack {
  constructor(typeId, amount = 1) {
    this.typeId = typeId;
    this.amount = amount;
    this.durability = {damage:0, maxDurability:10, getDamageChance:() => 100};
  }
  getComponent(key) {
    if (key === "minecraft:durability") return this.durability;
    if (key === "minecraft:enchantable") return {getEnchantment: id =>
      this.silk && id === "minecraft:silk_touch" ? {level:1} : undefined};
  }
}

function fixture(snapshots, tool, amount = 1, creative = false) {
  const module = {}, entities = [], sounds = [], particles = [], drops = [], values = new Map();
  const server = {
    world: {}, system:{currentTick:3,run(){},runInterval(){}}, ItemStack,
    GameMode:{Creative:"Creative"}, InputButton:{Jump:"Jump"}, InputPermissionCategory:{Movement:"Movement"},
    MolangVariableMap:class { setFloat(){} }
  };
  new Function("module","require",code)(module, () => server);
  const api = module.exports;
  const world = new api.PhysicsWorld();
  world.start({gravity:zero});
  const dimension = {
    id:"minecraft:overworld", getPlayers:()=>[], getBlock:()=>({isAir:true,typeId:"minecraft:air"}),
    isChunkLoaded:()=>true, playSound:id=>sounds.push(id), spawnParticle:id=>particles.push(id),
    spawnItem:item=>{drops.push(item);return {};},
    spawnEntity(typeId,location) {
      const riders = [], properties = {};
      const entity = {
        id:`e${entities.length}`,typeId,isValid:true,dimension,location,properties,
        setProperty(k,v) { properties[k] = v; }, addTag:()=>true, teleport(p){this.location=p;},
        triggerEvent(){},playAnimation(){},setRotation(){},remove(){this.isValid=false;},
        getComponent:()=>({addRider(r){riders.push(r);return true;},getRiders:()=>riders,ejectRiders(){}})
      };
      entities.push(entity);
      return entity;
    }
  };
  const slots = [new ItemStack(`minecraft:${tool}`,amount)];
  const container = {
    size:2,getItem:i=>slots[i],setItem(i,v){slots[i]=v;},
    addItem(item){if(slots[1])return item;slots[1]=item;}
  };
  const player = {
    dimension, selectedSlotIndex:0,getGameMode:()=>creative?"Creative":"Survival",
    getComponent:()=>({container})
  };
  const target = {
    getDynamicPropertyIds:()=>[...values.keys()], getDynamicProperty:key=>values.get(key),
    setDynamicProperty(key,value) {
      if (target.fail && key.startsWith("tp_tree_T_structure_")) throw Error("write failed");
      if (value === undefined) values.delete(key); else values.set(key,value);
    }
  };
  const store = key => new api.DynamicPropertyJsonStore(key, 1024, target);
  const lifecycle = new api.ContraptionLifecycle({store:store("tp")});
  const physics = world.getDimension(dimension);
  const plan = api.restoreTreeLeafPhysicsPlan([],{profileId:"exact"});
  const tree = physics.createContraption({
    blocks:snapshots.map(s=>api.createContraptionBlock(s,zero)),location:zero,
    runtimeRepresentation:api.createTreeLeafPhysicsRuntimeRepresentation(plan)
  });
  lifecycle.register(tree,snapshots,zero,{persistenceId:"T",sleepTimeoutTicks:60,leafPhysicsPlan:plan});
  const saved = () => {
    const result = {...store("tp_tree_T_structure").load(),...store("tp_tree_T_state").load()};
    assert.ok(api.isSerializedContraption(result));
    return result;
  };
  const block = (index=0) => tree.getBlockAtLocalLocation(snapshots[index].location);
  return { api,server,tree,target,entities,slots,sounds,particles,drops,dimension,block,saved,physics,lifecycle,
    use:(index=0)=>lifecycle.useTreeItem(player,tree,block(index)),
    mine:(index=0)=>lifecycle.breakBlockForPlayerEdit(player,slots[0],tree,block(index)),
    dispose:()=>world.stop() };
}

test("stripping preserves axes, sibling slots, bark modes and the original body across saves", () => {
  for (const type of ["oak_log","poplar_wood"]) {
    const snapshots = ["x","y","z"].map((axis,i)=>log(type,axis,i));
    const f = fixture(snapshots,"copper_axe");
    const entities = f.entities.slice();
    const fragment = entities.find(e=>e.typeId.endsWith("log_fragment"));
    const ready = fragment.properties["treephysics:modes"] & ~15;
    for (const [i,axis] of ["x","y","z"].entries()) {
      const original = f.block(i);
      f.use(i); f.use(i);
      assert.equal(original,f.block(i));
      assert.equal(original.typeId,`minecraft:stripped_${type}`);
      assert.equal(original.itemTypeId,original.typeId);
      assert.equal(original.visual.state,[6,5,7][i]);
      const data = f.saved();
      assert.equal(data.blocks[i].typeId,original.typeId);
      assert.equal(data.snapshots[i].snapshot.typeId,original.typeId);
      assert.equal(data.snapshots[i].snapshot.states.pillar_axis,axis);
      const [expected] = f.api.packFragments(f.tree.blocks);
      expected.words.forEach((word,j)=>assert.equal(fragment.properties[`treephysics:s${j}`] ?? 0,word));
      assert.equal(fragment.properties["treephysics:modes"],
        ready | f.api.logFragmentModes(expected.words,expected.allBark));
    }
    assert.equal(f.slots[0].durability.damage,3);
    assert.deepEqual(f.sounds,Array(3).fill("use.wood"));
    assert.deepEqual(f.entities,entities);
    f.dispose();
  }
});

test("legacy logs convert to modern ids; growth cannot place cells or affect unrelated blocks", () => {
  const old = cell("log2",{new_log_type:"dark_oak",pillar_axis:"x"},zero,"log");
  const f = fixture([old],"wooden_axe",1,true);
  f.use();
  assert.equal(f.block().typeId,"minecraft:stripped_dark_oak_log");
  assert.deepEqual(f.saved().snapshots[0].snapshot.states,{pillar_axis:"x"});
  assert.equal(f.slots[0].durability.damage,0);
  for (const type of ["mangrove_leaves","pale_hanging_moss","creaking_heart","chest","oak_log","vine"]) {
    assert.equal(f.api.changeTreeBlock("grow",cell(type,{growth:0})),undefined);
  }
  for (const type of ["creaking_heart","stripped_oak_wood","bee_nest"]) {
    assert.equal(f.api.changeTreeBlock("strip",cell(type,{})),undefined);
  }
  assert.equal(f.api.changeTreeBlock("grow",cell("mangrove_propagule",{hanging:false,propagule_stage:1})),undefined);
  f.dispose();
});

test("a tall trunk strips only the requested cell; a failed save restores its original packed word", () => {
  const f = fixture(Array.from({length:9},(_,y)=>
    cell("birch_log",{pillar_axis:"y"},{...zero,y},"log")),"iron_axe");
  const visual = f.entities.find(e=>e.typeId==="treephysics:tall_log_fragment");
  const before = {...visual.properties};
  f.target.fail = true;
  f.use(8);
  assert.deepEqual(visual.properties,before);
  assert.equal(f.block(8).typeId,"minecraft:birch_log");
  assert.equal(f.slots[0].durability.damage,0);
  f.target.fail = false;
  f.use(8);
  const [expected] = f.api.packFragments(f.tree.blocks);
  expected.words.forEach((word,j)=>assert.equal(visual.properties[`treephysics:s${j}`] ?? 0,word));
  assert.equal(f.block(8).typeId,"minecraft:stripped_birch_log");
  assert.equal(f.block(7).typeId,"minecraft:birch_log");
  f.dispose();
});

test("creative growth costs nothing and neither a held plant nor the wrong tool places a block", () => {
  const f = fixture([cell("shelf_mushroom",{"minecraft:cardinal_direction":"east",growth:0})],"bone_meal",1,true);
  f.use(); f.use();
  assert.equal(f.slots[0].amount,1);
  assert.equal(f.block().visual.state,5);
  assert.equal(f.sounds.length,1);
  f.dispose();
  const tree = fixture([log("jungle_log","x")],"stone_pickaxe");
  for (const item of ["stone_pickaxe","cocoa_beans","shelf_mushroom","bone_meal","water_bucket"]) {
    tree.slots[0] = new ItemStack(`minecraft:${item}`);
    tree.use();
    assert.equal(tree.slots[0].amount,1);
    assert.equal(tree.block().typeId,"minecraft:jungle_log");
    assert.equal(tree.tree.blocks.length,1);
  }
  assert.equal(tree.sounds.length,0);
  tree.dispose();
});

test("bone meal advances existing fruit one stage, updates cocoa geometry and stops at maturity", () => {
  for (const [target,state,max] of [
    [cell("cocoa",{direction:2,age:0}),"age",2],
    [cell("mangrove_propagule",{hanging:true,"minecraft:propagule_stage":0}),"minecraft:propagule_stage",4]
  ]) {
    const f = fixture([target],"bone_meal",max+1);
    for (let i=1;i<=max;i++) {
      const shape = f.block().collisionShape;
      f.use();
      assert.equal(f.saved().snapshots[0].snapshot.states[state],i);
      assert.equal(f.block().visual.state,state==="age"?i*4+2:i);
      if (state==="age") assert.notDeepEqual(f.block().collisionShape,shape);
    }
    f.use();
    assert.equal(f.slots[0].amount,1);
    assert.equal(f.tree.blocks.length,1);
    assert.deepEqual(f.particles,Array(max).fill("minecraft:crop_growth_emitter"));
    assert.deepEqual(f.sounds,Array(max).fill("item.bone_meal.use"));
    f.dispose();
  }
});

test("a growing shelf cap changes physical bounds and selection immediately; failed writes roll back both", () => {
  const f = fixture([cell("shelf_mushroom",{"minecraft:cardinal_direction":"north",growth:0})],"bone_meal");
  const before = f.tree.body.getAabb();
  const inertia = f.tree.body.getInertia();
  const hit = ()=>f.tree.raycast({x:0.4,y:-0.06,z:-2},{x:0,y:0,z:1},4,{displayPose:true});
  assert.equal(hit(),undefined);
  f.target.fail = true;
  f.use();
  assert.deepEqual(f.tree.body.getAabb(),before);
  assert.deepEqual(f.tree.body.getInertia(),inertia);
  assert.equal(f.block().visual.state,0);
  assert.equal(hit(),undefined);
  assert.equal(f.slots[0].amount,1);
  assert.equal(f.sounds.length,0);
  f.target.fail = false;
  f.use();
  assert.equal(f.slots[0],undefined);
  assert.equal(f.block().visual.state,4);
  assert.ok(f.tree.body.getAabb().max.x > before.max.x);
  assert.deepEqual(f.tree.body.getInertia(),inertia);
  assert.equal(hit()?.block,f.block());
  assert.deepEqual(f.saved().blocks[0].collisionShape,f.block().collisionShape);
  f.dispose();
});

test("harvest once: creative duplicates, last or stacked bottle, full inventory and shears", () => {
  for (const [creative,amount,occupied] of [[true,1,true],[true,1,false],[false,1,false],[false,2,true],[false,2,false]]) {
    const f = fixture([nest()],"glass_bottle",amount,creative);
    if (occupied) f.slots[1] = new ItemStack("minecraft:honey_bottle");
    f.use(); f.use();
    assert.deepEqual(f.sounds,["bottle.fill"]);
    assert.equal(f.block().visual.state,1);
    assert.equal(f.saved().snapshots[0].snapshot.states.honey_level,0);
    assert.equal(f.slots[0].typeId,!creative && amount===1?"minecraft:honey_bottle":"minecraft:glass_bottle");
    assert.equal(f.slots[0].amount,1);
    if (creative || amount>1) assert.equal(f.slots[1].typeId,"minecraft:honey_bottle");
    assert.equal(f.drops.length,!creative && occupied ? 1 : 0);
    f.dispose();
  }
  for (const level of [4,5]) {
    const f = fixture([nest(level)],"shears");
    f.use(); f.use();
    assert.deepEqual(f.sounds,level===5?["block.beehive.shear"]:[]);
    assert.equal(f.slots[0].durability.damage,level===5?1:0);
    assert.deepEqual(f.drops.map(i=>[i.typeId,i.amount]),level===5?[["minecraft:honeycomb",3]]:[]);
    f.dispose();
  }
});

test("drips follow the displayed nest, stop after harvest and do not pass through a solid support", () => {
  const f = fixture([nest(),log("oak_log","y",1)],"glass_bottle");
  const random = Math.random;
  try {
    Math.random = ()=>0.5;
    const tick = 10 - f.tree.id % 10;
    f.lifecycle.tick(tick);
    assert.deepEqual(f.particles,["minecraft:honey_drip_particle"]);
    f.use();
    f.lifecycle.tick(tick+10);
    assert.equal(f.particles.length,1);
    const stub = {body:f.tree.body,getBlockAtLocalLocation:p=>{
      assert.deepEqual(p,{x:0,y:-1,z:0});return {collisionShape:"full"};
    }};
    f.api.dripHoney(stub,new Map([["nest",zero]]));
    assert.equal(f.particles.length,1);
  } finally {
    Math.random = random;
    f.dispose();
  }
});

test("direct Silk Touch uses one native occupied item with current honey, never an empty second drop or a release", () => {
  for (const harvest of [false,true]) {
    const original = {...nest(),nestStructure:"treephysics:nest_real"};
    const f = fixture([original,log("oak_log","y",1)],"glass_bottle");
    if (harvest) f.use();
    const residents = [{name:"A"},{name:"B"}];
    let alive = true, placed = false, honey = 5, permutations = 0, released = 0;
    f.server.BlockPermutation = {resolve(){permutations++;}};
    f.server.world.structureManager = {
      get:()=>alive, place(){placed = true;}, delete(){alive=false;}
    };
    f.dimension.runCommand = ()=>{released++;};
    f.dimension.getBlock = ()=>placed ? {
      typeId:original.typeId,permutation:{getState:()=>honey,withState:(_,v)=>v},setPermutation(v){honey=v;},
      getItemStack(amount,withData) {
        assert.ok(placed && alive);
        return {typeId:original.typeId,amount,honey,residents:withData?residents:[]};
      },
      setType(type){assert.equal(type,"minecraft:air");placed=false;}
    } : {isAir:true};
    f.slots[0] = new ItemStack("minecraft:iron_axe");
    f.slots[0].silk = true;
    assert.ok(f.mine());
    assert.deepEqual(f.drops,[{typeId:original.typeId,amount:1,honey:harvest?0:5,residents}]);
    assert.equal(alive||placed,false);
    assert.equal(permutations+released,0);
    f.dispose();
  }
});
