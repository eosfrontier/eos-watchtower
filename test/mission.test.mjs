import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');

function loadTsModule(relPath, deps) {
    const raw = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    const normalized = raw.replace(
        /import\s+(\w+)\s*=\s*require\((['"][^'"]+['"])\);/g,
        'const $1 = require($2);'
    );
    const js = stripTypeScriptTypes(normalized, { mode: 'transform' });
    let cjs = js
        .replace(
            /import\s+(\w+)\s*,\s*\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"];?/g,
            'const $1 = __imp("$3").default ?? __imp("$3"); const {$2} = __imp("$3");'
        )
        .replace(
            /import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/g,
            'const $1 = __imp("$2").default ?? __imp("$2");'
        )
        .replace(
            /import\s+\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"];?/g,
            'const {$1} = __imp("$2");'
        )
        .replace(/export\s+default\s+([^;]+);?/g, 'exports.default = $1;')
        .replace(/export\s+const\s+(\w+)\s*=/g, 'const $1 = exports.$1 =')
        .replace(/export\s+class\s+(\w+)/g, 'class $1');

    for (const match of js.matchAll(/export\s+class\s+(\w+)/g)) {
        cjs += `\nexports.${match[1]} = ${match[1]};`;
    }

    const exports = {};
    const silentConsole = { log() {}, error() {} };
    new Function('require', '__imp', 'exports', 'console', cjs)(
        (id) => deps[id],
        (id) => deps[id],
        exports,
        silentConsole
    );
    return exports;
}

function createMissionTestHarness() {
    const docs = [];
    const emittedEvents = [];
    let nextId = 1;
    let schemaDef = null;

    // Mimics Mongoose strict schema persistence, subdocument array schemas, trim setter,
    // and default hydration (including Mongoose's real behavior where explicit null does NOT trigger default).
    const hydrateSubdoc = (raw, subSchema) => {
        const out = {};
        for (const [key, spec] of Object.entries(subSchema.def)) {
            const val = applySchemaField(raw ? raw[key] : undefined, spec);
            if (spec && spec.required && (val === undefined || val === null || val === '')) {
                throw new Error(`ValidationError: Path \`${key}\` is required.`);
            }
            if (val !== undefined) {
                out[key] = val;
            }
        }
        return out;
    };

    const applySchemaField = (val, spec) => {
        if (val === undefined) {
            if (spec && 'default' in spec) {
                return Array.isArray(spec.default) ? [...spec.default] : spec.default;
            }
            return undefined;
        }
        if (Array.isArray(spec?.type) && spec.type[0]?.def && Array.isArray(val)) {
            return val.map((item) => hydrateSubdoc(item, spec.type[0]));
        }
        if (typeof val === 'string' && spec && spec.trim) {
            return val.trim();
        }
        return val;
    };

    const hydrate = (raw) => {
        const out = { _id: raw._id };
        for (const [key, spec] of Object.entries(schemaDef)) {
            const val = applySchemaField(raw[key], spec);
            if (val !== undefined) {
                out[key] = val;
            }
        }
        return out;
    };

    const fakeMongoose = {
        Schema: class {
            constructor(def, options) {
                this.def = def;
                this.options = options;
            }
        },
        model(_name, schema) {
            schemaDef = schema.def;
            return class Model {
                constructor(input) {
                    Object.assign(this, hydrate({ ...input, _id: input._id ?? nextId++ }));
                }
                save(cb) {
                    docs.push({ ...this });
                    if (cb) cb();
                }
                static deleteOne(query, cb) {
                    const idx = docs.findIndex((d) => d._id === query._id);
                    if (idx >= 0) docs.splice(idx, 1);
                    if (cb) cb();
                }
                static async findOne(query) {
                    const doc = docs.find((d) => d._id === query._id);
                    return doc ? hydrate(doc) : null;
                }
                static async findOneAndUpdate(target, changes, _opts, cb) {
                    const doc = docs.find((d) => d._id === target._id);
                    assert.ok(doc, `Mission not found for _id=${target._id}`);
                    for (const [key, val] of Object.entries(changes)) {
                        if (key in schema.def) {
                            const spec = schema.def[key];
                            doc[key] = applySchemaField(val, spec);
                        }
                    }
                    if (cb) cb();
                    return hydrate(doc);
                }
                static find(cb) {
                    const result = docs.map(hydrate);
                    if (cb) cb(null, result);
                    return Promise.resolve(result);
                }
            };
        },
    };

    const missionMod = loadTsModule('lib/bin/models/mission.ts', {
        mongoose: fakeMongoose,
    });
    const socketsMod = loadTsModule('lib/shared/constants.sockets.ts', {});
    const controllerMod = loadTsModule('lib/modules/mission/mission.controller.ts', {
        '../../bin/models/mission': missionMod,
        '../../bin/server': {
            Server: {
                socketio: () => ({
                    sockets: {
                        emit: (event) => emittedEvents.push(event),
                    },
                }),
            },
        },
        '../../bin/data/mockmissions': { MOCKMISSIONS: [] },
        '../../shared/constants.sockets': socketsMod,
    });

    const routes = {};
    const routesMod = loadTsModule('lib/routes/mission.routes.ts', {
        'express-async-router': {
            AsyncRouter: () => ({
                route: (routePath) => ({
                    get: (handler) => {
                        routes[`GET ${routePath}`] = handler;
                    },
                    post: (handler) => {
                        routes[`POST ${routePath}`] = handler;
                    },
                    put: (handler) => {
                        routes[`PUT ${routePath}`] = handler;
                    },
                }),
            }),
        },
        '../modules/mission/mission.controller': controllerMod,
    });
    routesMod.MissionRoutes.getRoutes();

    const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

    const postUpdate = async (body) => {
        routes['POST /update']({ body }, {});
        await flushAsync();
    };

    const putUpdate = async (body) => {
        routes['PUT /update']({ body }, {});
        await flushAsync();
    };

    const getAll = async () => {
        let payload = null;
        await routes['GET /']({}, { json: (data) => { payload = data; }, status: () => {} });
        return payload;
    };

    return {
        docs,
        emittedEvents,
        schemaDef,
        missionMod,
        routes,
        postUpdate,
        putUpdate,
        getAll,
    };
}

