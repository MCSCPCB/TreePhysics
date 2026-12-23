import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = "packs/TreePhysics";
const read = name => readFileSync(join(root, name), "utf8");
const placeholder = "TreePhysicsRP/subpacks/compatible/ui/null.json";

test("pack JSON, compatibility placeholder, manifest dependencies and script entries agree", () => {
  const manifests = new Map();
  const files = readdirSync(root, {recursive:true}).map(path => path.replaceAll("\\", "/"));
  assert.ok(files.includes(placeholder));
  assert.equal(read(placeholder), "");
  for (const path of files) {
    if (!path.endsWith(".json") || path === placeholder) continue;
    const data = JSON.parse(read(path).replace(/^\s*\/\/.*$/gm, ""));
    if (!path.endsWith("/manifest.json")) continue;
    manifests.set(data.header.uuid, data);
    for (const module of data.modules) {
      assert.equal(module.version, data.header.version, path);
      if (module.entry) assert.ok(files.includes(path.replace("manifest.json",module.entry)));
    }
  }
  assert.equal(manifests.size, 3);
  const scripts = [];
  for (const pack of manifests.values()) {
    for (const dep of pack.dependencies) {
      if (dep.uuid) {
        assert.ok(manifests.has(dep.uuid), dep.uuid);
        assert.equal(dep.version, manifests.get(dep.uuid).header.version, dep.uuid);
      } else {
        scripts.push(dep.module_name);
        assert.equal(dep.version, "alpha", dep.module_name);
      }
    }
  }
  assert.deepEqual(scripts.sort(), ["@minecraft/server", "@minecraft/server-ui"]);
});

test("all visible tree models consume the same Molang input and positional compensation", () => {
  const rp = "TreePhysicsRP/";
  const input = JSON.parse(read(rp+"animations/molang_input.animation.json"));
  assert.ok(input.animations["animation.treephysics.molang_input"]);
  let common, commonPosition;
  for (const name of ["block","fragments/cube_fragment_0","functional_entities/block_outline",
    ...["attachment","leaf","compact_leaf","log","tall_log"].map(x => `fragments/tree/${x}_fragment`)]) {
    const client = JSON.parse(read(`${rp}entity/${name}.json`))["minecraft:client_entity"].description;
    const expressions = client.scripts.pre_animation.filter(s => s.includes("v.tp_"));
    common ??= expressions;
    assert.ok(expressions.length >= 18, name);
    assert.deepEqual(expressions,common,name);
    const animations = JSON.parse(read(`${rp}animations/${name}.animation.json`)).animations;
    const {root, yaw} = animations[client.animations.transform ?? client.animations.rotation].bones;
    assert.equal(root.position, undefined, name);
    commonPosition ??= yaw.position;
    assert.deepEqual(yaw.position,commonPosition,name);
    assert.ok(expressions.some(expr=>expr.includes("q.frame_alpha")),name);
    for (let i = 0; i < 3; i++) {
      assert.ok(expressions.some(expr=>expr.includes(`q.position(${i})`)),name);
      assert.ok(yaw.position[i].includes("v.tp_lag"),name);
      assert.ok(yaw.position[i].includes(`v.tp_b${"xyz"[i]}`), name);
    }
  }
});
