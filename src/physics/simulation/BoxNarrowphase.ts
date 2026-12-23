import {
  Body, Box, Narrowphase, Quaternion, Vec3,
  type ContactEquation, type FrictionEquation, type Shape, type World
} from "cannon-es";

const AXES = [new Vec3(1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, 0, 1)];
const MAX_FACE_ALLOWANCE = 1 / 32;
const SWEEP_TRAVEL_SQ = 0.8 ** 2;

function needsImpactCheck(body: Body, thresholdSq: number): boolean {
  return body.type === Body.DYNAMIC && body.sleepState !== Body.SLEEPING
    && body.collisionResponse && !body.isTrigger
    && body.velocity.lengthSquared() + body.angularVelocity.lengthSquared()
      * body.boundingRadius ** 2 > thresholdSq;
}

/** Height difference across the face most nearly parallel to the contact plane. */
function faceSpread(axes: Vec3[], half: Vec3, normal: Vec3): number {
  const x = Math.abs(axes[0]!.dot(normal));
  const y = Math.abs(axes[1]!.dot(normal));
  const z = Math.abs(axes[2]!.dot(normal));
  if (x >= y && x >= z) return 2 * (y * half.y + z * half.z);
  if (y >= z) return 2 * (x * half.x + z * half.z);
  return 2 * (x * half.x + y * half.y);
}

function projectedRadius(axes: Vec3[], half: Vec3, normal: Vec3): number {
  return Math.abs(axes[0]!.dot(normal) * half.x)
    + Math.abs(axes[1]!.dot(normal) * half.y)
    + Math.abs(axes[2]!.dot(normal) * half.z);
}

interface BoxTransform {
  readonly shape: Box;
  readonly position: Vec3;
  readonly quaternion: Quaternion;
  readonly lower: Vec3;
  readonly upper: Vec3;
}

interface BodyTransforms {
  generation: number;
  boxes?: BoxTransform[];
}

/** Box projections with Cannon's axis order, clipping, materials and equation pooling. */
export class BoxNarrowphase extends Narrowphase {
  // TypeScript private fields keep hot SAT accesses direct on the ES2020
  // pack target. Native #fields would emit WeakMap lookups for every axis.
  private readonly polygonA = Array.from({ length: 8 }, () => new Vec3());
  private readonly polygonB = Array.from({ length: 8 }, () => new Vec3());
  private readonly plane = new Vec3();
  private planeOffset = 0;
  private readonly inverseA = new Quaternion();
  private readonly inverseB = new Quaternion();
  private readonly originA = new Vec3();
  private readonly originB = new Vec3();
  private readonly localAxis = new Vec3();
  private readonly axesA = AXES.map(() => new Vec3());
  private readonly axesB = AXES.map(() => new Vec3());
  private readonly cross = new Vec3();
  private readonly separatingAxis = new Vec3();
  private readonly contactOffset = new Vec3();
  private readonly transforms = new WeakMap<Body, BodyTransforms>();
  private readonly fallbackA: Body[] = [];
  private readonly fallbackB: Body[] = [];
  private readonly pairsA: Body[] = [];
  private readonly pairsB: Body[] = [];
  private readonly previousAxis = new Vec3();
  private readonly shapeAxis = new Vec3();
  private readonly relativeTravel = new Vec3();
  private readonly sweep = new Vec3();
  private readonly sweepOffset = new Vec3();
  private enter = 0;
  private exit = 1;
  private entrySpeed = 0;
  private exitSpeed = 0;
  private penetration = 0;
  private generation = 0;

  // Zero keeps the standalone narrowphase equivalent to Cannon.
  constructor(world: World, private readonly contactSlop = 0) {
    super(world);
  }