test('MissionSchema defines iccMissionCode as optional trimmed string defaulting to empty string', () => {
    const { schemaDef } = createMissionTestHarness();
    assert.deepEqual(schemaDef.iccMissionCode, {
        type: String,
        required: false,
        default: '',
        trim: true,
    });
});

test('POST /api/missions/new persists trimmed iccMissionCode and defaults omitted/undefined/null to empty string', async () => {
    const { routes, docs, emittedEvents, getAll } = createMissionTestHarness();

    routes['POST /new']({
        body: { priority: 1, creationtimestamp: 1000, title: 'With Code', iccMissionCode: '  ICC-240-A  ' },
    }, {});
    routes['POST /new']({
        body: { priority: 2, creationtimestamp: 1001, title: 'Omitted' },
    }, {});
    routes['POST /new']({
        body: { priority: 3, creationtimestamp: 1002, title: 'Undefined', iccMissionCode: undefined },
    }, {});
    routes['POST /new']({
        body: { priority: 4, creationtimestamp: 1003, title: 'Null', iccMissionCode: null },
    }, {});

    assert.equal(docs[0].iccMissionCode, 'ICC-240-A');
    assert.equal(docs[1].iccMissionCode, '');
    assert.equal(docs[2].iccMissionCode, '');
    assert.equal(docs[3].iccMissionCode, '');

    const all = await getAll();
    assert.deepEqual(
        all.map((m) => m.iccMissionCode),
        ['ICC-240-A', '', '', '']
    );
    assert.deepEqual(emittedEvents, [
        'MissionUpdate',
        'MissionUpdate',
        'MissionUpdate',
        'MissionUpdate',
    ]);
});

