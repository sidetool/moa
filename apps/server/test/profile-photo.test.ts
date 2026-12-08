import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';

const owner = { 'x-moa-account': 'a', 'x-moa-role': 'member' };
const other = { ...owner, 'x-moa-account': 'b' };
async function fixture(t: TestContext, pin?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'moa-photo-'));
  const mediaRoot = join(dir, 'media');
  await mkdir(mediaRoot);
  const { app, db } = await buildApp({ dataDir: dir, mediaRoot, webDir: join(dir, 'web'), requireAccount: true }, false);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const create = await app.inject({ method: 'POST', url: '/api/profiles', headers: owner, payload: { name: 'Photo', pin } });
  assert.equal(create.statusCode, 201);
  const id = create.json().id;
  const profile = '/api/profiles/' + id, url = profile + '/photo';
  const unlocked = { ...owner, ...(pin && { cookie: String(create.headers['set-cookie']).split(';')[0] }) };
  const put = (payload: Buffer, type: string, headers: Record<string, string> = unlocked) => app.inject({
    method: 'PUT', url, headers: { ...headers, 'content-type': type }, payload,
  });
  const patch = (payload: object) => app.inject({ method: 'PATCH', url: profile, headers: unlocked, payload });
  return { app, db, id, profile, url, put, patch, unlocked };
}

function twoColors(width: number, height: number) {
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) rgb[i * 3 + (i < width * height / 2 ? 0 : 2)] = 255;
  return rgb;
}
const png = () => sharp({ create: { width: 16, height: 8, channels: 3, background: '#126abc' } }).png().toBuffer();

test('JPEG orientation, PNG, WebP and the first GIF frame become stripped 256px versioned WebPs', async t => {
  const { app, id, url, put } = await fixture(t);
  const rgb = twoColors(40, 80);
  const raw = { width: 40, height: 80, channels: 3 as const };
  const jpeg = await sharp(rgb, { raw }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const gif = await sharp(rgb, { raw: { ...raw, pageHeight: 40 } }).gif({ delay: [100, 100] }).toBuffer();
  assert.equal((await sharp(gif).metadata()).pages, 2);
  const files: [string, Buffer][] = [
    ['jpeg', jpeg], ['png', await png()], ['webp', await sharp(rgb, { raw }).webp().toBuffer()], ['gif', gif],
  ];
  let previous: string | undefined;
  for (const [format, file] of files) {
    const uploaded = await put(file, 'image/' + format);
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    const profile = uploaded.json();
    assert.equal(profile.id, id);
    assert.match(profile.avatar, /^photo:[0-9a-f]{16}$/);
    const version = profile.avatar.slice(6);
    const get = await app.inject({ url: url + '?v=' + version, headers: owner });
    assert.equal(get.statusCode, 200);
    assert.equal(get.headers['cache-control'], 'private, max-age=31536000, immutable');
    assert.match(String(get.headers.vary), /Cookie/i);
    assert.equal(get.headers.etag, '"' + version + '"');
    assert.equal(get.headers['content-type'], 'image/webp');
    assert.equal(createHash('sha256').update(get.rawPayload).digest('hex').slice(0, 16), version);
    const image = sharp(get.rawPayload), meta = await image.metadata();
    assert.deepEqual([meta.format, meta.width, meta.height, meta.pages ?? 1], ['webp', 256, 256, 1]);
    assert.deepEqual([meta.orientation, meta.exif, meta.icc, meta.xmp, meta.iptc], Array(5).fill(undefined));
    const pixels = await image.removeAlpha().raw().toBuffer();
    const left = (128 * 256 + 12) * 3, right = (128 * 256 + 244) * 3;
    if (format === 'jpeg') assert.ok(pixels[left + 2] > 235 && pixels[right] > 235, 'rotated left is blue, right is red');
    if (format === 'gif') assert.ok(pixels[left] > 235 && pixels[right] > 235, 'both sides are from the red first frame');
    if (previous) {
      const stale = await app.inject({ url: url + '?v=' + previous, headers: owner });
      assert.equal(stale.statusCode, 404);
      assert.match(String(stale.headers['cache-control']), /no-store/);
    }
    previous = version;
    const current = await app.inject({ url, headers: owner });
    assert.equal(current.headers['cache-control'], 'private, no-store');
    assert.deepEqual(current.rawPayload, get.rawPayload);
    assert.equal((await app.inject({ url, headers: { ...owner, 'if-none-match': String(get.headers.etag) } })).statusCode, 304);
  }
});

test('ownership gates all reads and writes; PIN gates edits while the picker can read', async t => {
  const { app, url, put, unlocked } = await fixture(t, '1234');
  const bytes = await png();
  assert.equal((await put(bytes, 'image/png', owner)).statusCode, 401);
  assert.equal((await put(bytes, 'image/png', other)).statusCode, 404);
  const result = await put(bytes, 'image/png');
  assert.equal(result.statusCode, 200, result.body);
  const versioned = url + '?v=' + result.json().avatar.slice(6);
  assert.equal((await app.inject(versioned)).statusCode, 401);
  assert.equal((await app.inject({ url: versioned, headers: other })).statusCode, 404);
  assert.equal((await app.inject({ url: versioned, headers: owner })).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url, headers: owner })).statusCode, 401);
  assert.equal((await app.inject({ method: 'DELETE', url, headers: other })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url, headers: unlocked })).statusCode, 204);
  assert.equal((await app.inject({ url, headers: owner })).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/profiles', headers: owner })).json()[0].avatar, null);
});