  override getContacts(
    p1: Body[], p2: Body[], world: World, result: ContactEquation[],
    oldcontacts: ContactEquation[], frictionResult: FrictionEquation[],
    frictionPool: FrictionEquation[]
  ): void {
    this.contactPointPool = oldcontacts;
    this.frictionEquationPool = frictionPool;
    this.result = result;
    this.frictionResult = frictionResult;
    this.generation++;
    for (let k = 0; k < p1.length; k++) {
      const bi = p1[k]!;
      const bj = p2[k]!;
      // The transform/index preparation costs more than it saves for the
      // overwhelmingly common single-shape pair. It still uses this
      // Narrowphase's boxBox override through Cannon's normal dispatcher.
      if (bi.shapes.length === 1 && bj.shapes.length === 1) {
        this.fallbackA[0] = bi;
        this.fallbackB[0] = bj;
        super.getContacts(this.fallbackA, this.fallbackB, world, result,
          oldcontacts, frictionResult, frictionPool);
        continue;
      }
      const boxesA = this.getBoxTransforms(bi);
      const boxesB = this.getBoxTransforms(bj);
      if (!boxesA || !boxesB) {
        this.fallbackA[0] = bi;
        this.fallbackB[0] = bj;
        super.getContacts(this.fallbackA, this.fallbackB, world, result,
          oldcontacts, frictionResult, frictionPool);
        continue;
      }
      const bodyMaterial = bi.material && bj.material
        ? world.getContactMaterial(bi.material, bj.material) : undefined;
      const justTest = Boolean(
        (bi.type & Body.KINEMATIC) && (bj.type & Body.STATIC)
        || (bi.type & Body.STATIC) && (bj.type & Body.KINEMATIC)
        || (bi.type & Body.KINEMATIC) && (bj.type & Body.KINEMATIC)
      );
      // Preserve shape order: contact order also determines solver iteration order.
      for (const a of boxesA) {
        const si = a.shape;
        for (const b of boxesB) {
          const sj = b.shape;
          if (!(si.collisionFilterMask & sj.collisionFilterGroup)
            || !(sj.collisionFilterMask & si.collisionFilterGroup)) continue;
          if (a.lower.x > b.upper.x || a.upper.x < b.lower.x
            || a.lower.y > b.upper.y || a.upper.y < b.lower.y
            || a.lower.z > b.upper.z || a.upper.z < b.lower.z) continue;
          if (a.position.distanceTo(b.position)
            > si.boundingSphereRadius + sj.boundingSphereRadius) continue;
          const shapeMaterial = si.material && sj.material
            ? world.getContactMaterial(si.material, sj.material) : undefined;
          this.currentContactMaterial = shapeMaterial || bodyMaterial || world.defaultContactMaterial;
          // Cannon dispatches equal shape types with the second shape first.
          const overlap = this.boxBox(sj, si, b.position, a.position,
            b.quaternion, a.quaternion, bj, bi, si, sj, justTest);
          if (overlap && justTest) {
            world.shapeOverlapKeeper.set(si.id, sj.id);
            world.bodyOverlapKeeper.set(bi.id, bj.id);
          }
        }
      }
    }
  }

  // Restored sleepers never pass through getContacts. Test solid boxes only,
  // without publishing synthetic collision events or disturbing the pools.
  hasRestoredContact(a: Body, b: Body): boolean {
    if (!a.collisionResponse || !b.collisionResponse || a.isTrigger || b.isTrigger
      || !(a.collisionFilterMask & b.collisionFilterGroup)
      || !(b.collisionFilterMask & a.collisionFilterGroup)) return false;
    if (a.aabbNeedsUpdate) a.updateAABB();
    if (b.aabbNeedsUpdate) b.updateAABB();
    if (!a.aabb.overlaps(b.aabb)) return false;
    this.generation++;
    const left = this.getBoxTransforms(a), right = this.getBoxTransforms(b);
    if (!left || !right) return false;
    for (const x of left) {
      if (!x.shape.collisionResponse) continue;
      for (const y of right) {
        if (!y.shape.collisionResponse || !(x.shape.collisionFilterMask & y.shape.collisionFilterGroup)
          || !(y.shape.collisionFilterMask & x.shape.collisionFilterGroup)
          || x.lower.x > y.upper.x || x.upper.x < y.lower.x
          || x.lower.y > y.upper.y || x.upper.y < y.lower.y
          || x.lower.z > y.upper.z || x.upper.z < y.lower.z) continue;
        if (this.findBoxSeparatingAxis(x.shape, y.shape, x.position, y.position, x.quaternion, y.quaternion)) return true;
      }
    }
    return false;
  }

