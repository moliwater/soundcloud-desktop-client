// Runs the real src/scapi.js against a fake SoundCloud: npm test
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

const OLD = 'a'.repeat(32);
const NEW = 'b'.repeat(32);
const SCAPI = require.resolve('../src/scapi.js');

// api(call) answers API requests; siteId() is the id on soundcloud.com, or null when the site is down.
function start({ api, siteId }) {
  const calls = [];
  let siteLoads = 0;
  const saved = { scClientId: OLD };
  const reply = (status, body = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const session = {
    cookies: { get: async () => [{ name: 'oauth_token', domain: '.soundcloud.com', value: 'token' }] },
    fetch: async (url, init = {}) => {
      if (url === 'https://soundcloud.com/') {
        siteLoads++;
        return siteId() ? reply(200, `client_id:"${siteId()}"`) : reply(503);
      }
      const call = { method: init.method, id: new URL(url).searchParams.get('client_id'), signedIn: !!init.headers.Authorization, body: init.body };
      calls.push(call);
      return reply(...api(call));
    },
  };
  const fakes = { electron: { app: {}, session: { fromPartition: () => session } }, './store': { get: (k) => saved[k], set: (k, v) => (saved[k] = v) } };
  const load = Module._load;
  Module._load = (name, ...rest) => fakes[name] || load(name, ...rest);
  delete require.cache[SCAPI];
  try {
    return { scapi: require(SCAPI), calls, saved, siteLoads: () => siteLoads };
  } finally {
    Module._load = load;
  }
}

const LIST = { collection: [] };

test('a changed client id is picked up and the request retried signed in', async () => {
  const { scapi, calls, saved } = start({ siteId: () => NEW, api: (c) => (c.id === NEW ? [200, LIST] : [401]) });
  await scapi.call('search', ['x']);
  assert.deepStrictEqual(calls.map((c) => [c.id, c.signedIn]), [[OLD, true], [NEW, true]]);
  assert.strictEqual(saved.scClientId, NEW);
});

test('a write that succeeds on the retry with an empty answer is not an error', async () => {
  const { scapi, calls } = start({ siteId: () => NEW, api: (c) => (c.id === NEW ? [200, ''] : [401]) });
  assert.strictEqual((await scapi.call('createPlaylist', ['Mix'])).title, 'Mix');
  assert.strictEqual(calls.length, 2);
});

test('a refused sign-in still shows public pages, without re-reading the site each time', async () => {
  const { scapi, siteLoads } = start({ siteId: () => OLD, api: (c) => (c.signedIn ? [401] : [200, LIST]) });
  for (let i = 0; i < 5; i++) assert.deepStrictEqual((await scapi.call('search', ['x'])).items, []);
  assert.strictEqual(siteLoads(), 1);
});

test('a failed client id check does not look like being signed out', async () => {
  const { scapi } = start({ siteId: () => null, api: () => [401] });
  await assert.rejects(scapi.whoAmI('p'), /website returned 503/);
});

for (const [name, siteId] of [['the id check fails', () => null], ['the sign-in is refused', () => OLD]]) {
  test(`addToPlaylist saves nothing when ${name}`, async () => {
    // Signed out, SoundCloud leaves out private songs (2 is missing here).
    const { scapi, calls } = start({ siteId, api: (c) => (c.method === 'PUT' ? [200] : c.signedIn ? [401] : [200, { kind: 'playlist', tracks: [{ id: 1 }, { id: 3 }] }]) });
    await assert.rejects(scapi.call('addToPlaylist', [9, 4]));
    assert.ok(!calls.some((c) => c.method === 'PUT'));
  });
}

const check = (type) => [403, { url: `https://geo.captcha-delivery.com/captcha/?cid=1&t=${type}&s=2` }];
const ME = { kind: 'user', id: 7, username: 'Me' };

test('a like opens the check as something the user asked for, then goes through', async () => {
  let human = false;
  const asked = [];
  const { scapi } = start({ siteId: () => OLD, api: (c) => (c.method === 'GET' ? [200, ME] : human ? [200, ''] : check('fe')) });
  scapi.onChallenge(async (_partition, _url, byUser) => (asked.push(byUser), (human = true)));
  assert.strictEqual(await scapi.call('setLike', [1, true]), true);
  assert.deepStrictEqual(asked, [true]);
});

test('a plain block opens no check window and says so', async () => {
  const { scapi } = start({ siteId: () => OLD, api: (c) => (c.method === 'GET' ? [200, ME] : check('bv')) });
  scapi.onChallenge(() => assert.fail('opened a check that cannot be passed'));
  await assert.rejects(scapi.call('setLike', [1, true]), /\[REFUSED\]/);
});

test('play history never opens the check, and pauses until it is passed', async () => {
  let human = false;
  const { scapi, calls } = start({ siteId: () => OLD, api: (c) => (c.method === 'GET' ? [200, ME] : human ? [200, ''] : check('fe')) });
  scapi.onChallenge(() => assert.fail('opened without the user asking'));
  await scapi.call('recordPlay', [1]);
  await scapi.call('recordPlay', [2]);
  assert.strictEqual(calls.length, 1);
  scapi.onChallenge(async () => (human = true));
  await scapi.call('setLike', [1, true]);
  calls.length = 0;
  await scapi.call('recordPlay', [3]);
  assert.strictEqual(calls.length, 1);
});
