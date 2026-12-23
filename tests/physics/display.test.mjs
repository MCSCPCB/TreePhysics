import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";

const code = buildSync({
  stdin: { contents: `
    export { PhysicsBody, PhysicsContraption } from "./src/Physics";
    export { CannonKernelRuntime } from "./src/physics/simulation/CannonKernel";
    export { ContraptionColliderIndex } from "./src/physics/contraption/ColliderIndex";
    export { computeContraptionMassProperties } from "./src/physics/contraption/Mass";
    export { rotateVectorByEulerDegreesYzx } from "./src/physics/motion/RotationContinuity";
    export { FragmentRenderer } from "./src/render/contraption/fragment/FragmentRenderer";
    export { BlockRenderer } from "./src/render/contraption/block/BlockRenderer";
    export { PoseHistory, toLocal, toWorld } from "./src/render/contraption/shared/PoseHistory";`,
    loader: "ts", resolveDir: process.cwd() },
  bundle: true, write: false, platform: "node", external: ["@minecraft/*"], format: "cjs"
}).outputFiles[0].text;
const zero = { x: 0, y: 0, z: 0 };

function setup() {
  const queue = [], log = [], api = {};
  const system = { currentTick: 0, run: fn => queue.push(fn) };
  const mock = new Proxy({ world: {}, system }, { get: (t,k) => t[k] ??= {} });
  new Function("module", "require", code)(api, () => mock);
  const { PhysicsContraption, PoseHistory } = api.exports;
  function tree(id) {
    const visuals = {
      initialPoseDeferred: true,
      hasPendingVisualRiders: false,
      visualAnchorLocal: zero,
      sync() { return 0; },
      remove() { log.push(`hide ${id}`); },
      releaseInitialPose() { log.push(`show ${id}`); }
    };
    const body = {
      id, isValid: true, location: zero, isSleeping: false,
      dimension: { dimension: {runCommand: () => ({successCount: 1})} },
      getRenderQuaternion: () => ({...zero, w: 1}),
      remove() { this.isValid = false; }
    };
    const contraption = new PhysicsContraption(body, [], visuals, new PoseHistory(id),
      {}, {dispose() {}}, {}, zero, 1);
    return { contraption, visuals };
  }
  return { ...api.exports, tree, log, tick() {
    system.currentTick++;
    for (const fn of queue.splice(0)) fn();
  } };
}

test("split retires physics immediately and waits for all native visual mounts", () => {
  const f = setup();
  const parent = f.tree(1).contraption;
  f.tick();
  const left = f.tree(2), right = f.tree(3);
  right.visuals.hasPendingVisualRiders = true;
  parent.retireAfterSplit([left.contraption, right.contraption]);
  assert.equal(parent.isValid, false);
  f.tick();
  assert.deepEqual(f.log, ["show 1"]);
  right.visuals.hasPendingVisualRiders = false;
  f.tick();
  assert.deepEqual(f.log, ["show 1", "show 2", "show 3", "hide 1"]);
});

test("an all-reserved split retries the pose on the same tick when its tags become live", () => {
  const f = setup(), poses = new f.PoseHistory(1);
  poses.sample(1, zero, {...zero,w:1});
  let calls = 0;
  const dim = {runCommand: () => ({successCount:calls++})};
  poses.publish(dim,zero,1,true);
  assert.equal(poses.display, undefined);
  poses.publish(dim,zero,1,true);
  assert.ok(poses.display);
  assert.equal(calls,2);
});

test("one rejected native pose cannot strand the rest of a committed split", () => {
  const f = setup(), parent = f.tree(1).contraption;
  f.tick();
  const left = f.tree(2), right = f.tree(3);
  left.visuals.sync = () => { throw new Error("carrier unloaded"); };
  parent.retireAfterSplit([left.contraption, right.contraption]);
  f.tick();
  assert.ok(left.contraption.hasKnownVisualIntegrityFailure());
  assert.deepEqual(f.log, ["show 1", "show 3", "hide 1"]);
});