  /**
   * Cannon solves at the start of a step. Limit the new overlap at the end
   * before publishing the pose. Keep velocities and a small contact patch
   * for the next real solve, including its impact events and restitution.
   */
  limitImpactPenetration(): void {
    const limit = 2 * this.contactSlop;
    const world = this.world;
    if (!limit || world.bodies.length < 2) return;
    // Leave slow settling to the normal solver. Skip the extra sweep entirely
    // when no moving box is likely to travel a contact width this substep.
    const thresholdSq = (limit / world.dt) ** 2;
    let active = false;
    this.generation++;
    for (const body of world.bodies) {
      if (needsImpactCheck(body, thresholdSq)) {
        active = true;
        if (body.position.distanceSquared(body.previousPosition) >= SWEEP_TRAVEL_SQ) {
          this.sweepFastBody(body);
        }
      }
    }
    if (!active) return;
    const pa = this.pairsA, pb = this.pairsB;
    world.broadphase.collisionPairs(world, pa, pb);
    // Restore Cannon's end-of-step dirty flag for edits between steps.
    world.broadphase.dirty = true;
    this.generation++;
    for (let k = 0; k < pa.length; k++) {
      const a = pa[k]!, b = pb[k]!;
      if (!a.collisionResponse || !b.collisionResponse || a.isTrigger || b.isTrigger
        || (!needsImpactCheck(a, thresholdSq) && !needsImpactCheck(b, thresholdSq))) continue;
      const boxesA = this.getBoxTransforms(a), boxesB = this.getBoxTransforms(b);
      if (!boxesA || !boxesB) continue;
      for (let i = 0; i < boxesA.length; i++) {
        const left = boxesA[i]!;
        if (!left.shape.collisionResponse) continue;
        for (let j = 0; j < boxesB.length; j++) {
          const right = boxesB[j]!;
          if (!right.shape.collisionResponse
            || !(left.shape.collisionFilterMask & right.shape.collisionFilterGroup)
            || !(right.shape.collisionFilterMask & left.shape.collisionFilterGroup)
            || left.lower.x + limit > right.upper.x || right.lower.x + limit > left.upper.x
            || left.lower.y + limit > right.upper.y || right.lower.y + limit > left.upper.y
            || left.lower.z + limit > right.upper.z || right.lower.z + limit > left.upper.z
          ) continue;
          if (!this.findBoxSeparatingAxis(left.shape, right.shape, left.position, right.position,
            left.quaternion, right.quaternion) || this.penetration <= limit) continue;
          const normal = this.separatingAxis; // from b to a
          let intoA = this.inwardTravel(a, i, left, normal, 1);
          let intoB = this.inwardTravel(b, j, right, normal, -1);
          if (intoA + intoB < this.penetration - limit
            && this.findEntryFace(a, i, left, b, j, right, limit)) {
            intoA = this.inwardTravel(a, i, left, normal, 1);
            intoB = this.inwardTravel(b, j, right, normal, -1);
          }
          const closing = intoA + intoB;
          if (closing <= 0) continue;
          // A tilted log needs enough contact area to avoid rocking on
          // alternate ends. Parallel faces need no additional overlap.
          const allowance = Math.min(MAX_FACE_ALLOWANCE,
            faceSpread(this.axesA, left.shape.halfExtents, normal)
              + faceSpread(this.axesB, right.shape.halfExtents, normal));
          const excess = this.penetration - limit - allowance;
          if (excess <= 0) continue;
          // Only remove travel into the other surface. In particular, never
          // push a stationary lower log into the ground to correct the top one.
          const fraction = Math.min(closing, excess) / (Math.max(0, intoA) + Math.max(0, intoB));
          if (intoA > 0) this.translate(a, boxesA, normal, fraction * intoA);
          if (intoB > 0) this.translate(b, boxesB, normal, -fraction * intoB);
        }
      }
    }
    pa.length = pb.length = 0;
  }

