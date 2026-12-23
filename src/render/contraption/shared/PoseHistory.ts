import type { Dimension, Vector3 } from "@minecraft/server";
import type { PhysicsBodyAabb } from "@src/physics/core/Types";
import type { QuaternionComponents as Rotation } from "@src/physics/motion/RotationContinuity";

interface Frame {
  tick: number;
  origin: Vector3;
  rotation: Rotation;
}

function rotate(v: Vector3, q: Rotation, sign: number): Vector3 {
  const x = 2 * (q.y*v.z - q.z*v.y);
  const y = 2 * (q.z*v.x - q.x*v.z);
  const z = 2 * (q.x*v.y - q.y*v.x);
  return {
    x: v.x + sign*q.w*x + q.y*z - q.z*y,
    y: v.y + sign*q.w*y + q.z*x - q.x*z,
    z: v.z + sign*q.w*z + q.x*y - q.y*x
  };
}

export function toLocal(frame: Frame, point: Vector3): Vector3 {
  const o = frame.origin;
  return rotate({ x: point.x-o.x, y: point.y-o.y, z: point.z-o.z }, frame.rotation, -1);
}

export function toWorld(frame: Frame, point: Vector3): Vector3 {
  const v = rotate(point, frame.rotation, 1);
  return { x: v.x + frame.origin.x, y: v.y + frame.origin.y, z: v.z + frame.origin.z };
}

function identical(a: Frame, b: Frame): boolean {
  return a.origin.x === b.origin.x && a.origin.y === b.origin.y && a.origin.z === b.origin.z
    && a.rotation.x === b.rotation.x && a.rotation.y === b.rotation.y
    && a.rotation.z === b.rotation.z && a.rotation.w === b.rotation.w;
}

function number(value: number): number { return Math.round(value * 1e6) / 1e6; }

/** Three immutable samples in the original local grid. Splits can change the
 * light anchor without shifting the world trajectory of any retained cell. */
export class PoseHistory {
  readonly tag: string;
  readonly #stream = 1 + Math.floor(Math.random() * 0xffffff);
  #frames: Frame[] = [];
  #serial = 0;
  #retryAt = 0;
  #published = false;
  #sleepTick?: number;
  #settling = false;
  get isSettling(): boolean { return this.#settling; }
  #radius = 0;
  #lastAnchor?: Vector3;
  #lastSent = -Infinity;
  #bounds?: PhysicsBodyAabb;

  constructor(id: number) { this.tag = `tp_pose_${id}_${Math.floor(Math.random() * 1e8)}`; }
  get display(): Frame | undefined { return this.#published ? this.#frames[0] : undefined; }
  get bounds(): PhysicsBodyAabb | undefined { return this.#published ? this.#bounds : undefined; }

  inherit(source: PoseHistory): void {
    this.#frames = source.#frames.slice();
    this.#sleepTick = undefined;
  }

  includeCell(v: Vector3): void {
    this.#radius = Math.max(this.#radius, Math.hypot(Math.abs(v.x)+.5, Math.abs(v.y)+.5, Math.abs(v.z)+.5));
  }

  needsSample(tick: number, sleeping: boolean): boolean {
    if (!sleeping) { this.#sleepTick = undefined; this.#settling = false; return true; }
    this.#sleepTick ??= tick;
    this.#settling = tick - this.#sleepTick < 2;
    return tick - this.#sleepTick <= 2;
  }

  sample(tick: number, origin: Vector3, rotation: Rotation): void {
    const frames = this.#frames;
    const last = frames[2];
    // A second publication in one tick replaces its target. Interpolation still
    // starts at the preceding sample, so choose the hemisphere relative to it.
    const previous = (last?.tick === tick ? frames[1] : last)?.rotation;
    if (previous && previous.x*rotation.x + previous.y*rotation.y
      + previous.z*rotation.z + previous.w*rotation.w < 0) {
      rotation = { x: -rotation.x, y: -rotation.y, z: -rotation.z, w: -rotation.w };
    }
    const frame = { tick, origin, rotation };
    if (!last || tick - last.tick > 1) this.#frames = [frame, frame, frame];
    else if (tick === last.tick) frames[2] = frame;
    else { frames[0] = frames[1]; frames[1] = last; frames[2] = frame; }
    // The swept sphere contains the entire arc as well as both endpoints.
    if (this.#sleepTick !== undefined && !this.#settling) {
      this.#bounds = undefined;
      return;
    }
    const a = this.#frames[0].origin, b = this.#frames[1].origin, c = this.#frames[2].origin;
    const r = this.#radius;
    this.#bounds = {
      min: { x: Math.min(a.x,b.x,c.x)-r, y: Math.min(a.y,b.y,c.y)-r, z: Math.min(a.z,b.z,c.z)-r },
      max: { x: Math.max(a.x,b.x,c.x)+r, y: Math.max(a.y,b.y,c.y)+r, z: Math.max(a.z,b.z,c.z)+r }
    };
  }

  publish(dimension: Dimension, anchor: Vector3, tick: number, force = false): void {
    // A staged split can have zero recipients until its reserved riders
    // change tags. The forced handoff must publish even within the backoff.
    if (!force && tick < this.#retryAt) return;
    const [a,b,c] = this.#frames;
    if (!force && this.#published && this.#lastAnchor && tick - this.#lastSent < 20
      && anchor.x === this.#lastAnchor.x && anchor.y === this.#lastAnchor.y && anchor.z === this.#lastAnchor.z
      && identical(a,b) && identical(b,c)) return;
    this.#lastAnchor = anchor;
    this.#lastSent = tick;
    const serial = ++this.#serial;
    const reference = this.#frames[2].origin;
    // Serial orders commands, not time: activation, rebasing and handoff can
    // publish several times in one tick. Keep the clock exact in a float.
    let input = `v.tp_stream=${this.#stream};v.tp_serial=${serial};v.tp_tick=${tick % 1_000_000};`;
    for (const axis of ["x", "y", "z"] as const) input += `v.tp_o${axis}=${Math.floor(reference[axis])};`;
    for (let i = 0; i < 3; i++) {
      const { rotation, origin } = this.#frames[i];
      const offset = rotate(anchor, rotation, 1);
      for (const axis of ["x", "y", "z"] as const) {
        input += `v.tp_${axis}${i}=${number(origin[axis]-Math.floor(reference[axis])+offset[axis])};`;
        input += `v.tp_q${axis}${i}=${number(rotation[axis])};`;
      }
      input += `v.tp_qw${i}=${number(rotation.w)};`;
    }
    // The random tail forces identical animation inputs to be re-evaluated.
    // An outline rider can change owners and receive a lower serial.
    const expression = `((v.tp_stream??0)!=${this.#stream}||(v.tp_serial??0)<${serial})?{${input}};return !${Math.random()};`;
    try {
      const result = dimension.runCommand(`playanimation @e[tag=${this.tag}] animation.treephysics.molang_input none 0 "${expression}" tp_pose`);
      this.#published = result.successCount > 0;
    } catch { this.#published = false; }
    this.#retryAt = this.#published ? 0 : tick + 20;
  }
}