test('POST /api/missions/update updates, clears, and preserves iccMissionCode when omitted', async () => {
    const { routes, docs, emittedEvents, getAll } = createMissionTestHarness();

    routes['POST /new']({
        body: { priority: 1, creationtimestamp: 1000, title: 'Mission Alpha', iccMissionCode: 'ICC-001' },
    }, {});

    // Omitting iccMissionCode (older client) preserves existing code
    await routes['POST /update']({
        body: { _id: 1, title: 'Mission Alpha Renamed' },
    }, {});
    assert.equal(docs[0].title, 'Mission Alpha Renamed');
    assert.equal(docs[0].iccMissionCode, 'ICC-001');

    // Sending undefined also preserves existing code
    await routes['POST /update']({
        body: { _id: 1, title: 'Mission Alpha v2', iccMissionCode: undefined },
    }, {});
    assert.equal(docs[0].iccMissionCode, 'ICC-001');

    // Updating iccMissionCode persists trimmed value
    await routes['POST /update']({
        body: { _id: 1, iccMissionCode: '  ICC-002  ' },
    }, {});
    assert.equal(docs[0].iccMissionCode, 'ICC-002');

    // Clearing with empty string resets to ''
    await routes['POST /update']({
        body: { _id: 1, iccMissionCode: '' },
    }, {});
    assert.equal(docs[0].iccMissionCode, '');

    // Set again then clear with whitespace-only string -> ''
    await routes['POST /update']({
        body: { _id: 1, iccMissionCode: 'ICC-003' },
    }, {});
    await routes['POST /update']({
        body: { _id: 1, iccMissionCode: '   ' },
    }, {});
    assert.equal(docs[0].iccMissionCode, '');

    // Set again then clear with null -> ''
    await routes['POST /update']({
        body: { _id: 1, iccMissionCode: 'ICC-004' },
    }, {});
    await routes['POST /update']({
        body: { _id: 1, iccMissionCode: null },
    }, {});
    assert.equal(docs[0].iccMissionCode, '');

    const all = await getAll();
    assert.equal(all[0].iccMissionCode, '');
    assert.equal(emittedEvents.length, 9);
    assert.ok(emittedEvents.every((ev) => ev === 'MissionUpdate'));
});

test('GET /api/missions/ loads legacy MongoDB mission documents without optional fields cleanly', async () => {
    const { docs, getAll } = createMissionTestHarness();

    docs.push({
        _id: 99,
        priority: 5,
        creationtimestamp: 500,
        title: 'Legacy Mission',
        icdate: '01-01-239',
        shuttle: 'Old Shuttle',
    });

    const all = await getAll();
    assert.equal(all.length, 1);
    assert.equal(all[0].title, 'Legacy Mission');
    assert.equal(all[0].iccMissionCode, '');
    assert.equal(all[0].pilot1, '');
    assert.equal(all[0].pilot2, '');
    assert.deepEqual(all[0].shuttles, []);
    assert.equal(all[0].returnedTime, null);
});

test('MissionSchema defines returnedTime as optional Date defaulting to null', () => {
    const { schemaDef } = createMissionTestHarness();
    assert.deepEqual(schemaDef.returnedTime, {
        type: Date,
        required: false,
        default: null,
    });
});

test('POST /api/missions/new parses valid returnedTime and defaults omitted/null/empty/invalid to null', async () => {
    const { routes, docs, emittedEvents, getAll } = createMissionTestHarness();
    const iso = '2026-12-02T14:30:00.000Z';
    const epochMs = Date.parse('2026-12-02T15:00:00.000Z');

    routes['POST /new']({
        body: { priority: 1, creationtimestamp: 1000, title: 'Omitted' },
    }, {});
    routes['POST /new']({
        body: { priority: 2, creationtimestamp: 1001, title: 'Null', returnedTime: null },
    }, {});
    routes['POST /new']({
        body: { priority: 3, creationtimestamp: 1002, title: 'Empty', returnedTime: '' },
    }, {});
    routes['POST /new']({
        body: { priority: 4, creationtimestamp: 1003, title: 'ISO', returnedTime: iso },
    }, {});
    routes['POST /new']({
        body: { priority: 5, creationtimestamp: 1004, title: 'Epoch', returnedTime: epochMs },
    }, {});
    routes['POST /new']({
        body: { priority: 6, creationtimestamp: 1005, title: 'Invalid', returnedTime: 'not-a-date' },
    }, {});
    routes['POST /new']({
        body: { priority: 7, creationtimestamp: 1006, title: 'Bool', returnedTime: true },
    }, {});

    assert.equal(docs[0].returnedTime, null);
    assert.equal(docs[1].returnedTime, null);
    assert.equal(docs[2].returnedTime, null);
    assert.ok(docs[3].returnedTime instanceof Date);
    assert.equal(docs[3].returnedTime.toISOString(), iso);
    assert.ok(docs[4].returnedTime instanceof Date);
    assert.equal(docs[4].returnedTime.getTime(), epochMs);
    assert.equal(docs[5].returnedTime, null);
    assert.equal(docs[6].returnedTime, null);

    const all = await getAll();
    assert.equal(all[0].returnedTime, null);
    assert.equal(all[3].returnedTime.toISOString(), iso);
    assert.equal(emittedEvents.length, 7);
    assert.ok(emittedEvents.every((ev) => ev === 'MissionUpdate'));
});

