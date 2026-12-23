import { Body, ContactEquation, FrictionEquation, GSSolver, Vec3, type Equation, type World } from "cannon-es";

// Cannon 0.20 GSSolver (MIT, copyright 2015 cannon.js Authors) with
// precomputed angular responses and a one-substep contact cache. Keep Cannon's
// friction-first order, impulse units, force limits and collision event stream.
class Row {
  readonly angularA = new Vec3();
  readonly angularB = new Vec3();
  rhs = 0;
  inverse = 0;
  impulse = 0;
  patchInverse = 0;

  prepare(eq: ContactEquation | FrictionEquation, dt: number): void {
    this.rhs = eq.computeB(dt); // also refreshes both Jacobians
    const a = eq.jacobianElementA.rotational, b = eq.jacobianElementB.rotational;
    eq.bi.invInertiaWorldSolve.vmult(a, this.angularA);
    eq.bj.invInertiaWorldSolve.vmult(b, this.angularB);
    this.inverse = 1 / (eq.bi.invMassSolve + eq.bj.invMassSolve
      + a.dot(this.angularA) + b.dot(this.angularB) + eq.eps);
    this.impulse = 0;
  }

  apply(eq: Equation, delta: number): void {
    const a = eq.bi, b = eq.bj;
    if (a.invMassSolve) {
      a.vlambda.addScaledVector(a.invMassSolve * delta, eq.jacobianElementA.spatial, a.vlambda);
      a.wlambda.addScaledVector(delta, this.angularA, a.wlambda);
    }
    if (b.invMassSolve) {
      b.vlambda.addScaledVector(b.invMassSolve * delta, eq.jacobianElementB.spatial, b.vlambda);
      b.wlambda.addScaledVector(delta, this.angularB, b.wlambda);
    }
  }
}

class ContactSample {
  readonly a = new Vec3();
  readonly b = new Vec3();
  readonly normal = new Vec3();
  readonly tangent = new Vec3();
  otherShape = -1;
  impulse = 0;
  next?: ContactSample;
}

class ContactCache {
  readonly heads = new Map<number, ContactSample>();
  readonly pool: ContactSample[] = [];
  readonly invalid = new Set<number>();
  size = 0;

  clear(): void {
    this.heads.clear();
    this.invalid.clear();
    this.size = 0;
  }

  save(c: ContactEquation, u: FrictionEquation, v: FrictionEquation, dt: number): void {
    // SAP order can flip on every substep for a vertical stack. Store
    // offsets, normal and world friction in a canonical shape ordering.
    const reverse = c.si.id > c.sj.id;
    const key = reverse ? c.sj.id : c.si.id;
    const entry = this.pool[this.size] ??= new ContactSample();
    this.size++;
    entry.next = this.heads.get(key);
    this.heads.set(key, entry);
    entry.otherShape = reverse ? c.si.id : c.sj.id;
    entry.a.copy(reverse ? c.rj : c.ri);
    entry.b.copy(reverse ? c.ri : c.rj);
    c.ni.scale(reverse ? -1 : 1, entry.normal);
    // Decay support estimates so a rocking log cannot keep pumping an
    // almost-lost contact at alternating ends of the trunk.
    entry.impulse = c.multiplier * (0.85 * dt);
    const factor = reverse ? -0.85 * dt : 0.85 * dt;
    u.t.scale(u.multiplier * factor, entry.tangent);
    entry.tangent.addScaledVector(v.multiplier * factor, v.t, entry.tangent);
  }

  match(c: ContactEquation): ContactSample | undefined {
    if (this.invalid.size && (this.invalid.has(c.bi.id) || this.invalid.has(c.bj.id))) return;
    let best: ContactSample | undefined;
    let distance = 0.01;
    const reverse = c.si.id > c.sj.id;
    const key = reverse ? c.sj.id : c.si.id;
    const other = reverse ? c.si.id : c.sj.id;
    // Bound the search even for a single terrain box under a large compound.
    let remaining = 32;
    for (let p = this.heads.get(key); p && remaining--; p = p.next) {
      if (p.otherShape !== other || p.normal.dot(c.ni) * (reverse ? -1 : 1) < 0.995) continue;
      const d = p.a.distanceSquared(reverse ? c.rj : c.ri) + p.b.distanceSquared(reverse ? c.ri : c.rj);
      if (d < distance) {
        best = p;
        distance = d;
      }
    }
    if (best) {
      best.otherShape = -1; // one old point cannot seed two new ones
      if (reverse) best.tangent.negate(best.tangent);
    }
    return best;
  }
}

function side(a: Vec3, b: Vec3, p: Vec3, n: Vec3): number {
  const x = b.x - a.x, y = b.y - a.y, z = b.z - a.z;
  const dx = p.x - a.x, dy = p.y - a.y, dz = p.z - a.z;
  return n.x * (y * dz - z * dy) + n.y * (z * dx - x * dz) + n.z * (x * dy - y * dx);
}

/** Reduce only uniform, flat patches whose four actual corners cover all
 * points. Keep irregular supports, edges, mixed materials and all sensors. */
