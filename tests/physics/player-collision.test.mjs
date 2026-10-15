import assert from "node:assert/strict";
import { test } from "node:test";
import { mountCollision } from "./load-mount-collision.mjs";

function identityContraption(blocks) {
  return {
    body: {
      localPointToWorld(point) { return { ...point }; },
      worldPointToLocal(point) { return { ...point }; }
    },
    getBlocksInLocalBounds() { return blocks; }
  };
}

function fullBlock(x, y = 0, z = 0) {
  return {
    localLocation: { x, y, z },
    collidable: true,
    collisionResponse: true,
    collisionShape: "full"
  };
}

test("mount collision retains floor support and stops at a wall", () => {
  const contraption = identityContraption([
    fullBlock(0),
    fullBlock(1, 1),
    ...Array.from({ length: 40 }, (_, index) => fullBlock(20 + index, 20, 20))
  ]);
  const result = mountCollision.resolveMountCollision(
    contraption,
    { x: -1, y: .5, z: 0 },
    { x: 2, y: 0, z: 0 },
    true
  );

  assert.equal(result.grounded, true);
  assert.ok(result.movement.x < 2, `wall must stop movement, got ${result.movement.x}`);
  assert.ok(result.movement.x > 0, `wall must allow approach, got ${result.movement.x}`);
  assert.equal(result.movement.y, 0);
});

test("mount collision keeps unobstructed movement with distant geometry", () => {
  const contraption = identityContraption(
    Array.from({ length: 200 }, (_, index) => fullBlock(100 + index, index % 5, -100))
  );
  const movement = { x: 1.25, y: .1, z: -.4 };
  const result = mountCollision.resolveMountCollision(
    contraption,
    { x: 0, y: 2, z: 0 },
    movement,
    false
  );

  for (const axis of ["x", "y", "z"]) {
    assert.ok(
      Math.abs(result.movement[axis] - movement[axis]) <= 1e-9,
      `${axis} movement changed without a nearby obstacle`
    );
  }
  assert.equal(result.grounded, false);
  assert.equal(result.hitCeiling, false);
});