test("a split reserves intact riders until commit, rolls back cleanly and replaces rejected mounts", () => {
  for (const scenario of ["commit","cancel","rejected","changed","rebase","tagFailure"]) {
    const f = setup(), entities = [], removed = [];
    const body = {isValid:true, localPointToWorld:p=>p, getRotation:()=>zero};
    let reject = scenario === "rejected";
    function spawn(tags) {
      return type => {
        const riders = new Set();
        const rideable = {
          getRiders:()=>[...riders].filter(e=>e.isValid),
          addRider(e) {
            if (reject && tags[0]==="new" && e===entities[1]) { reject=false; return false; }
            riders.add(e);
            return true;
          },
          ejectRider:e=>riders.delete(e)
        };
        const entity = {
          id:`e${entities.length}`,typeId:type,isValid:true,tags:new Set(tags),props:{},
          getComponent:()=>rideable, remove(){this.isValid=false;},
          setProperty(k,v){this.props[k]=v;}, teleport(){},
          addTag(tag) {
            if (scenario==="tagFailure" && tag==="tp_pose_new") return false;
            this.tags.add(tag); return true;
          },
          removeTag(tag){return this.tags.delete(tag);}
        };
        entities.push(entity);
        return entity;
      };
    }
    const packed = {entityTypeId:"treephysics:log_fragment",words:[2],family:3,
      anchorLocalLocation:zero,allBark:false,blockCount:1,
      assignments:[{blockKey:"0,0,0",slot:0,word:0,shift:0,bitCount:3}]};
    const oldTags = ["old","tp_pose_old"], tags = ["new","tp_pose_new"];
    const parent = new f.FragmentRenderer(body,[packed],spawn(oldTags),{},id=>removed.push(id),zero,undefined,oldTags);
    f.tick();
    parent.releaseInitialPose();
    const original = entities[1], props = {...original.props};
    const child = new f.FragmentRenderer(body,[scenario==="changed"?{...packed,words:[3]}:packed],
      spawn(tags),{},undefined,scenario==="rebase"?{...zero,y:1}:zero,undefined,tags,parent);
    assert.deepEqual([...original.tags],oldTags);
    assert.ok(parent.hasIntactEntities());
    if (scenario==="cancel") {
      child.remove();
      assert.ok(parent.hasIntactEntities() && original.isValid);
      assert.deepEqual([...original.tags],oldTags);
      continue;
    }
    assert.equal(child.commitSplit(parent), !["changed","rebase"].includes(scenario));
    if (scenario==="commit") {
      assert.deepEqual([...original.tags],tags);
      assert.deepEqual(original.props,props);
      assert.deepEqual(removed,[original.id]);
    } else assert.deepEqual(new Set(original.tags),new Set(oldTags));
    f.tick();
    child.releaseInitialPose();
    parent.remove();
    assert.equal(entities.length,scenario==="commit"?3:4);
    assert.equal(original.isValid,scenario==="commit");
    assert.ok(child.hasIntactEntities());
    child.remove();
    assert.ok(entities.every(e=>!e.isValid));
  }
});

test("display points round trip and a rejected broadcast immediately falls back to live input", () => {
  const { PoseHistory, toLocal, toWorld } = setup();
  const poses = new PoseHistory(4);
  poses.sample(0, { x: -15, y: 4, z: 1 }, { ...zero, y: Math.SQRT1_2, w: Math.SQRT1_2 });
  poses.publish({ runCommand: () => ({successCount: 1}) }, zero, 0);
  const world = toWorld(poses.display, { ...zero, x: 3 });
  assert.ok(Math.abs(world.z + 2) < 1e-10);
  assert.ok(Math.abs(toLocal(poses.display, world).x - 3) < 1e-10);
  poses.publish({ runCommand: () => ({successCount: 0}) }, zero, 1, true);
  assert.equal(poses.display, undefined);
  assert.equal(poses.bounds, undefined);
});