test('bad upload types, damaged bytes and byte/pixel limits preserve the previous photo', async t => {
  const { app, put } = await fixture(t);
  const bytes = await png();
  const before = (await put(bytes, 'image/png')).json().avatar;
  const wide = await sharp({ create: { width: 8193, height: 1, channels: 3, background: 'black' } }).png().toBuffer();
  const cases: [Buffer, string, number, string][] = [
    [bytes, 'application/json', 415, 'unsupported-image'], [bytes, 'image/svg+xml', 415, 'unsupported-image'],
    [bytes, 'image/jpeg', 415, 'unsupported-image'], [Buffer.from('invalid'), 'image/png', 422, 'invalid-image'],
    [Buffer.alloc(0), 'image/png', 422, 'invalid-image'], [bytes.subarray(0, 32), 'image/png', 422, 'invalid-image'],
    [Buffer.alloc(4 * 1024 * 1024 + 1), 'image/png', 413, 'image-too-large'], [wide, 'image/png', 413, 'image-too-large'],
  ];
  for (const [payload, mime, status, code] of cases) {
    const failed = await put(payload, mime);
    assert.equal(failed.statusCode, status, failed.body);
    assert.equal(failed.json().error, code);
  }
  assert.match(before, /^photo:/);
  assert.equal((await app.inject({ url: '/api/profiles', headers: owner })).json()[0].avatar, before);
  assert.equal((await app.inject({ method: 'POST', url: '/api/profiles', headers: { ...owner, 'content-type': 'image/png' }, payload: bytes })).statusCode, 415);
});

test('PATCH accepts only its own current photo, clears photos for presets or null, and deletion cascades', async t => {
  const { app, db, id, profile, url, put, patch } = await fixture(t);
  const bytes = await png(), avatar = (await put(bytes, 'image/png')).json().avatar;
  assert.equal((await patch({ name: 'Renamed' })).json().avatar, avatar);
  assert.equal((await patch({ avatar })).json().avatar, avatar);
  assert.equal((await patch({ avatar: 'photo:ffffffffffffffff' })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/profiles', headers: owner, payload: { name: 'New', avatar } })).statusCode, 400);
  const sibling = (await app.inject({ method: 'POST', url: '/api/profiles', headers: owner, payload: { name: 'Sibling' } })).json();
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/profiles/' + sibling.id, headers: owner, payload: { avatar } })).statusCode, 400);
  for (const preset of ['cat-1', null]) {
    await put(bytes, 'image/png');
    assert.equal((await patch({ avatar: preset })).json().avatar, preset);
    assert.equal(db.get('SELECT 1 FROM profile_photos WHERE profile_id=?', id), undefined);
    assert.equal((await app.inject({ method: 'DELETE', url, headers: owner })).statusCode, 204);
    assert.equal((await patch({ name: 'Still current' })).json().avatar, preset);
    assert.equal((await patch({ avatar })).statusCode, 400);
  }
  await put(bytes, 'image/png');
  assert.equal((await app.inject({ method: 'DELETE', url: profile, headers: owner })).statusCode, 204);
  assert.equal(db.get('SELECT 1 FROM profile_photos WHERE profile_id=?', id), undefined);
});