function reducePatch(
  equations: Equation[], base: number, start: number, end: number, skip: Uint8Array
): number {
  const c = equations[base + start] as ContactEquation;
  const n = c.ni, planeA = n.dot(c.ri), planeB = n.dot(c.rj);
  let first = start, second = start, far = 0;
  for (let i = start; i < end; i++) {
    const p = equations[base + i] as ContactEquation;
    if (p.restitution || p.si.material !== c.si.material || p.sj.material !== c.sj.material
      || p.ni.dot(n) < 0.999999 || Math.abs(n.dot(p.ri) - planeA) > 0.001
      || Math.abs(n.dot(p.rj) - planeB) > 0.001) return 0;
    const distance = p.ri.distanceSquared(c.ri);
    if (distance > far) { first = i; far = distance; }
  }
  const a = (equations[base + first] as ContactEquation).ri;
  far = 0;
  for (let i = start; i < end; i++) {
    const distance = (equations[base + i] as ContactEquation).ri.distanceSquared(a);
    if (distance > far) { second = i; far = distance; }
  }
  const b = (equations[base + second] as ContactEquation).ri;
  let left = -1, right = -1, min = -1e-6, max = 1e-6;
  for (let i = start; i < end; i++) {
    const s = side(a, b, (equations[base + i] as ContactEquation).ri, n);
    if (s < min) { min = s; right = i; }
    if (s > max) { max = s; left = i; }
  }
  if (left < 0 || right < 0) return 0;
  const l = (equations[base + left] as ContactEquation).ri;
  const r = (equations[base + right] as ContactEquation).ri;
  for (let i = start; i < end; i++) {
    const p = (equations[base + i] as ContactEquation).ri;
    if (side(a, r, p, n) < -1e-6 || side(r, b, p, n) < -1e-6
      || side(b, l, p, n) < -1e-6 || side(l, a, p, n) < -1e-6) return 0;
  }
  skip.fill(1, start, end);
  skip[first] = skip[second] = skip[left] = skip[right] = 0;
  return end - start - 4;
}

export class ContactSolver extends GSSolver {
  private readonly rows: Row[] = [];
  private readonly indices: number[] = [];
  private skip = new Uint8Array(0);
  private previous = new ContactCache();
  private next = new ContactCache();
  private dt = 0;
  private readonly patchA = new Vec3();
  private readonly patchB = new Vec3();
  private readonly inertia = new Vec3();
  private readonly patches: number[] = [];
  private readonly supporting = new Set<Body>();
  reduced = 0;
  reused = 0;

  // Editing or waking one tree should not cold-start unrelated stacks.
  invalidate(body: Body): void {
    if (this.previous.size) this.previous.invalid.add(body.id);
  }

  override solve(dt: number, world: World): number {
    const eq = this.equations;
    this.reduced = this.reused = 0;
    const count = eq.length / 3, base = count * 2;
    // Frictionless contacts, triggers with unusual equation layouts and
    // application constraints retain the general Cannon solver.
    if (!count || !Number.isInteger(count) || !this.paired(count)) {
      this.previous.clear();
      return eq.length ? super.solve(dt, world) : 0;
    }
    if (this.dt !== dt) this.previous.clear();
    this.dt = dt;
    if (this.skip.length < count) this.skip = new Uint8Array(count * 2);
    const skip = this.skip;
    skip.fill(0, 0, count);
    this.supporting.clear();
    this.patches.length = 0;
    for (let i = 0; i < count;) {
      const c = eq[base + i] as ContactEquation;
      let end = i + 1;
      while (end < count && eq[base + end]!.bi === c.bi && eq[base + end]!.bj === c.bj) end++;
      if (end - i > 4) this.reduced += reducePatch(eq, base, i, end, skip);
      if (dt > 1 / 30 && Math.abs(c.ni.y) > 0.999) {
        if (c.bi.type === Body.DYNAMIC && c.bj.type === Body.DYNAMIC) {
          this.supporting.add(c.bi);
          this.supporting.add(c.bj);
        }
        if (end - i === 4) this.patches.push(base + i);
      }
      i = end;
    }
    for (const body of world.bodies) {
      body.updateSolveMassProperties();
      body.vlambda.setZero();
      body.wlambda.setZero();
    }
    const rows = this.rows, indices = this.indices;
    let size = 0;
    for (let i = 0; i < eq.length; i++) {
      const e = eq[i] as ContactEquation | FrictionEquation;
      if (skip[i < base ? i >> 1 : i - base]) {
        e.multiplier = 0;
        continue;
      }
      indices[size++] = i;
      (rows[i] ??= new Row()).prepare(e, dt);
    }
    for (let i = 0; i < count; i++) {
      if (skip[i]) continue;
      const c = eq[base + i] as ContactEquation;
      if (c.restitution || Math.abs(rows[base + i]!.rhs) > 1) continue;
      const old = this.previous.match(c);
      if (!old) continue;
      this.reused++;
      const normal = rows[base + i]!;
      normal.impulse = old.impulse;
      normal.apply(c, old.impulse);
      for (let j = 2 * i; j < 2 * i + 2; j++) {
        const t = eq[j] as FrictionEquation, row = rows[j]!;
        row.impulse = Math.max(t.minForce, Math.min(t.maxForce, old.tangent.dot(t.t)));
        row.apply(t, row.impulse);
      }
    }
    if (this.supporting.size) this.balanceSupports();
    this.supporting.clear();
    let iterations = 0;
    for (; iterations < this.iterations; iterations++) {
      let change = 0;
      for (let j = 0; j < size; j++) {
        const i = indices[j]!, e = eq[i]!, row = rows[i]!;
        const old = row.impulse;
        let delta = (row.rhs - e.computeGWlambda() - e.eps * old) * row.inverse;
        if (old + delta < e.minForce) delta = e.minForce - old;
        else if (old + delta > e.maxForce) delta = e.maxForce - old;
        if (!delta) continue;
        row.impulse += delta;
        row.apply(e, delta);
        change += Math.abs(delta);
      }
      if (change < this.tolerance) break;
    }
    for (const body of world.bodies) {
      body.vlambda.vmul(body.linearFactor, body.vlambda);
      body.wlambda.vmul(body.angularFactor, body.wlambda);
      body.velocity.vadd(body.vlambda, body.velocity);
      body.angularVelocity.vadd(body.wlambda, body.angularVelocity);
    }
    for (let j = 0; j < size; j++) {
      const i = indices[j]!;
      eq[i]!.multiplier = rows[i]!.impulse / dt;
    }
    this.next.clear();
    for (let i = 0; i < count; i++) {
      const c = eq[base + i] as ContactEquation;
      if (skip[i] || c.restitution || c.multiplier <= 0 || Math.abs(rows[base + i]!.rhs) > 1
        || (c.bi.type === Body.DYNAMIC && c.bi.sleepState === Body.SLEEPING)
        || (c.bj.type === Body.DYNAMIC && c.bj.sleepState === Body.SLEEPING)) continue;
      this.next.save(c, eq[2 * i] as FrictionEquation, eq[2 * i + 1] as FrictionEquation, dt);
    }
    const temp = this.previous;
    this.previous = this.next;
    this.next = temp;
    return iterations;
  }