  // Swept SAT against stationary boxes. Test the full path before the end
  // pose SAP: a body that already passed through has no overlapping end AABB.
  // Use the end orientation and leave fast spins to the regular impact pass.
  private sweepFastBody(body: Body): void {
    if (body.angularVelocity.lengthSquared() * this.world.dt ** 2 > 0.04) return;
    const boxes = this.getBoxTransforms(body);
    if (!boxes) return;
    const travel = this.sweep;
    body.position.vsub(body.previousPosition, travel);
    const dx = Math.max(0, travel.x), dy = Math.max(0, travel.y), dz = Math.max(0, travel.z);
    const ux = Math.max(0, -travel.x), uy = Math.max(0, -travel.y), uz = Math.max(0, -travel.z);
    if (body.aabbNeedsUpdate) body.updateAABB();
    const { lowerBound: min, upperBound: max } = body.aabb;
    let fraction = 1;
    for (const other of this.world.bodies) {
      if ((other.type !== Body.STATIC && other.sleepState !== Body.SLEEPING)
        || other === body || other.isTrigger || !other.collisionResponse
        || !this.world.broadphase.needBroadphaseCollision(body, other)) continue;
      if (other.aabbNeedsUpdate) other.updateAABB();
      const { lowerBound: lo, upperBound: hi } = other.aabb;
      if (min.x - dx > hi.x || max.x + ux < lo.x || min.y - dy > hi.y
        || max.y + uy < lo.y || min.z - dz > hi.z || max.z + uz < lo.z) continue;
      const targets = this.getBoxTransforms(other);
      if (!targets) continue;
      for (const a of boxes) {
        if (!a.shape.collisionResponse) continue;
        for (const b of targets) {
          if (!b.shape.collisionResponse || !(a.shape.collisionFilterMask & b.shape.collisionFilterGroup)
            || !(b.shape.collisionFilterMask & a.shape.collisionFilterGroup)
            || a.lower.x - dx > b.upper.x || a.upper.x + ux < b.lower.x
            || a.lower.y - dy > b.upper.y || a.upper.y + uy < b.lower.y
            || a.lower.z - dz > b.upper.z || a.upper.z + uz < b.lower.z) continue;
          fraction = Math.min(fraction, this.sweepFraction(a, b));
        }
      }
    }
    if (fraction < 1) {
      this.translate(body, boxes, travel, fraction - 1);
      this.world.broadphase.dirty = true;
    }
  }

  private sweepFraction(a: BoxTransform, b: BoxTransform): number {
    const axes = this.axesA, other = this.axesB;
    for (let i = 0; i < 3; i++) {
      a.quaternion.vmult(AXES[i]!, axes[i]!);
      b.quaternion.vmult(AXES[i]!, other[i]!);
    }
    a.position.vsub(b.position, this.sweepOffset);
    this.sweepOffset.vsub(this.sweep, this.sweepOffset);
    this.enter = 0;
    this.exit = Infinity;
    this.entrySpeed = 0;
    for (let i = 0; i < 3; i++) {
      if (!this.sweepAxis(a, b, axes[i]!) || !this.sweepAxis(a, b, other[i]!)) return 1;
    }
    for (const u of axes) for (const v of other) {
      u.cross(v, this.cross);
      if (this.cross.normalize() > 1e-7 && !this.sweepAxis(a, b, this.cross)) return 1;
    }
    // At the far face the residual overlap can already be within contact
    // slop. The ordinary end-pose pass deliberately ignores such contacts.
    if (this.enter <= 0 || this.exit <= this.enter + 1e-7
      || (this.exit - 1) * this.exitSpeed > 2 * this.contactSlop) return 1;
    return this.enter + Math.min((this.exit - this.enter) / 2, this.contactSlop / this.entrySpeed);
  }

  private sweepAxis(a: BoxTransform, b: BoxTransform, axis: Vec3): boolean {
    const radius = projectedRadius(this.axesA, a.shape.halfExtents, axis)
      + projectedRadius(this.axesB, b.shape.halfExtents, axis);
    const d = axis.dot(this.sweepOffset), speed = axis.dot(this.sweep);
    if (Math.abs(speed) < 1e-9) return Math.abs(d) < radius - 1e-8;
    const t1 = (-radius - d) / speed, t2 = (radius - d) / speed;
    const enter = Math.min(t1, t2);
    if (enter > this.enter) {
      this.enter = enter;
      this.entrySpeed = Math.abs(speed);
    }
    const exit = Math.max(t1, t2);
    if (exit < this.exit) {
      this.exit = exit;
      this.exitSpeed = Math.abs(speed);
    }
    return this.enter < this.exit && this.enter < 1;
  }