test('POST /api/missions/update sets, clears, preserves, and applies Returned fallback for returnedTime', async () => {
    const { routes, docs, emittedEvents, postUpdate, getAll } = createMissionTestHarness();
    const returnedIso = '2026-12-02T14:45:00.000Z';

    routes['POST /new']({
        body: { priority: 1, creationtimestamp: 1000, title: 'Mission Beta', status: 'Departed' },
    }, {});
    assert.equal(docs[0].returnedTime, null);

    // Update to Returned with explicit returnedTime ISO string
    await postUpdate({ _id: 1, status: 'Returned', returnedTime: returnedIso });
    assert.ok(docs[0].returnedTime instanceof Date);
    assert.equal(docs[0].returnedTime.toISOString(), returnedIso);
    assert.equal(docs[0].status, 'Returned');

    // Older client omits returnedTime on unrelated update -> preserves existing returnedTime
    await postUpdate({ _id: 1, title: 'Mission Beta Updated' });
    assert.equal(docs[0].returnedTime.toISOString(), returnedIso);

    // Older client resends status: 'Returned' without returnedTime -> preserves existing returnedTime
    await postUpdate({ _id: 1, status: 'Returned', title: 'Mission Beta Still Returned' });
    assert.equal(docs[0].returnedTime.toISOString(), returnedIso);

    // Invalid non-empty returnedTime does not overwrite with Invalid Date
    await postUpdate({ _id: 1, returnedTime: 'not-a-valid-date' });
    assert.equal(docs[0].returnedTime.toISOString(), returnedIso);

    // Clear returnedTime back to null when status changes away from Returned
    await postUpdate({ _id: 1, status: 'Departed', returnedTime: null });
    assert.equal(docs[0].status, 'Departed');
    assert.equal(docs[0].returnedTime, null);

    // Defensive fallback: status set to 'returned' (case-insensitive) with returnedTime omitted -> sets new Date()
    const beforeMs = Date.now();
    await postUpdate({ _id: 1, status: '  returned  ' });
    const afterMs = Date.now();
    assert.ok(docs[0].returnedTime instanceof Date);
    assert.ok(docs[0].returnedTime.getTime() >= beforeMs && docs[0].returnedTime.getTime() <= afterMs);

    // Clearing with empty string '' resets returnedTime to null
    await postUpdate({ _id: 1, status: 'Planned', returnedTime: '' });
    assert.equal(docs[0].returnedTime, null);

    const all = await getAll();
    assert.equal(all[0].returnedTime, null);
    assert.equal(emittedEvents.length, 8);
    assert.ok(emittedEvents.every((ev) => ev === 'MissionUpdate'));
});

test('MissionSchema defines pilot1 and pilot2 as optional trimmed strings defaulting to empty string', () => {
    const { schemaDef } = createMissionTestHarness();
    assert.deepEqual(schemaDef.pilot1, {
        type: String,
        required: false,
        default: '',
        trim: true,
    });
    assert.deepEqual(schemaDef.pilot2, {
        type: String,
        required: false,
        default: '',
        trim: true,
    });
});

test('POST /api/missions/new persists trimmed pilot1/pilot2 and defaults omitted/undefined/null to empty string', async () => {
    const { routes, docs, emittedEvents, getAll } = createMissionTestHarness();

    routes['POST /new']({
        body: {
            priority: 1,
            creationtimestamp: 1000,
            title: 'With Pilots',
            shuttle: 'Apollo',
            pilot1: '  Lt. Vance  ',
            pilot2: '  Ens. Kael  ',
        },
    }, {});
    routes['POST /new']({
        body: { priority: 2, creationtimestamp: 1001, title: 'Omitted Pilots' },
    }, {});
    routes['POST /new']({
        body: {
            priority: 3,
            creationtimestamp: 1002,
            title: 'Undefined And Null Pilots',
            pilot1: undefined,
            pilot2: null,
        },
    }, {});

    assert.equal(docs[0].pilot1, 'Lt. Vance');
    assert.equal(docs[0].pilot2, 'Ens. Kael');
    assert.equal(docs[1].pilot1, '');
    assert.equal(docs[1].pilot2, '');
    assert.equal(docs[2].pilot1, '');
    assert.equal(docs[2].pilot2, '');

    const all = await getAll();
    assert.deepEqual(
        all.map((m) => [m.pilot1, m.pilot2]),
        [
            ['Lt. Vance', 'Ens. Kael'],
            ['', ''],
            ['', ''],
        ]
    );
    assert.equal(emittedEvents.length, 3);
    assert.ok(emittedEvents.every((ev) => ev === 'MissionUpdate'));
});

