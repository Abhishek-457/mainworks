import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Principal } from '../src/model.js';
import { DEFAULT_MAP_PREFERENCE, MAP_THEMES, MAP_VIEWS } from '../src/model/map-preferences.js';
import { mapPreferenceSchema } from '../src/model-boundary/map-preferences.js';
import { signInDatabase } from './helpers/sign-in-database.js';
import { localRequest } from './helpers/local-request.js';
import { listen } from './helpers/http-server.js';

// GY-5118 AC-1: the Map's theme and view are each signed-in viewer's own. The control plane keeps
// the choice against the viewer, so it survives a reload and a new sign-in for the same person, and
// it is never another viewer's. A choice is one of the three themes and one of the two views.

const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
const mate: Principal = { id: 'mate', role: 'admin', sessionKind: 'human' };
const watcher: Principal = { id: 'watcher', role: 'reader', sessionKind: 'human' };
const token = (actor: Principal) => `${actor.id}-${'x'.repeat(32)}`;

test('unit:map-preference — a choice is one of the three themes and one of the two views, both named; anything else is refused naming the field', () => {
  assert.deepEqual([...MAP_THEMES], ['frontier', 'highlands', 'colony'], 'the owner\'s three themes (design/map), in its order');
  assert.deepEqual([...MAP_VIEWS], ['2d', '3d']);
  assert.deepEqual(DEFAULT_MAP_PREFERENCE, { theme: 'frontier', view: '3d' }, 'a viewer who has not chosen sees Frontier in 3D');
  for (const theme of MAP_THEMES) for (const view of MAP_VIEWS) assert.deepEqual(mapPreferenceSchema.parse({ theme, view }), { theme, view });
  const refused = (body: unknown, field: string) => {
    const checked = mapPreferenceSchema.safeParse(body);
    assert.equal(checked.success, false, `${JSON.stringify(body)} is refused`);
    assert.deepEqual(checked.error!.issues[0]!.path, [field], `${JSON.stringify(body)} names ${field}`);
  };
  refused({ theme: 'desert', view: '3d' }, 'theme');
  refused({ theme: 'Frontier', view: '3d' }, 'theme');
  refused({ theme: 'frontier', view: '4d' }, 'view');
  refused({ theme: 'frontier', view: '2D' }, 'view');
  refused({ theme: 'frontier' }, 'view');
  refused({ view: '3d' }, 'theme');
  assert.equal(mapPreferenceSchema.safeParse({ theme: 'frontier', view: '3d', paused: true }).success, false, 'a choice carries nothing else');
});