  // A low-rate stack transmits load through several layers. First solve the
  // common normal component of a four-point face, then let the usual rows
  // resolve torques, individual limits and friction. The summed Jacobian
  // applies four equal impulses, hence 4² in the translational mass term.
  private balanceSupports(): void {
    const eq = this.equations, rows = this.rows, patches = this.patches;
    const a = this.patchA, b = this.patchB;
    let size = 0;
    for (const start of patches) {
      const first = eq[start] as ContactEquation;
      if (!this.supporting.has(first.bi) && !this.supporting.has(first.bj)) continue;
      a.setZero();
      b.setZero();
      let ok = true;
      for (let i = start; i < start + 4; i++) {
        const c = eq[i] as ContactEquation;
        if (c.restitution || first.ni.dot(c.ni) < 0.999999 || c.eps !== first.eps) {
          ok = false;
          break;
        }
        a.vadd(c.jacobianElementA.rotational, a);
        b.vadd(c.jacobianElementB.rotational, b);
      }
      if (!ok) continue;
      rows[start]!.patchInverse = 1 / (16 * (first.bi.invMassSolve + first.bj.invMassSolve)
        + a.dot(first.bi.invInertiaWorldSolve.vmult(a, this.inertia))
        + b.dot(first.bj.invInertiaWorldSolve.vmult(b, this.inertia)) + 4 * first.eps);
      patches[size++] = start;
    }
    for (let pass = 0; pass < 4; pass++) {
      for (let j = 0; j < size; j++) {
        const start = patches[j]!;
        let rhs = 0, low = -Infinity, high = Infinity;
        for (let i = start; i < start + 4; i++) {
          const c = eq[i]!, row = rows[i]!;
          rhs += row.rhs - c.computeGWlambda() - c.eps * row.impulse;
          low = Math.max(low, c.minForce - row.impulse);
          high = Math.min(high, c.maxForce - row.impulse);
        }
        const delta = Math.min(high, Math.max(low, rhs * rows[start]!.patchInverse));
        if (!delta) continue;
        for (let i = start; i < start + 4; i++) {
          rows[i]!.impulse += delta;
          rows[i]!.apply(eq[i]!, delta);
        }
      }
    }
  }

  private paired(count: number): boolean {
    const eq = this.equations;
    for (let i = 0; i < count; i++) {
      const c = eq[count * 2 + i], u = eq[2 * i], v = eq[2 * i + 1];
      if (!(c instanceof ContactEquation) || !(u instanceof FrictionEquation) || !(v instanceof FrictionEquation)
        || !c.si || !c.sj || c.bi !== u.bi || c.bj !== u.bj || c.bi !== v.bi || c.bj !== v.bj
        || !c.ri.almostEquals(u.ri) || !c.rj.almostEquals(u.rj)) return false;
    }
    return true;
  }
}
