import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import type { WebsitePlugin, WebsitePluginPackage } from '@moa/shared';
import { Store } from '../src/db.js';
import { registerWebsitePlugins } from '../src/plugins/service.js';

const ids = ['anime-schedule', 'release-calendar', 'title-people', 'trending-titles', 'watchlist-news'];
function packageFromSource(id: string): WebsitePluginPackage {
  const root = new URL(`../../../plugins/${id}/`, import.meta.url);
  return { ...JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8')), script: readFileSync(new URL('plugin.js', root), 'utf8') };
}

function start(db: Store) {
  const app = Fastify();
  registerWebsitePlugins(app, db);
  return app;
}

test('five starter packages are initially off and use the normal enable, update, delete and reinstall flows', async t => {
  const db = new Store(tmpdir(), new DatabaseSync(':memory:'));
  const version = process.env.MOA_VERSION;
  process.env.MOA_VERSION = '1.0.0';
  t.after(() => { if (version === undefined) delete process.env.MOA_VERSION; else process.env.MOA_VERSION = version; });
  let app = start(db);
  t.after(async () => { await app.close(); db.close(); });
  const list = async () => (await app.inject('/api/plugins')).json<WebsitePlugin[]>();
  const runtime = async () => (await app.inject('/api/plugin-runtime')).json<WebsitePlugin[]>().map(p => p.id);
  const fresh = await list();
  assert.deepEqual(fresh.map(p => p.id), ids);
  assert.ok(fresh.every(p => !p.enabled));
  assert.deepEqual(await runtime(), []);
  const pkg = packageFromSource('title-people');
  assert.equal((await app.inject(`/api/plugin-runtime/${pkg.id}`)).statusCode, 404);
  const upload = (payload: WebsitePluginPackage) => app.inject({ method: 'POST', url: '/api/admin/plugins', payload });
  assert.equal((await upload(pkg)).json().enabled, false);
  const toggle = await app.inject({ method: 'PATCH', url: `/api/admin/plugins/${pkg.id}`, payload: { enabled: true } });
  assert.equal(toggle.json().enabled, true);
  assert.equal((await app.inject(`/api/plugin-runtime/${pkg.id}`)).json().script, pkg.script);
  const custom = { ...pkg, script: '// personal version', updateUrl: 'https://plugins.example.org/people.zip' };
  assert.equal((await upload(custom)).json().enabled, true);
  await app.close();
  app = start(db);
  assert.deepEqual(await runtime(), [pkg.id]);
  assert.equal((await app.inject(`/api/plugin-runtime/${pkg.id}`)).json().script, custom.script);
  db.run("INSERT INTO profiles(id,name,color,kids,created_at) VALUES('one','One','blue',0,'today')");
  db.run("INSERT INTO website_plugin_data VALUES(?,'one','{}')", pkg.id);
  for (const id of [pkg.id, 'release-calendar']) {
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/plugins/${id}` })).statusCode, 204);
  }
  await app.close();
  app = start(db);
  assert.deepEqual((await list()).map(p => p.id), ids.filter(id => id !== pkg.id && id !== 'release-calendar'));
  assert.equal(db.get('SELECT * FROM website_plugin_data WHERE plugin_id=?', pkg.id), undefined);
  assert.equal((await upload(pkg)).json().enabled, true);
});

test('the first startup preserves existing packages, toggle state and data, and respects the 32-plugin limit', async t => {
  for (const count of [31, 32]) {
    const db = new Store(tmpdir(), new DatabaseSync(':memory:'));
    db.db.exec(`CREATE TABLE website_plugins(id TEXT PRIMARY KEY,package TEXT NOT NULL,enabled INTEGER NOT NULL);
      CREATE TABLE website_plugin_data(plugin_id TEXT REFERENCES website_plugins(id) ON DELETE CASCADE,profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,value TEXT NOT NULL,PRIMARY KEY(plugin_id,profile_id));
      INSERT INTO profiles(id,name,color,kids,created_at) VALUES('one','One','blue',0,'today');`);
    const saved = [
      { ...packageFromSource('anime-schedule'), version: '0.0.1', script: '// older version' },
      { ...packageFromSource('title-people'), updateUrl: 'https://plugins.example.org/people.zip' },
      packageFromSource('korean-boxoffice'), packageFromSource('title-reviews')
    ];
    for (const [index, pkg] of saved.entries()) {
      db.run('INSERT INTO website_plugins VALUES(?,?,?)', pkg.id, JSON.stringify(pkg), index % 2);
      db.run("INSERT INTO website_plugin_data VALUES(?,'one',?)", pkg.id, JSON.stringify({ saved: pkg.id }));
    }
    for (let i = saved.length; i < count; i++) {
      const pkg = { ...saved[0], id: `custom-${i}` };
      db.run('INSERT INTO website_plugins VALUES(?,?,0)', pkg.id, JSON.stringify(pkg));
    }
    let app = start(db);
    t.after(async () => { await app.close(); db.close(); });
    assert.equal(db.get('SELECT count(*) AS n FROM website_plugins')!.n, 32);
    const seeded = db.all("SELECT id,enabled FROM website_plugins WHERE id IN ('release-calendar','trending-titles','watchlist-news')");
    assert.equal(seeded.length, 32 - count);
    assert.ok(seeded.every(p => p.enabled === 0));
    for (const [index, pkg] of saved.entries()) {
      const row = db.get('SELECT * FROM website_plugins WHERE id=?', pkg.id)!;
      assert.equal(row.package, JSON.stringify(pkg));
      assert.equal(row.enabled, index % 2);
      assert.deepEqual(JSON.parse(db.get('SELECT value FROM website_plugin_data WHERE plugin_id=?', pkg.id)!.value), { saved: pkg.id });
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/plugins', payload: { ...saved[0], id: 'over-limit' } })).statusCode, 409);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/admin/plugins/custom-4' })).statusCode, 204);
    await app.close();
    app = start(db);
    assert.equal(db.get('SELECT count(*) AS n FROM website_plugins')!.n, 31);
  }
});
