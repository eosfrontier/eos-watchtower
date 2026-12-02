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

    // Mimics Mongoose strict schema persistence, trim setter, and default hydration
    // (including Mongoose's real behavior where explicit null does NOT trigger default).
    const applySchemaField = (val, spec) => {
        if (val === undefined) {
            return spec && 'default' in spec ? spec.default : undefined;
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
            constructor(def) {
                this.def = def;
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
                static async findOneAndUpdate(target, changes, _opts, cb) {
                    const doc = docs.find((d) => d._id === target._id);
                    assert.ok(doc, `Mission not found for _id=${target._id}`);
                    for (const [key, val] of Object.entries(changes)) {
                        if (key in schema.def) {
                            const spec = schema.def[key];
                            doc[key] = typeof val === 'string' && spec && spec.trim ? val.trim() : val;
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
                }),
            }),
        },
        '../modules/mission/mission.controller': controllerMod,
    });
    routesMod.MissionRoutes.getRoutes();

    const getAll = async () => {
        let payload = null;
        await routes['GET /']({}, { json: (data) => { payload = data; }, status: () => {} });
        return payload;
    };

    return {
        docs,
        emittedEvents,
        schemaDef,
        routes,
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

test('GET /api/missions/ loads legacy MongoDB mission documents without iccMissionCode cleanly', async () => {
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
});