  // At a floor seam the shallowest overlap can point sideways. If that axis
  // was already overlapping, look for the last face crossed this substep.
  private findEntryFace(
    a: Body, i: number, left: BoxTransform, b: Body, j: number, right: BoxTransform, limit: number
  ): boolean {
    const travel = this.relativeTravel;
    a.previousPosition.vsub(a.position, travel);
    b.position.vsub(b.previousPosition, this.cross);
    travel.vadd(this.cross, travel);
    const minimum = this.penetration - limit;
    if (travel.lengthSquared() < minimum * minimum) return false;
    let firstFromEnd = Infinity;
    for (let k = 0; k < 6; k++) {
      const axis = k < 3 ? this.axesA[k]! : this.axesB[k - 3]!;
      const speed = travel.dot(axis);
      if (Math.abs(speed) < minimum) continue;
      const normal = axis.scale(speed > 0 ? 1 : -1, this.cross);
      const depth = projectedRadius(this.axesA, left.shape.halfExtents, normal)
        + projectedRadius(this.axesB, right.shape.halfExtents, normal)
        + right.position.dot(normal) - left.position.dot(normal);
      const closing = this.inwardTravel(a, i, left, normal, 1) + this.inwardTravel(b, j, right, normal, -1);
      if (closing <= 0 || depth > closing + limit || depth / closing >= firstFromEnd) continue;
      firstFromEnd = depth / closing;
      this.separatingAxis.copy(normal);
      this.penetration = depth;
    }
    return firstFromEnd < Infinity;
  }

  private inwardTravel(body: Body, index: number, box: BoxTransform, normal: Vec3, side: number): number {
    if (body.type !== Body.DYNAMIC || body.sleepState === Body.SLEEPING) return 0;
    const h = box.shape.halfExtents;
    const axis = this.shapeAxis;
    body.previousQuaternion.conjugate(this.inverseA).vmult(normal, this.previousAxis);
    body.shapeOrientations[index]!.conjugate(this.inverseA).vmult(this.previousAxis, axis);
    const previous = side * (body.previousPosition.dot(normal)
      + body.shapeOffsets[index]!.dot(this.previousAxis))
      - Math.abs(axis.x * h.x) - Math.abs(axis.y * h.y) - Math.abs(axis.z * h.z);
    box.quaternion.conjugate(this.inverseA).vmult(normal, axis);
    const current = side * box.position.dot(normal)
      - Math.abs(axis.x * h.x) - Math.abs(axis.y * h.y) - Math.abs(axis.z * h.z);
    return previous - current;
  }

  private translate(body: Body, boxes: BoxTransform[], axis: Vec3, amount: number): void {
    body.position.addScaledVector(amount, axis, body.position);
    body.aabbNeedsUpdate = true;
    for (const box of boxes) {
      box.position.addScaledVector(amount, axis, box.position);
      box.lower.addScaledVector(amount, axis, box.lower);
      box.upper.addScaledVector(amount, axis, box.upper);
    }
  }

  private getBoxTransforms(body: Body): BoxTransform[] | undefined {
    let entry = this.transforms.get(body);
    if (entry?.generation === this.generation) return entry.boxes;
    if (!entry) {
      entry = { generation: this.generation };
      this.transforms.set(body, entry);
    }
    entry.generation = this.generation;
    if (body.shapes.some(shape => !(shape instanceof Box))) {
      entry.boxes = undefined;
      return undefined;
    }
    const boxes = entry.boxes ??= [];
    boxes.length = body.shapes.length;
    for (let i = 0; i < body.shapes.length; i++) {
      const shape = body.shapes[i] as Box;
      let transform = boxes[i];
      if (!transform || transform.shape !== shape) {
        transform = boxes[i] = {
          shape, position: new Vec3(), quaternion: new Quaternion(),
          lower: new Vec3(), upper: new Vec3()
        };
      }
      const { position, quaternion, lower, upper } = transform;
      body.quaternion.mult(body.shapeOrientations[i]!, quaternion);
      body.quaternion.vmult(body.shapeOffsets[i]!, position);
      position.vadd(body.position, position);
      const axes = this.axesA;
      for (let axis = 0; axis < 3; axis++) quaternion.vmult(AXES[axis]!, axes[axis]!);
      const h = shape.halfExtents;
      const x = Math.abs(axes[0]!.x * h.x) + Math.abs(axes[1]!.x * h.y) + Math.abs(axes[2]!.x * h.z);
      const y = Math.abs(axes[0]!.y * h.x) + Math.abs(axes[1]!.y * h.y) + Math.abs(axes[2]!.y * h.z);
      const z = Math.abs(axes[0]!.z * h.x) + Math.abs(axes[1]!.z * h.y) + Math.abs(axes[2]!.z * h.z);
      // Conservative rounding guard; this is only a rejection test, never a contact shape.
      const pad = 1e-7 + 16 * Number.EPSILON
        * (Math.max(Math.abs(position.x), Math.abs(position.y), Math.abs(position.z)) + x + y + z);
      lower.set(position.x - x - pad, position.y - y - pad, position.z - z - pad);
      upper.set(position.x + x + pad, position.y + y + pad, position.z + z + pad);
    }
    return boxes;
  }

