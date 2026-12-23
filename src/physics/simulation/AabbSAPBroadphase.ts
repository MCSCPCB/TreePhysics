import { Body, SAPBroadphase, type World } from "cannon-es";

/** Sweep termination uses the same bounds that SAP sorts by. */
export class AabbSAPBroadphase extends SAPBroadphase {
  private nextMoving = new Int32Array(0);

  override collisionPairs(world: World, p1: Body[], p2: Body[]): void {
    if (!this.useBoundingBoxes) {
      super.collisionPairs(world, p1, p2);
      return;
    }
    if (this.dirty) {
      this.sortList();
      this.dirty = false;
    }
    const axis = this.axisIndex === 0 ? "x" : this.axisIndex === 1 ? "y" : "z";
    const bodies = this.axisList;
    // Rebuild even when the axis order is clean. Sleep and wake do not
    // invalidate SAP order. A sleepy (as opposed to sleeping) body still moves.
    const count = bodies.length;
    if (this.nextMoving.length <= count) this.nextMoving = new Int32Array(count * 2 + 1);
    const next = this.nextMoving;
    next[count] = count;
    let first = count;
    for (let i = count - 1; i >= 0; i--) {
      const body = bodies[i]!;
      if (!(body.type & Body.STATIC) && body.sleepState !== Body.SLEEPING) first = i;
      next[i] = first;
    }
    if (first === count) return;
    for (let i = 0; i < bodies.length; i++) {
      const a = bodies[i]!;
      const upper = a.aabb.upperBound[axis];
      const skip = next[i] !== i;
      if (next[i] === count) break;
      for (let j = skip ? next[i]! : i + 1; j < count; j = skip ? next[j + 1]! : j + 1) {
        const b = bodies[j]!;
        // Touching AABBs remain candidates, as in Broadphase.doBoundingBoxBroadphase.
        if (b.aabb.lowerBound[axis] > upper) break;
        if (this.needBroadphaseCollision(a, b)) this.intersectionTest(a, b, p1, p2);
      }
    }
  }
}
