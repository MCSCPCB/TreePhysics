const es = require(require.resolve('esbuild', { paths: [process.cwd()] })), assert = require('node:assert/strict');
const code = es.buildSync({ stdin: { contents: `export {ContraptionLifecycle as L} from './src/content/tree/contraption/Lifecycle';export {ContraptionContainerInteractionController as C} from './src/content/contraption/interaction/ContainerInteraction';export {DynamicPropertyJsonStore as Store} from './src/storage/DynamicPropertyJsonStore';export * from './src/storage/ContraptionSerialization'`, loader: 'ts', resolveDir: process.cwd() }, bundle: true, write: false, platform: 'node', external: ['@minecraft/*'], format: 'cjs', target: 'es2022' }).outputFiles[0].text;
const fake = new Proxy({ world: {}, system: { currentTick: 7 } }, { get: (t, k) => t[k] ??= new Proxy({}, { get: (_, v) => v }) });
function load(c = code) { const m = { exports: {} }; new Function('module', 'exports', 'require', c)(m, m.exports, () => fake); return m.exports; }
const base = load();
const zero = { x: 0, y: 0, z: 0 }, cell = { x: 1, y: 0, z: 0 };
function data(id, add) {
    const binding = { storageId: 'box' + id, localLocation: cell };
    const log = { typeId: 'minecraft:oak_log', localLocation: zero }, chest = { typeId: 'minecraft:chest', localLocation: cell };
    const snap = (b, kind) => ({ kind, typeId: b.typeId, location: b.localLocation, states: {} });
    const blocks = add ? [log] : [log, chest];
    const tree = { id, automaticLifecyclePaused: false, dimensionId: 'minecraft:overworld', editJournalSequence: 0, location: zero, rotation: zero, velocity: zero, angularVelocity: zero, blocks, chestStorages: add ? [] : [binding], detachedAttachments: [], detachedAttachmentCursor: 0, snapshots: blocks.map(b => ({ localLocation: b.localLocation, snapshot: snap(b, b === log ? 'log' : 'block') })), leaves: [], visualEntityIds: [], sleepTicks: 0, sleepTicksPerLog: 1, sleepTimeoutTicks: 100, sleeping: false, sourceCommitted: true, lavaExposureTicks: 0, decayProgress: 0, attachmentProbeCursor: 0, fragileProbeCursor: 0, worldLeafProbeCursor: 0, leafPhysics: { profileId: 'exact' }, logBreakage: {}, logBreakDamage: 0, logBreakGeneration: 0, playerEditRevision: 0, nextDecayDelayTicks: 10, probeCursor: 0, boundaryThreatTicks: 0, visualGeneration: 0, lastSafePose: { location: zero, rotation: zero } };
    const { state, structure } = base.splitSerializedContraption(tree);
    const journal = { id, entries: [{ sequence: 1, additions: [{ block: chest, chestStorage: binding, snapshot: snap(chest, 'block') }], clearPendingLogBreak: false, removedKeys: [], sleepTimeoutTicks: 100, state: { ...state, editJournalSequence: 1, playerEditRevision: 1 } }] };
    assert(base.isSerializedContraption(tree));
    assert(base.isSerializedContraptionEditJournal(journal));
    if (add)
        assert.equal(base.applySerializedContraptionEditJournal(tree, journal).chestStorages.length, 1);
    return { state, structure, journal, binding };
}
const prefix = 'tp', size = 128;
function setup(kind) { const map = new Map(); const target = { getDynamicProperty: k => map.get(k), setDynamicProperty: (k, v) => v === undefined ? map.delete(k) : map.set(k, v) }; const save = (key, v) => assert.equal(new base.Store(prefix + key, size, target).saveWithResult(v), 'saved'); save('_manifest', { contraptionIds: ['T', 'U'] }); for (const id of ['T', 'U']) {
    const add = kind === 'journal' && id === 'T';
    const d = data(id, add);
    save('_tree_' + id + '_structure', d.structure);
    save('_tree_' + id + '_state', d.state);
    if (add)
        save('_tree_' + id + '_journal', d.journal);
} return map; }
function simulate({ api = base, kind = 'structure', which = 'first', fault = 'throw', early = true }) {
    const map = setup(kind), before = new Map(map), removed = [], actions = [];
    const key = prefix + (kind === 'manifest' ? '_manifest' : '_tree_T_' + kind), keys = [...map.keys()].filter(k => k.startsWith(key + '_g_'));
    const k = which === 'first' ? keys[0] : which === 'last' ? keys.at(-1) : key + '_active';
    let hit = 0, reads = 0, access = 0;
    const target = { getDynamicPropertyIds: () => [...map.keys()], getDynamicProperty(n) { reads++; if (n === k && !access++) {
            hit++;
            const v = map.get(n);
            switch (fault) {
                case 'throw': throw Error('one read failed');
                case 'absent': return;
                case 'corrupt': return v.slice(0, -1) + '!';
                case 'truncate': return v.slice(0, -1);
            }
        } return map.get(n); }, setDynamicProperty(n, v) { actions.push([n, v]); if (v === undefined)
            map.delete(n);
        else
            map.set(n, v); } };
    const c = new api.C(), l = new api.L({ store: new api.Store(prefix, size, target), chestStorage: c });
    function spawn(id) { let box = { typeId: 'treephysics:chest', id: 'box' + id, isValid: true, getDynamicProperty(k) { return { 'treephysics:storage_id': this.id, 'treephysics:storage_owner': id, 'treephysics:storage_location': cell }[k]; }, remove() { removed.push(id); this.isValid = false; }, getComponent(k) { if (k === 'minecraft:inventory')
            return { container: { size: 27, emptySlotsCount: 26 } }; } }; c.handleEntityLoad(box); return box; }
    let err;
    const spawnBoth = () => [spawn('T'), spawn('U')];
    let boxes;
    try {
        if (early)
            boxes = spawnBoth();
        l.initialize();
        if (!early)
            boxes = spawnBoth();
    }
    catch (e) {
        err = e.message;
    }
    ;
    const count = reads;
    const ids = new api.Store(prefix + '_manifest', size, target).load()?.contraptionIds;
    return { kind, which, fault, early, hit, removed: removed.join('') || '-', writes: actions.length, manifest: ids?.join(''), changed: [...before].some(([k, v]) => map.get(k) !== v), err, count, boxes, l, c, map, target };
}
module.exports = { base, code, setup, load, simulate, data };