test('POST /api/missions/update updates, clears, and preserves pilot1 and pilot2 when omitted', async () => {
    const { routes, docs, emittedEvents, postUpdate, getAll } = createMissionTestHarness();

    routes['POST /new']({
        body: {
            priority: 1,
            creationtimestamp: 1000,
            title: 'Shuttle Run',
            shuttle: 'Hermes',
            pilot1: 'Pilot One',
            pilot2: 'Pilot Two',
        },
    }, {});

    // Omitting pilot1 and pilot2 (older client) preserves both
    await postUpdate({ _id: 1, title: 'Shuttle Run Renamed' });
    assert.equal(docs[0].pilot1, 'Pilot One');
    assert.equal(docs[0].pilot2, 'Pilot Two');

    // Sending undefined preserves existing value while updating the other pilot
    await postUpdate({ _id: 1, pilot1: undefined, pilot2: '  Pilot Two Updated  ' });
    assert.equal(docs[0].pilot1, 'Pilot One');
    assert.equal(docs[0].pilot2, 'Pilot Two Updated');

    // Updating pilot1 alone preserves pilot2
    await postUpdate({ _id: 1, pilot1: '  Cmdr. Sol  ' });
    assert.equal(docs[0].pilot1, 'Cmdr. Sol');
    assert.equal(docs[0].pilot2, 'Pilot Two Updated');

    // Clearing both back to '' (e.g. unassigned or non-shuttle travel method)
    await postUpdate({ _id: 1, shuttle: 'On Foot', pilot1: '', pilot2: '   ' });
    assert.equal(docs[0].pilot1, '');
    assert.equal(docs[0].pilot2, '');

    // Assign again then clear via null -> ''
    await postUpdate({ _id: 1, pilot1: 'Pilot A', pilot2: 'Pilot B' });
    await postUpdate({ _id: 1, pilot1: null, pilot2: null });
    assert.equal(docs[0].pilot1, '');
    assert.equal(docs[0].pilot2, '');

    const all = await getAll();
    assert.equal(all[0].pilot1, '');
    assert.equal(all[0].pilot2, '');
    assert.equal(emittedEvents.length, 7);
    assert.ok(emittedEvents.every((ev) => ev === 'MissionUpdate'));
});

test('MissionSchema defines shuttles array with MissionShuttleSchema and defaults to empty array', () => {
    const { schemaDef, missionMod } = createMissionTestHarness();
    assert.equal(schemaDef.shuttles.required, false);
    assert.deepEqual(schemaDef.shuttles.default, []);
    assert.ok(Array.isArray(schemaDef.shuttles.type));
    assert.equal(schemaDef.shuttles.type[0], missionMod.MissionShuttleSchema);
    assert.deepEqual(missionMod.MissionShuttleSchema.options, { _id: false });
    assert.deepEqual(missionMod.MissionShuttleSchema.def, {
        shuttle: { type: String, required: true, trim: true },
        pilot1: { type: String, required: false, default: '', trim: true },
        pilot2: { type: String, required: false, default: '', trim: true },
    });
});