  // Cannon 0.20 box faces are ordered -Z,+Z,-Y,+Y,-X,+X. Adjacent faces
  // are exactly the four outside the reference face's pair. Keep their
  // original order (including ties) since it determines solver ordering.
  private clipBoxes(a: Box, b: Box, pa: Vec3, pb: Vec3, qa: Quaternion, qb: Quaternion): number {
    const ha = a.convexPolyhedronRepresentation, hb = b.convexPolyhedronRepresentation;
    const axis = this.separatingAxis, normal = this.plane;
    let min = Infinity, max = -Infinity, faceA = 0, faceB = 0;
    for (let i = 0; i < 6; i++) {
      const da = qa.vmult(ha.faceNormals[i]!, normal).dot(axis);
      const db = qb.vmult(hb.faceNormals[i]!, normal).dot(axis);
      if (da < min) { min = da; faceA = i; }
      if (db > max) { max = db; faceB = i; }
    }
    let input = this.polygonA, output = this.polygonB, size = 4;
    for (let i = 0; i < size; i++) {
      const p = input[i]!;
      qb.vmult(hb.vertices[hb.faces[faceB]![i]!]!, p);
      p.vadd(pb, p);
    }
    for (let face = 0; face < 6; face++) {
      if ((face >> 1) === (faceA >> 1)) continue;
      qa.vmult(ha.faceNormals[face]!, normal);
      const offset = ha.getPlaneConstantOfFace(face) - normal.dot(pa);
      let previous = input[size - 1]!, d0 = previous.dot(normal) + offset, written = 0;
      for (let i = 0; i < size; i++) {
        const p = input[i]!, d1 = p.dot(normal) + offset;
        if ((d0 < 0) !== (d1 < 0)) {
          previous.lerp(p, d0 / (d0 - d1), output[written++] ??= new Vec3());
        }
        if (d1 < 0) (output[written++] ??= new Vec3()).copy(p);
        previous = p;
        d0 = d1;
      }
      if (!written) return 0;
      size = written;
      const swap = input;
      input = output;
      output = swap;
    }
    qa.vmult(ha.faceNormals[faceA]!, normal);
    this.planeOffset = ha.getPlaneConstantOfFace(faceA) - normal.dot(pa);
    return size; // Four swaps put the final polygon back in polygonA.
  }