test('integration:map-preferences — a viewer reads the default until they save; the choice survives a new sign-in for the same viewer and is no other viewer\'s; a refused save changes nothing', async () => {
  const database = await signInDatabase();
  const engine = new Engine(database.store, 120, 'owner/project');
  engine.gitRunner = null;
  const { url, close } = await listen(server(engine, [operator, mate, watcher].map(actor => ({ ...actor, token: token(actor) }))));
  const auth = (bearer?: string): Record<string, string> => bearer ? { Authorization: `Bearer ${bearer}` } : {};
  const get = (bearer?: string) => localRequest(url, '/api/map-preferences', { headers: auth(bearer) });
  const post = (path: string, body: unknown, bearer?: string) => localRequest(url, `/api/${path}`, { method: 'POST', body, headers: { 'Idempotency-Key': randomUUID(), ...auth(bearer) } });
  /** A new sign-in link redeemed: a fresh session for the actor. */
  const session = async (actor: Principal) => {
    const link = await post('sign-in-links', {}, token(actor));
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const signedIn = await post('sign-in', { code: link.body.code });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    assert.match(signedIn.body.token, /^gyh_/);
    return signedIn.body.token as string;
  };
  try {
    // Anyone who has not chosen reads the default: the local viewer who only reads, an owner, a reader.
    for (const bearer of [undefined, token(operator), token(watcher)]) {
      const read = await get(bearer);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body, DEFAULT_MAP_PREFERENCE);
    }
    assert.equal((await post('map-preferences', { theme: 'colony', view: '2d' })).status, 401, 'the local viewer does not write');
    assert.equal((await database.store.pool.query('SELECT count(*)::int AS n FROM viewer_preferences')).rows[0].n, 0);

    // A signed-in viewer saves once; the control plane answers the choice to that viewer from then on.
    const first = await session(operator);
    const saved = await post('map-preferences', { theme: 'highlands', view: '2d' }, first);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body, { theme: 'highlands', view: '2d' }, 'the save answers what it kept');
    assert.deepEqual((await get(first)).body, { theme: 'highlands', view: '2d' });
    // …under a new sign-in for the same viewer, and under the viewer's own token: it is the viewer's, not the session's.
    const second = await session(operator);
    assert.notEqual(second, first);
    assert.deepEqual((await get(second)).body, { theme: 'highlands', view: '2d' }, 'a new sign-in for the same viewer');
    assert.deepEqual((await get(token(operator))).body, { theme: 'highlands', view: '2d' }, 'the same viewer by their token');
    assert.deepEqual((await database.store.pool.query('SELECT principal, data FROM viewer_preferences')).rows, [{ principal: 'operator', data: { theme: 'highlands', view: '2d' } }], 'one row, keyed by the viewer');

    // Another viewer still reads the default, and keeps a choice of their own — a reader too.
    assert.deepEqual((await get(token(mate))).body, DEFAULT_MAP_PREFERENCE, "one viewer's choice is not another's");
    assert.deepEqual((await get(await session(mate))).body, DEFAULT_MAP_PREFERENCE);
    assert.equal((await post('map-preferences', { theme: 'colony', view: '3d' }, token(mate))).status, 200);
    const mateSession = await session(mate);
    assert.deepEqual((await get(mateSession)).body, { theme: 'colony', view: '3d' });
    assert.equal((await post('map-preferences', { theme: 'frontier', view: '2d' }, token(watcher))).status, 200, 'a reader may choose their own look');
    assert.deepEqual((await get(token(watcher))).body, { theme: 'frontier', view: '2d' });
    assert.deepEqual((await get(token(operator))).body, { theme: 'highlands', view: '2d' }, 'the first viewer keeps their own choice');

    // A save changes both at once when both are sent; sending one alone is refused rather than guessed.
    assert.equal((await post('map-preferences', { theme: 'colony', view: '2d' }, first)).status, 200);
    assert.deepEqual((await get(first)).body, { theme: 'colony', view: '2d' });
    for (const [body, field] of [[{ theme: 'desert', view: '3d' }, 'theme'], [{ theme: 'frontier', view: '4d' }, 'view'], [{ theme: 'frontier' }, 'view'], [{ theme: 'frontier', view: '3d', extra: 1 }, undefined]] as const) {
      const refused = await post('map-preferences', body, first);
      assert.equal(refused.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.error, 'Invalid input');
      if (field) assert.deepEqual(refused.body.issues[0].path, [field], `${JSON.stringify(body)} names the field`);
    }
    assert.deepEqual((await get(first)).body, { theme: 'colony', view: '2d' }, 'a refused save changes nothing');
    assert.deepEqual((await database.store.pool.query('SELECT count(*)::int AS n FROM viewer_preferences')).rows[0].n, 3, 'one row per viewer who chose');

    // A stored choice the Map no longer knows — a theme since retired, or a shape it never wrote — reads as no choice: the default, and no error.
    for (const data of ['{"theme":"desert","view":"3d"}', '{"theme":"colony"}', '[]']) {
      await database.store.pool.query('UPDATE viewer_preferences SET data = $2::jsonb WHERE principal = $1', ['mate', data]);
      const read = await get(token(mate));
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body, DEFAULT_MAP_PREFERENCE, `${data} reads as the default`);
    }
    // The viewer then chooses over it: the old row is replaced.
    assert.equal((await post('map-preferences', { theme: 'frontier', view: '3d' }, token(mate))).status, 200);
    assert.deepEqual((await get(token(mate))).body, { theme: 'frontier', view: '3d' });
    assert.deepEqual((await database.store.pool.query('SELECT count(*)::int AS n FROM viewer_preferences')).rows[0].n, 3, 'still one row per viewer');
  } finally {
    await close();
    await database.close();
  }
});
