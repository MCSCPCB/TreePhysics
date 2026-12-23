module.exports = (function () {
    const assert = require('node:assert/strict');
    const es = require(require.resolve('esbuild', { paths: [process.cwd()] }));
    const code = es.buildSync({ stdin: { contents: `export {PlayerInteractionController as P} from './src/content/player/Interaction';export {ContraptionContainerInteractionController as C} from './src/content/contraption/interaction/ContainerInteraction';export {raycastContraptionGrid as ray} from './src/physics/contraption/GridRaycast';`, loader: 'ts', resolveDir: process.cwd() }, bundle: true, write: false, platform: 'node', external: ['@minecraft/*'], format: 'cjs', target: 'es2022' }).outputFiles[0].text;
    const modes = ['KeyboardAndMouse', 'Touch', 'Gamepad'];
    const zero = () => ({ x: 0, y: 0, z: 0 });
    const ball = { typeId: 'minecraft:slime_ball', getComponent() { }, hasTag() { return false; } };
    function signalBank() { return new Proxy({}, { get(t, k) { return t[k] ??= (function () { const cbs = []; return { subscribe(f) { cbs.push(f); }, fire(ev) { for (const f of cbs)
                f(ev); return ev; } }; })(); } }); }
    function fixture(mode = modes[0], watch = true, source = code) {
        const q = [], callbacks = new Set(), before = signalBank(), after = signalBank(), log = [], force = [], active = [], all = [], players = [];
        const system = { beforeEvents: signalBank(), currentTick: 10, run: f => q.push(f), runTimeout: f => q.push(f) };
        function flush() { for (const f of q.splice(0))
            f(); }
        let entity;
        const dim = { id: 'minecraft:overworld', getEntities: () => [], playSound: s => log.push(s), spawnEntity(typeId, pos) { const props = {}; return entity = { typeId, id: 'storage-1', dimension: dim, isValid: true, setDynamicProperty: (k, v) => props[k] = v, getDynamicProperty: k => props[k], getComponent: k => k === 'minecraft:inventory' ? { container: { size: 27 } } : undefined, triggerEvent: e => active.push(e), teleport(p) { this.location = { ...p }; }, kill() { this.isValid = false; return true; }, remove() { this.isValid = false; } }; } };
        const physics = { id: dim.id, dimension: dim, contraptionRaycastRevision: 1, hasAssemblies: () => all.some(c => c.isValid), getContraptionRaycastCandidates: () => all.filter(c => c.isValid), fixedTimeStep: 0.05, addBeforeSubstepCallback: cb => { callbacks.add(cb); return () => callbacks.delete(cb); } };
        const world = { beforeEvents: before, afterEvents: after, getPlayers: () => players, getDimension: () => dim, getDynamicProperty() { }, setDynamicProperty() { } };
        const fake = { world, system, GameMode: { Spectator: 'Spectator' }, InputMode: Object.fromEntries(modes.map(v => [v, v])), InputButton: { Sneak: 'Sneak' }, BlockTypes: { get() { } }, BlockPermutation: { resolve() { } }, EntitySwingSource: { Attack: 'Attack', Mine: 'Mine', Build: 'Build' } };
        const m = { exports: {} };
        new Function('module', 'exports', 'require', source)(m, m.exports, () => fake);
        const { P, C, ray } = m.exports;
        const chest = new C(), input = new P({ getExistingDimension: () => physics });
        input.setContraptionInteractHandler(chest);
        function player(id, item, x = 0) { const p = { id, isValid: true, getDynamicProperty() { }, typeId: 'minecraft:player', dimension: dim, selectedSlotIndex: 0, item, wall: false, reads: 0, dir: { x: 0, y: 0, z: 1 }, head: { x, y: 0, z: -4 }, getGameMode: () => 'Survival', inputInfo: { lastInputModeUsed: mode }, isSneaking: false, getComponent: k => k === 'minecraft:inventory' ? { container: { size: 1, getItem: () => p.item } } : undefined, getHeadLocation: () => ({ ...p.head }), getViewDirection: () => ({ ...p.dir }), getBlockFromViewDirection() { p.reads++; if (p.wall)
                return { block: { location: { x, y: 0, z: -2 } }, faceLocation: zero() }; } }; players.push(p); return p; }
        const a = player('a'), b = player('b', ball), d = player('d', ball, 2);
        function tree(id, locations) {
            const blocks = new Map();
            for (let x of locations)
                blocks.set(x, { typeId: x === 0 ? 'minecraft:chest' : 'minecraft:oak_log', localLocation: { x, y: 0, z: 0 }, visual: { family: 0, renderer: 'cube_block_fragment', state: 0 } });
            const c = { id, blocks, isValid: true, rays: 0, offset: 0, displayPoint(v) { return c.body.localPointToWorld(v); }, attachPersistentEntity() { return true; }, detachPersistentEntity() { }, removeEmptyPersistentEntityCarriers() { }, getBlockAtLocalLocation: ({ x, y, z }) => !y && !z ? blocks.get(x) : undefined, setCubeBlockOpenState(l, o) { log.push([id, o]); return true; }, body: { isValid: true, dimension: physics, localPointToWorld: v => ({ ...v, z: v.z + c.offset }), getVelocityAt: zero, getAngularVelocity: zero, getEffectiveMassAt: () => 1, getEffectiveInertia: () => 1, applyForceAt: (p, f) => force.push([id, p, f]), applyTorque() { }, wakeUp() { } }, raycast(o, dir, max, opts) { c.rays++; const r = ray((x, y, z) => !y && !z ? blocks.get(x) : undefined, { ...o, z: o.z - c.offset }, dir, max); if (r)
                    return { ...r, location: c.body.localPointToWorld(r.localLocation) }; } };
            all.push(c);
            return c;
        }
        const parent = tree(1, [0, 1, 2]);
        chest.start();
        input.start();
        flush();
        const binding = chest.createStorage('parent', parent, zero());
        function tick() { system.currentTick++; flush(); input.tick(system.currentTick); }
        function step() { for (const cb of [...callbacks])
            cb(); }
        function act(seq, p = b) { const cancels = []; for (const e of seq) {
            if (e === '-') {
                tick();
                step();
                continue;
            }
            const v = { source: p, player: p, target: entity, itemStack: p.item, cancel: false };
            if (e === 'I')
                before.itemUse.fire(v);
            if (e === 'E')
                before.playerInteractWithEntity.fire(v);
            cancels.push(v.cancel ? 'x' : 'o');
        } return cancels.join(''); }
        function opened(p) { after.entityContainerOpened.fire({ entity, openSource: { entity: p } }); }
        function closed(p) { after.entityContainerClosed.fire({ entity, closeSource: { entity: p } }); }
        if (watch) {
            tick();
            assert.equal(act('E', a), 'o');
            opened(a);
            a.dir = { x: 1, y: 0, z: 0 };
            tick();
            assert.equal(active.at(-1), 'treephysics:chest_activate');
        }
        function split() { const left = tree(2, [0]), right = tree(3, [2]); chest.replaceContraptionStorages('parent', parent, [{ ownerId: 'left', bindings: [binding], contraption: left }, { ownerId: 'right', bindings: [], contraption: right }]); parent.isValid = parent.body.isValid = false; physics.contraptionRaycastRevision++; input.handleContraptionReplacement(parent, [left, right]); return { left, right }; }
        const drag = (p = b, c = parent) => input.isDraggingContraption(p.id, c);
        return { a, b, d, drag, act, step, tick, parent, split, chest, input, system, physics, entity, opened, closed, after, before, active, log, callbacks, force, all, binding, flush };
    }
    return { fixture, modes, code, ball, assert };
})();