  override boxBox(
    si: Box, sj: Box, xi: Vec3, xj: Vec3, qi: Quaternion, qj: Quaternion,
    bi: Body, bj: Body, _rsi?: Shape | null, _rsj?: Shape | null, justTest?: boolean
  ): true | void {
    const hullA = si.convexPolyhedronRepresentation;
    const hullB = sj.convexPolyhedronRepresentation;
    hullA.material = si.material;
    hullB.material = sj.material;
    hullA.collisionResponse = si.collisionResponse;
    hullB.collisionResponse = sj.collisionResponse;
    if (xi.distanceTo(xj) > hullA.boundingSphereRadius + hullB.boundingSphereRadius) return;
    if (!this.findBoxSeparatingAxis(si, sj, xi, xj, qi, qj)) return;

    const axis = this.separatingAxis;
    const size = this.clipBoxes(si, sj, xi, xj, qi, qj);
    // Keep Cannon 0.20's contact/friction construction, including shape overrides.
    // cannon-es (MIT): Copyright (c) 2015 cannon.js Authors.
    let count = 0;
    for (let i = 0; i < size; i++) {
      const point = this.polygonA[i]!;
      const distance = Math.max(-100, this.plane.dot(point) + this.planeOffset);
      if (distance > 1e-6) continue;
      if (justTest) return true;
      const equation = this.createContactEquation(bi, bj, hullA, hullB, si, sj);
      axis.negate(equation.ni);
      if (this.contactSlop && equation.enabled && !equation.restitution) {
        // Stop closing speed fully, but leave a shallow patch of overlap
        // instead of repeatedly ejecting and losing almost coplanar contacts.
        const depth = -distance * this.plane.dot(equation.ni);
        equation.a *= depth > this.contactSlop ? 1 - this.contactSlop / depth : 0;
        equation.b = 1;
      }
      this.plane.scale(-distance, this.contactOffset);
      point.vadd(this.contactOffset, equation.ri);
      equation.rj.copy(point);
      equation.ri.vsub(xi, equation.ri);
      equation.rj.vsub(xj, equation.rj);
      equation.ri.vadd(xi, equation.ri);
      equation.ri.vsub(bi.position, equation.ri);
      equation.rj.vadd(xj, equation.rj);
      equation.rj.vsub(bj.position, equation.rj);
      this.result.push(equation);
      count++;
      if (!this.enableFrictionReduction) this.createFrictionEquationsFromContact(equation, this.frictionResult);
    }
    if (this.enableFrictionReduction && count) this.createFrictionFromAverage(count);
  }

  private findBoxSeparatingAxis(
    a: Box, b: Box, pa: Vec3, pb: Vec3, qa: Quaternion, qb: Quaternion
  ): boolean {
    qa.conjugate(this.inverseA);
    qb.conjugate(this.inverseB);
    pa.negate(this.originA);
    pb.negate(this.originB);
    this.inverseA.vmult(this.originA, this.originA);
    this.inverseB.vmult(this.originB, this.originB);
    for (let i = 0; i < 3; i++) {
      qa.vmult(AXES[i]!, this.axesA[i]!);
      qb.vmult(AXES[i]!, this.axesB[i]!);
    }
    let minimum = Number.MAX_VALUE;
    const test = (axis: Vec3): boolean => {
      const depth = this.boxOverlap(axis, a.halfExtents, b.halfExtents);
      if (depth === false) return false;
      if (depth < minimum) {
        minimum = depth;
        this.separatingAxis.copy(axis);
      }
      return true;
    };
    // Box.uniqueAxes is Z, Y, X. Keep its priority for equally deep contacts.
    for (let i = 2; i >= 0; i--) if (!test(this.axesA[i]!)) return false;
    for (let i = 2; i >= 0; i--) if (!test(this.axesB[i]!)) return false;
    // First occurrence of each unique edge in Cannon is -X, Y, Z.
    // Its remaining edges are exact negatives and repeat the same projections.
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        this.axesA[i]!.cross(this.axesB[j]!, this.cross);
        if ((i === 0) !== (j === 0)) this.cross.negate(this.cross);
        if (this.cross.almostZero()) continue;
        this.cross.normalize();
        if (!test(this.cross)) return false;
      }
    }
    pb.vsub(pa, this.cross);
    if (this.cross.dot(this.separatingAxis) > 0) this.separatingAxis.negate(this.separatingAxis);
    this.penetration = minimum;
    return true;
  }

  private boxOverlap(axis: Vec3, a: Vec3, b: Vec3): number | false {
    const local = this.localAxis;
    this.inverseA.vmult(axis, local);
    const radiusA = Math.abs(a.x * local.x) + Math.abs(a.y * local.y) + Math.abs(a.z * local.z);
    const originA = this.originA.dot(local);
    this.inverseB.vmult(axis, local);
    const radiusB = Math.abs(b.x * local.x) + Math.abs(b.y * local.y) + Math.abs(b.z * local.z);
    const originB = this.originB.dot(local);
    // Same local projection arithmetic as ConvexPolyhedron.project, without 8 vertices.
    const maxA = radiusA - originA;
    const minA = -radiusA - originA;
    const maxB = radiusB - originB;
    const minB = -radiusB - originB;
    if (maxA < minB || maxB < minA) return false;
    return Math.min(maxA - minB, maxB - minA);
  }
}