test('POST /api/missions/new persists multi-shuttle entries and defaults omitted/null shuttles to empty array', async () => {
    const { routes, docs, emittedEvents, getAll } = createMissionTestHarness();

    routes['POST /new']({
        body: {
            priority: 1,
            creationtimestamp: 1000,
            title: 'Multi-Shuttle Op',
            shuttle: 'Apollo, Hermes',
            pilot1: 'Lt. Vance',
            pilot2: 'Ens. Kael',
            shuttles: [
                { shuttle: '  Apollo  ', pilot1: '  Lt. Vance  ', pilot2: '  Ens. Kael  ' },
                { shuttle: 'Hermes', pilot1: 'Cmdr. Sol' },
                { shuttle: 'Valkyrie', pilot1: null, pilot2: undefined },
                { shuttle: '   ', pilot1: 'Ignored Blank' },
            ],
        },
    }, {});

    routes['POST /new']({
        body: {
            priority: 2,
            creationtimestamp: 1001,
            title: 'Legacy Client Mission',
            shuttle: 'Apollo',
            pilot1: 'Pilot One',
        },
    }, {});

    routes['POST /new']({
        body: {
            priority: 3,
            creationtimestamp: 1002,
            title: 'Null Shuttles',
            shuttles: null,
        },
    }, {});

    assert.equal(docs[0].shuttle, 'Apollo, Hermes');
    assert.equal(docs[0].pilot1, 'Lt. Vance');
    assert.equal(docs[0].pilot2, 'Ens. Kael');
    assert.deepEqual(docs[0].shuttles, [
        { shuttle: 'Apollo', pilot1: 'Lt. Vance', pilot2: 'Ens. Kael' },
        { shuttle: 'Hermes', pilot1: 'Cmdr. Sol', pilot2: '' },
        { shuttle: 'Valkyrie', pilot1: '', pilot2: '' },
    ]);
    assert.deepEqual(docs[1].shuttles, []);
    assert.deepEqual(docs[2].shuttles, []);

    const all = await getAll();
    assert.deepEqual(all[0].shuttles, [
        { shuttle: 'Apollo', pilot1: 'Lt. Vance', pilot2: 'Ens. Kael' },
        { shuttle: 'Hermes', pilot1: 'Cmdr. Sol', pilot2: '' },
        { shuttle: 'Valkyrie', pilot1: '', pilot2: '' },
    ]);
    assert.deepEqual(all[1].shuttles, []);
    assert.deepEqual(all[2].shuttles, []);
    assert.equal(emittedEvents.length, 3);
    assert.ok(emittedEvents.every((ev) => ev === 'MissionUpdate'));
});

test('POST and PUT /api/missions/update update, clear, and preserve shuttles when omitted', async () => {
    const { routes, docs, emittedEvents, postUpdate, putUpdate, getAll } = createMissionTestHarness();

    routes['POST /new']({
        body: {
            priority: 1,
            creationtimestamp: 1000,
            title: 'Convoy',
            shuttle: 'Apollo, Hermes',
            pilot1: 'Pilot A',
            pilot2: '',
            shuttles: [
                { shuttle: 'Apollo', pilot1: 'Pilot A', pilot2: '' },
                { shuttle: 'Hermes', pilot1: 'Pilot B', pilot2: 'Pilot C' },
            ],
        },
    }, {});

    // Omitting shuttles (older client) preserves existing entries
    await postUpdate({ _id: 1, title: 'Convoy Renamed' });
    assert.equal(docs[0].shuttles.length, 2);
    assert.equal(docs[0].shuttles[1].pilot2, 'Pilot C');

    // Sending undefined preserves existing entries
    await postUpdate({ _id: 1, shuttles: undefined });
    assert.equal(docs[0].shuttles.length, 2);

    // Updating shuttles via PUT /api/missions/update replaces array with normalized entries
    await putUpdate({
        _id: 1,
        shuttle: 'Valkyrie, Athena',
        pilot1: 'Cmdr. Nova',
        pilot2: 'Lt. Reed',
        shuttles: [
            { shuttle: '  Valkyrie  ', pilot1: '  Cmdr. Nova  ', pilot2: '  Lt. Reed  ' },
            { shuttle: 'Athena', pilot1: null },
        ],
    });
    assert.equal(docs[0].shuttle, 'Valkyrie, Athena');
    assert.equal(docs[0].pilot1, 'Cmdr. Nova');
    assert.equal(docs[0].pilot2, 'Lt. Reed');
    assert.deepEqual(docs[0].shuttles, [
        { shuttle: 'Valkyrie', pilot1: 'Cmdr. Nova', pilot2: 'Lt. Reed' },
        { shuttle: 'Athena', pilot1: '', pilot2: '' },
    ]);

    // Clearing shuttles via empty array []
    await postUpdate({ _id: 1, shuttle: 'On Foot', pilot1: '', pilot2: '', shuttles: [] });
    assert.deepEqual(docs[0].shuttles, []);

    // Re-set then clear via null
    await putUpdate({
        _id: 1,
        shuttles: [{ shuttle: 'Apollo', pilot1: 'Pilot X' }],
    });
    assert.equal(docs[0].shuttles.length, 1);
    await postUpdate({ _id: 1, shuttles: null });
    assert.deepEqual(docs[0].shuttles, []);

    const all = await getAll();
    assert.deepEqual(all[0].shuttles, []);
    assert.equal(emittedEvents.length, 7);
    assert.ok(emittedEvents.every((ev) => ev === 'MissionUpdate'));
});