// Execute the arithmetic in the pack itself. Only conditional statement blocks
// need translating. This models timing, not Bedrock's parser or packet delivery.
const client = JSON.parse(readFileSync(
  "packs/TreePhysics/TreePhysicsRP/entity/fragments/tree/tall_log_fragment.json", "utf8"
))["minecraft:client_entity"].description;
const position = JSON.parse(readFileSync(
  "packs/TreePhysics/TreePhysicsRP/animations/fragments/tree/tall_log_fragment.animation.json", "utf8"
)).animations[client.animations.transform ?? client.animations.rotation].bones.yaw.position.map(expr =>
  new Function("v","q","math",`return ${expr}`));
const math = {
  min: Math.min, max: Math.max, sqrt: Math.sqrt, floor: Math.floor, abs: Math.abs,
  min_angle: a => ((a+180)%360+360)%360-180,
  atan2: (y,x) => Math.atan2(y,x)*180/Math.PI,
  clamp: (x,a,b) => Math.max(a,Math.min(x,b)),
  lerp: (a,b,t) => a+(b-a)*t
};
const preAnimation = new Function("v","q","math", client.scripts.pre_animation
  .filter(s => s.includes("v.tp_"))
  .map(s => s.replace(/^(!?v\.\w+) \? \{/, "if ($1) {")).join("\n"));

function outlinePlayback(fps) {
  const root = "packs/TreePhysics/";
  const read = path => JSON.parse(readFileSync(root + path, "utf8"));
  const {properties} = read("TreePhysicsBP/entities/functional_entities/block_outline.json")["minecraft:entity"].description;
  const outline = read("TreePhysicsRP/entity/functional_entities/block_outline.json")["minecraft:client_entity"].description;
  const props = Object.fromEntries(Object.entries(properties).map(([key, p]) => [key, Number(p.default)]));
  const v = {}, q = {life_time:0, delta_time:1/fps, property:key=>props[key], frame_alpha:0, position:()=>0};
  new Function("v", outline.scripts.initialize.join("\n"))(v);
  const step = new Function("v","q","math", outline.scripts.pre_animation
    .map(s => s.replace(/(^|[;{])\s*([^;{}?]+?)\s*\?\s*\{/g, "$1if ($2) {")).join("\n"));
  const shown = new Function("v", `return ${outline.render_controllers[0]["controller.render.treephysics.block_outline"]}`);
  return {v, frame(changes = {}) {
    for (const [key, value] of Object.entries(changes)) props["treephysics:"+key] = value;
    q.life_time += q.delta_time;
    step(v, q, math);
    return shown(v);
  }};
}

test("outline starts its fade at the full rotation even when angles arrive on the reveal frame", () => {
  for (const fps of [30,60,144]) {
    const {v,frame} = outlinePlayback(fps);
    for (let i=0; i<10; i++) assert.ok(!frame());
    assert.ok(frame({visible:1, pitch:78, yaw:-23, roll:15}));
    assert.deepEqual([v.pitch,v.yaw,v.roll], [78,-23,15]);
    frame({pitch:81});
    assert.ok(v.pitch>78 && v.pitch<81, "ordinary motion must still interpolate");
  }
});

// Both renderers write angles normalized to [-180, 180). The BP defaults of
// 360 are neutral rotations that distinguish missing axes from real zeroes.
test("early visibility waits for all three outline angles, including a genuine zero pose", () => {
  for (const roll of [0, -86]) {
    const {v,frame} = outlinePlayback(60);
    assert.ok(!frame({visible:1}));
    assert.ok(!frame({yaw:0}));
    assert.ok(!frame({pitch:0}));
    assert.ok(frame({roll}));
    assert.deepEqual([v.pitch,v.yaw,v.roll], [0,0,roll]);
    assert.equal(v.outline_fade_start, 4/60);
    frame({visible:0});
    assert.equal(v.outline_fading_out, 1);
  }
});

test("a moving outline starts on the same interpolated pose as its tree", () => {
  const {v,frame} = outlinePlayback(60);
  const tree = playback();
  for (let tick=0;tick<3;tick++) tree.publish(tick, 70+tick*5)();
  Object.assign(v, Object.fromEntries(Object.entries(tree.v).filter(([key]) => key.startsWith("tp_"))));
  tree.render(1/60);
  assert.ok(frame({visible:1, pitch:80, yaw:0, roll:0}));
  assert.ok(v.tp_on && v.pitch>70 && v.pitch<75);
  assert.equal(v.pitch, tree.v.pitch);
});

function playback() {
  const f = setup();
  const v = {pose_initialized: 1, pitch: 0, yaw: 0, roll: 0};
  const poses = new f.PoseHistory(1);
  let command;
  const dimension = {runCommand(text) { command=text; return {successCount: 1}; }};
  function publish(tick, angle = tick, stream = poses) {
    stream.sample(tick, {...zero,x:tick}, typeof angle === "number" ? yzx(angle,0,0) : angle);
    stream.publish(dimension,zero,tick,true);
    const expression = command.split('"')[1];
    return () => new Function("v",expression.replace(/^(.*?)\?\{/, "if ($1) {"))(v);
  }
  let age = 0;
  function render(dt, pitch = 0, queries = {}) {
    age += dt;
    preAnimation(v, {delta_time:dt, life_time:age, frame_alpha:(age*20)%1, position:()=>0,
      property:key=>key==="treephysics:pitch"?pitch:0, ...queries}, math);
    return v.tp_bx+v.tp_x;
  }
  return {f,v,publish,render};
}

test("carrier compensation cancels native frame interpolation on all axes without retiming the pose", () => {
  for (const fps of [30,60,144]) {
    const {v,publish,render} = playback();
    const carrier = tick => [tick*0.375-4, 64-tick*0.125, 3+Math.sin(tick*0.2)];
    let next = 0;
    for (let frame=0;frame<fps*2;frame++) {
      const clock = frame*20/fps, tick = Math.floor(clock), alpha = clock-tick;
      while (next<=tick) publish(next++)();
      const current = carrier(tick), previous = carrier(Math.max(0,tick-1));
      const q = {position:i=>current[i], life_time:clock/20, frame_alpha:alpha};
      const x = render(1/fps,0,q);
      for (let i=0;i<3;i++) {
        const world = math.lerp(previous[i],current[i],alpha) + position[i](v,q,math)/(i===2?-16:16);
        assert.ok(Math.abs(world-(i===0?x:0))<1e-7, `${fps} fps frame ${frame} axis ${i}: ${world}`);
      }
    }
  }
});

test("native position history resets on gaps, teleports and owner changes, including while the pose is held", () => {
  const {v,publish,render,f} = playback();
  publish(1)();
  for (const [tick,raw,expected] of [[0,5,5],[1,6,5.25],[1,6,5.25],[4,9,9],[5,20,20],[6,21,20.25],[0,3,3]]) {
    const q = {position:()=>raw,life_time:tick/20,frame_alpha:0.25};
    const x = render(0.02,0,q);
    assert.ok(Math.abs(expected+position[0](v,q,math)/16-x)<1e-8);
  }
  publish(2,0,new f.PoseHistory(2))();
  const q = {position:()=>4,life_time:0.05,frame_alpha:0};
  const x = render(0.01,0,q);
  assert.ok(Math.abs(4+position[0](v,q,math)/16-x)<1e-8);
  render(0.3);
  assert.equal(position[0](v,q,math),0);
});

test("a gap in server samples does not reset a continuously rendered carrier", () => {
  const {v,publish,render}=playback();
  for (let tick=0;tick<=5;tick++) {
    const packet=publish(tick);
    if (tick!==2 && tick!==3) packet();
    const q={position:i=>i===0?tick:0,life_time:tick/20,frame_alpha:0.375};
    const x=render(0.05,0,q);
    const native=tick===0?0:tick-1+q.frame_alpha;
    assert.ok(Math.abs(native+position[0](v,q,math)/16-x)<1e-8,`tick ${tick}`);
  }
});

test("constant motion stays monotonic at 30/60 fps with jitter, missed ticks and repeated commands", () => {
  for (const fps of [30,60]) {
    const {v,publish,render} = playback();
    let next = 0, last = 0, squaredError = 0, samples = 0;
    const jitter = [0,0.014,0.002,0.021,0.005,0.003];
    for (let frame=0; frame<fps*5; frame++) {
      const dt = 1/fps;
      while (next/20 + jitter[next%jitter.length] <= frame*dt) {
        const packet = publish(next);
        if (next !== 28 && next !== 67) packet();
        if (next === 12) publish(next)();
        next++;
      }
      const x = render(dt);
      assert.ok(x >= last-1e-6 && x <= next-1+1e-6, `frame ${frame}: ${last} -> ${x}`);
      assert.ok(Math.abs(v.pitch-x)<0.001, `rotation out of phase at ${x}: ${v.pitch}`);
      if (frame>=fps) {
        assert.ok(x-last<1.3, `unexpected step at ${frame}: ${x-last}`);
        // After warm-up, measure frame distance against the ideal 20/fps.
        squaredError += ((x-last)*fps/20-1)**2;
        samples++;
      }
      last = x;
    }
    const rms = Math.sqrt(squaredError/samples);
    assert.ok(rms<0.15, `${fps} fps relative frame-distance RMS error ${rms}`);
  }
});

test("late, duplicate and same-tick packets cannot rewind the pose or mix coordinate bases", () => {
  const {v,publish,render,f} = playback();
  publish(0)();
  const old = publish(1); old();
  publish(2)();
  const x = render(1/60);
  const current = publish(3); current();
  assert.equal(v.tp_bx+v.tp_x,x);
  render(0.065);
  const before = render(0);
  old(); current(); publish(3)();
  assert.equal(render(0),before);
  assert.equal(v.tp_tick,3);
  render(0.3,47);
  assert.ok(!v.tp_on);
  assert.ok(Math.abs(v.pitch-47)<1e-9);
  publish(4,90,new f.PoseHistory(2))();
  assert.equal(render(1/60),4);
  assert.ok(Math.abs(v.pitch-90)<0.001);
});

function yzx(pitch,yaw,roll,sign=1) {
  const [a,b,c]=[pitch,yaw,roll].map(x=>x*Math.PI/360);
  const [s,t,u]=[a,b,c].map(Math.sin), [i,j,k]=[a,b,c].map(Math.cos);
  return {x:sign*(s*j*k+i*t*u),y:sign*(i*t*k+s*j*u),z:sign*(i*j*u-s*t*k),w:sign*(i*j*k-s*t*u)};
}

test("YZX playback matches rotated axes on both sides of each roll pole", () => {
  const {v,publish,render,f} = playback();
  const basis = [{...zero,x:1},{...zero,y:1},{...zero,z:1}];
  for (const roll of [89.9,89.9999,90,90.0001,90.1,-89.9999,-90,-90.0001]) {
    publish(1,0,new f.PoseHistory(2))();
    const rotation = yzx(33,-74,roll);
    for (let n=0; n<3; n++) for (const key in rotation) v[`tp_q${key}${n}`]=rotation[key];
    render(1/60);
    for (const axis of basis) {
      const expected = f.toWorld({origin:zero,rotation},axis);
      const actual = f.rotateVectorByEulerDegreesYzx(axis,{x:v.pitch,y:v.yaw,z:v.roll});
      for (const key in axis) assert.ok(Math.abs(actual[key]-expected[key])<0.00001);
    }
  }
});

test("bone angles stay continuous across full turns, both roll poles and quaternion sign flips", () => {
  // The equivalent YZX branch is (pitch+180, yaw+180, 180-roll).
  // For each wrapped pitch/yaw delta d, switching branches changes d²
  // by (180-|d|)²-d². The pack uses that difference to choose a branch.
  for (const angles of [a=>[a,0,0], a=>[0,-a,0], a=>[33,-74,a], a=>[a,-a/2,-a]]) {
    const {v,publish,render} = playback();
    let last, previous;
    for (let tick=0;tick<=360;tick++) {
      const target=angles(tick*4);
      publish(tick,yzx(...target,tick%2?-1:1))();
      for (let frame=0;frame<3;frame++) {
        render(1/60);
        const now=[v.pitch,v.yaw,v.roll];
        const actual=yzx(...now);
        if (last) {
          // Near a pole, simultaneous pitch and yaw can largely cancel.
          // Check both the raw bone channels and the actual 3D step.
          for (let i=0;i<3;i++) {
            assert.ok(Math.abs(now[i]-last[i])<12, `target ${target}: ${last} -> ${now}`);
          }
          const step=Object.keys(actual).reduce((s,k)=>s+actual[k]*previous[k],0);
          assert.ok(Math.abs(step)>Math.cos(3*Math.PI/360),`step exceeds 3 degrees at ${target}`);
        }
        const dot=Object.keys(actual).reduce((s,k)=>s+actual[k]*v[`tp_q${k}`],0);
        assert.ok(Math.abs(dot)>1-1e-8, `orientation error at ${target}`);
        last=now;
        previous=actual;
      }
    }
  }
});

test("property fallback and broadcast reacquisition choose the nearest equivalent bone angles", () => {
  const {v,publish,render,f}=playback();
  publish(1,yzx(17,-23,89))();
  render(0.05);
  const q = {property:key=>({"treephysics:pitch":-163,"treephysics:yaw":157,"treephysics:roll":89})[key]};
  for (let i=0;i<30;i++) {
    render(1/60,0,q);
    assert.ok(Math.abs(v.pitch-17)<0.01 && Math.abs(v.yaw+23)<0.01 && Math.abs(v.roll-90)<1.01);
  }
  assert.ok(!v.tp_on && v.roll>90.9);
  publish(2,yzx(17,-23,92,-1),new f.PoseHistory(2))();
  render(1/60);
  assert.ok(v.tp_on && Math.abs(v.pitch-17)<0.01 && Math.abs(v.yaw+23)<0.01 && Math.abs(v.roll-92)<0.01);
});

test("same-tick replacement uses the preceding distinct tick as its quaternion reference", () => {
  const {v,publish}=playback();
  publish(0,0)();
  publish(1,170)();
  publish(1,-170)();
  assert.ok(v.tp_qw1*v.tp_qw2+v.tp_qx1*v.tp_qx2>=0);
});

test("in-place impact removal preserves the 2x2 base's motion through shore contact and water entry", () => {
  const f = setup();
  const runtime = new f.CannonKernelRuntime({tickSteps:1, fixedTimeStep:0.05});
  const air = {typeId:"minecraft:air",isAir:true};
  const shore = {typeId:"minecraft:stone",isAir:false};
  const water = {typeId:"minecraft:water",isAir:false,isLiquid:true,
    permutation:{getAllStates:()=>({liquid_depth:0})}};
  const dimension = {id:"test:world", runCommand:()=>({successCount:1}),
    getBlock:({y,z})=>y>=0 ? air : z<3 || y < -6 ? shore : water};
  let hit = false, wet = false;
  runtime.afterEvents.collision.subscribe(()=>{ hit=true; });
  runtime.afterEvents.waterEntry.subscribe(()=>{ wet=true; });
  const blocks = Array.from({length:80},(_,n)=>({
    localLocation:{x:n%2, y:1+Math.floor(n/4), z:Math.floor(n/2)%2},
    typeId:"minecraft:jungle_log", mass:1
  }));
  const index = new f.ContraptionColliderIndex(blocks);
  const {mass,moment,inertia} = f.computeContraptionMassProperties(blocks);
  const kernel = runtime.createBody(dimension,{
    collider:index.collider, mass, location:{x:.5,y:1.35,z:1.5}, visual:false,
    angularVelocity:{x:1.1,y:0,z:-0.3}, rotation:{x:74,y:3,z:-9}, velocity:{x:0,y:-11,z:6}
  });
  const body = new f.PhysicsBody({dimension},kernel);
  body.setCenterOfMass({x:.5,y:10.5,z:.5});
  body.setInertiaTensor(inertia.centered(mass,body.getCenterOfMass()));
  const anchor = blocks[0].localLocation;
  const visuals = {sync(){}, visualAnchorLocal:anchor, removeBlocks(){}, rebaseVisualAnchor(){return false;}};
  const tree = new f.PhysicsContraption(body,blocks,visuals,new f.PoseHistory(1),index,
    {setCollider(){}},inertia,moment,mass);
  const position = body.localPointToWorld(anchor), speed = body.getVelocityAt(position);
  const initial = body.getRenderQuaternion(), angular = body.angularVelocity;
  tree.removeBlocksAtLocalLocations(blocks.slice(8).map(b=>b.localLocation));
  assert.deepEqual(body.getRenderQuaternion(),initial);
  assert.deepEqual(body.angularVelocity,angular);
  for (const key in zero) {
    assert.ok(Math.abs(position[key]-body.localPointToWorld(anchor)[key])<1e-9);
    assert.ok(Math.abs(speed[key]-body.getVelocityAt(position)[key])<1e-9);
  }
  runtime.step();
  assert.ok(Math.abs(body.getRenderQuaternion().x-initial.x)>0.001);
  for (let i=0; i<12; i++) runtime.step();
  assert.ok(hit && wet);
  assert.ok(body.location.z>3);
  const q = body.getRenderQuaternion();
  assert.ok(1-2*(q.x*q.x+q.z*q.z)<0, "base continued to turn beyond horizontal");
});

test("native rotation follows the carrier every moving tick even with a successful broadcast", () => {
  for (const kind of ["tall_log_fragment","log_fragment","block"]) {
    const f = setup();
    let angle = 0, teleports = 0;
    const rotations = [];
    const body = {
      id:1, isValid:true, isSleeping:false, location:zero,
      dimension:{dimension:{runCommand:()=>({successCount:1})}},
      getRenderQuaternion:()=>({...zero,w:1}),
      getVisualRotation:()=>({...zero,x:angle}),
      localPointToWorld:()=>({...zero,x:angle})
    };
    const rider = {id:"model",isValid:true,setProperty(key,value) {
      if (key === "treephysics:pitch") rotations.push(value);
    }};
    const carrier = {id:"carrier",isValid:true,teleport(){ teleports++; },
      getComponent:()=>({addRider:()=>true,getRiders:()=>[rider]})};
    const renderer = kind==="block"
      ? new f.BlockRenderer(body,[{block:{localLocation:zero},entity:rider,slot:"mainhand"}],
        [{entity:carrier,riderIds:[rider.id]}],undefined,zero)
      : new f.FragmentRenderer(body,[{entityTypeId:`treephysics:${kind}`,words:[1],
        family:3,anchorLocalLocation:zero,assignments:[],blockCount:1}],
        type=>type.endsWith("_carrier")?carrier:rider,{},undefined,zero);
    const tree = new f.PhysicsContraption(body,[],renderer,new f.PoseHistory(1),{},{},{},zero,1);
    f.tick();
    rotations.length=0;
    teleports=0;
    for (let n=1; n<=10; n++) {
      angle=n;
      f.tick();
      tree.syncVisuals();
    }
    assert.deepEqual(rotations,[1,2,3,4,5,6,7,8,9,10],kind);
    for (let n=0; n<10; n++) { f.tick(); tree.syncVisuals(); }
    assert.equal(rotations.length,10);
    assert.equal(teleports,10);
  }
});
