import { Body, type World } from "cannon-es";

/** Run just before Cannon's sleepTick. Only touching dynamic bodies share
 * a quiet interval. Static terrain must never join unrelated trees. */
export class SleepIslands {
  private readonly parent = new Map<Body, Body>();
  private readonly quietSince = new Map<Body, number>();
  private readonly asleep = new WeakMap<Body, Set<Body>>();
  private readonly resting: Body[] = [];

  constructor(private readonly waitingForTerrain: (body: Body) => boolean) {}

  private root(body: Body): Body {
    let parent = this.parent.get(body);
    if (!parent) {
      this.parent.set(body, body);
      return body;
    }
    while (parent !== body) {
      const grandparent: Body = this.parent.get(parent)!;
      this.parent.set(body, grandparent);
      body = parent;
      parent = grandparent;
    }
    return body;
  }

  synchronize(world: World): void {
    const parents = this.parent, times = this.quietSince;
    let lastA: Body | undefined, lastB: Body | undefined;
    for (const c of world.contacts) {
      if (c.bi.type !== Body.DYNAMIC || c.bj.type !== Body.DYNAMIC
        || !c.enabled || c.bi.isTrigger || c.bj.isTrigger
        || (lastA === c.bi && lastB === c.bj)) continue;
      lastA = c.bi;
      lastB = c.bj;
      if (c.bi.sleepState === Body.SLEEPING || c.bj.sleepState === Body.SLEEPING) {
        // A gently placed body may never wake its support. Link them only
        // when the new member is about to sleep, without delaying its timer.
        const support = c.bi.sleepState === Body.SLEEPING ? c.bi : c.bj;
        const moving = support === c.bi ? c.bj : c.bi;
        if (moving.allowSleep && moving.sleepState === Body.SLEEPY && !this.waitingForTerrain(support)
          && world.time - moving.timeLastSleepy > moving.sleepTimeLimit) this.resting.push(support, moving);
        continue;
      }
      const a = this.root(c.bi), b = this.root(c.bj);
      if (a !== b) parents.set(b, a);
    }
    if (!parents.size && !this.resting.length) return;
    for (const body of parents.keys()) {
      const root = this.root(body);
      const quiet = body.allowSleep && body.sleepState === Body.SLEEPY
        && body.velocity.lengthSquared() + body.angularVelocity.lengthSquared() <= body.sleepSpeedLimit ** 2;
      const since = quiet ? body.timeLastSleepy : world.time;
      times.set(root, Math.max(times.get(root) ?? -Infinity, since));
    }
    for (const body of parents.keys()) {
      const root = this.root(body);
      const since = times.get(root)!;
      body.timeLastSleepy = since;
      if (world.time - since <= body.sleepTimeLimit) continue;
      // SAP omits asleep/asleep pairs. Retain just this group until a wake
      // or removal, even when a different tree keeps advancing the world.
      this.linkSleeping(root, body);
    }
    parents.clear();
    times.clear();
    for (let i = 0; i < this.resting.length; i += 2) {
      const moving = this.resting[i + 1]!;
      if (world.time - moving.timeLastSleepy > moving.sleepTimeLimit
        && moving.velocity.lengthSquared() + moving.angularVelocity.lengthSquared() <= moving.sleepSpeedLimit ** 2) {
        this.linkSleeping(this.resting[i]!, moving);
      }
    }
    this.resting.length = 0;
  }

  linkSleeping(a: Body, b: Body): void {
    let group = this.asleep.get(a);
    if (!group && this.asleep.has(b)) {
      this.linkSleeping(b, a);
      return;
    }
    if (!group) this.asleep.set(a, group = new Set([a]));
    const other = this.asleep.get(b);
    if (group === other) return;
    if (other) {
      for (const body of other) {
        group.add(body);
        this.asleep.set(body, group);
      }
    } else {
      group.add(b);
      this.asleep.set(b, group);
    }
  }

  wakePartners(body: Body): void {
    const group = this.asleep.get(body);
    if (!group) return;
    for (const member of group) this.asleep.delete(member);
    for (const member of group) {
      if (member !== body && member.sleepState === Body.SLEEPING) member.wakeUp();
    }
  }
}
