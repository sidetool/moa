import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ExtractorPool, type ExtractorOptions } from '../src/shorts/extractor.js';

const signal = new AbortController().signal;
const key = (c: string) => c.repeat(11);
interface Result { id: string; pid: number; route: 'worker' | 'cli'; args: string[]; }

async function fixture(t: TestContext, options: ExtractorOptions = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moa-extractor-'));
  const binary = path.join(dir, 'cli'), workerFile = path.join(dir, 'worker.py');
  await writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2), id = args.at(-1).split('=').at(-1);
fs.appendFileSync(__filename + '.log', 'cli ' + id + '\\n');
const answer = () => console.log(JSON.stringify({route:'cli', pid:process.pid, id, args}));
if (id.startsWith('T')) setTimeout(answer, 900); else answer();
`, { mode: 0o700 });
  await writeFile(workerFile, `import json, os, sys, time
print("READY", flush=True)
for request in sys.stdin:
    video = request.strip()
    with open(sys.argv[1] + '.log', 'a') as log:
        print(os.getpid(), video, file=log)
    if video.startswith('G'):
        while not os.path.exists(sys.argv[1] + '.gate'):
            time.sleep(0.02)
    if video.startswith('H'):
        time.sleep(60)
    if video.startswith('T'):
        time.sleep(0.9)
        sys.exit(1)
    if video.startswith('X'):
        sys.exit(1)
    if video.startswith('U'):
        sys.exit(78)
    if video.startswith('E'):
        print(json.dumps({'error':'Video unavailable', 'retire':False}), flush=True)
        continue
    result = {'route':'worker', 'pid':os.getpid(), 'id':video, 'args':sys.argv[2:]}
    print(json.dumps({'result':result, 'retire':video.startswith('R')}), flush=True)
`);
  const pool = new ExtractorPool(binary, { workerFile, ...options });
  t.after(async () => { pool.close(); await rm(dir, { recursive: true, force: true }); });
  const run = (id: string, abort = signal, proxy?: string) => pool.extract(key(id), abort, proxy) as Promise<Result>;
  const log = () => readFile(binary + '.log', 'utf8').catch(() => '');
  const started = async (id: string) => {
    for (let i = 0; i < 300; i++) {
      if ((await log()).includes(key(id))) return;
      await delay(10);
    }
    assert.fail('worker never started its request');
  };
  return { run, pool, log, started, resume: () => writeFile(binary + '.gate', '') };
}

test('reuses only matching proxy processes, evicts idle workers and preserves CLI arguments', async t => {
  const f = await fixture(t);
  const one = await f.run('A'), two = await f.run('B');
  assert.equal(one.pid, two.pid);
  const proxy = 'http://proxy.invalid:8080';
  const other = await f.run('A', signal, proxy);
  assert.notEqual(other.pid, one.pid);
  assert.equal(other.args.at(-1), proxy);
  const third = await f.run('A', signal, 'socks5://proxy.invalid:1080');
  assert.ok(![one.pid, other.pid].includes(third.pid));
  const fallback = await f.run('X', signal, proxy);
  assert.equal(fallback.route, 'cli');
  assert.deepEqual(fallback.args.slice(0, -2), other.args);
  assert.equal(fallback.args.at(-2), '--');
  assert.deepEqual(other.args.slice(0, 7), ['--ignore-config','--no-plugin-dirs','--no-cache-dir','--no-playlist','--no-warnings','--no-progress','--use-extractors']);
  assert.deepEqual(other.args.slice(7, 12), ['^youtube$','--no-remote-components','--no-js-runtimes','--js-runtimes',`node:${process.execPath}`]);
});

test('two jobs have independent cancellation and the next job can reuse the survivor', async t => {
  const f = await fixture(t);
  const a = new AbortController();
  const first = f.run('H', a.signal), second = f.run('G');
  await assert.rejects(f.run('A'), { statusCode: 503, error: 'shorts-native-busy' });
  await Promise.all([f.started('H'), f.started('G')]);
  const cancelled = assert.rejects(first, { statusCode: 499 });
  a.abort(); await cancelled;
  await f.resume();
  assert.equal((await second).pid, (await f.run('A')).pid);
  const closed = assert.rejects(f.run('H'), { statusCode: 499 });
  f.pool.close(); await closed;
  assert.doesNotMatch(await f.log(), /cli /);
  await assert.rejects(f.run('A'), { statusCode: 503 });
});

test('timeout kills a hung worker and shares a single deadline with any CLI fallback', async t => {
  const f = await fixture(t, {timeoutMs: 1500});
  await assert.rejects(f.run('H'), {statusCode: 504});
  const fresh = await f.run('A');
  assert.equal(fresh.route, 'worker');
  assert.doesNotMatch(await f.log(), new RegExp('^'+fresh.pid+' '+key('H'), 'm'));
  await assert.rejects(f.run('T'), {statusCode: 504});
  assert.match(await f.log(), new RegExp('cli '+key('T')));
});

test('worker crashes fall back once, retirements replace the process and upstream errors stay classified', async t => {
  const f = await fixture(t);
  const original = await f.run('A');
  assert.equal((await f.run('X')).route, 'cli');
  const retired = await f.run('R');
  assert.notEqual(retired.pid, original.pid);
  assert.notEqual((await f.run('B')).pid, retired.pid);
  await assert.rejects(f.run('E'), {statusCode: 422, error:'shorts-native-unsupported'});
  assert.doesNotMatch(await f.log(), new RegExp('cli '+key('E')));
  assert.equal((await f.run('U')).route, 'cli');
  assert.equal((await f.run('B')).route, 'cli');
});

test('CLI-only and worker-only modes disable the alternative and reject invalid input', async t => {
  const cli = await fixture(t, {mode:'cli'});
  assert.equal((await cli.run('A')).route, 'cli');
  assert.equal((await cli.log()).trim(), 'cli '+key('A'));
  const worker = await fixture(t, {mode:'worker'});
  await assert.rejects(worker.run('U'), {statusCode: 503, error:'shorts-native-worker-unavailable'});
  await assert.rejects(worker.pool.extract('bad', signal), {statusCode: 400});
  assert.doesNotMatch(await worker.log(), /cli /);
});


test('recycles a healthy worker after 64 completed requests', async t => {
  const f = await fixture(t);
  const {pid} = await f.run('A');
  for (let count = 1; count < 64; count++) assert.equal((await f.run('A')).pid, pid);
  assert.notEqual((await f.run('A')).pid, pid);
});

test('search CLI sends only the localized title and inspects validated IDs on the configured route', async t => {
  const { searchKoreanTrailer } = await import('../src/shorts/korean-trailer.js');
  const dir=await mkdtemp(path.join(os.tmpdir(),'moa-trailer-search-')), binary=path.join(dir,'cli');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const target={title:'별의 노래',year:2024,publishers:['Example Pictures']};
  const row={id:key('K'),title:'별의 노래 메인 예고편',duration:125,channel:'Example Korea'};
  await writeFile(binary,`#!${process.execPath}
const fs=require('node:fs'), args=process.argv.slice(2);
fs.appendFileSync(__filename+'.log',JSON.stringify(args)+'\\n');
const row=${JSON.stringify(row)};
if(args.includes('--flat-playlist')){
  console.log(JSON.stringify({...row,id:'https://invalid.example'}));
  console.log(JSON.stringify(row));
}else console.log(JSON.stringify({...row,channel_is_verified:true,has_drm:false,age_limit:0,vcodec:'h264',
  live_status:'not_live',availability:'public',upload_date:'20240501'}));
`,{mode:0o700});
  const proxy='http://proxy.invalid:8080';
  assert.equal(await searchKoreanTrailer(binary,target,proxy,signal),row.id);
  const calls=(await readFile(binary+'.log','utf8')).trim().split('\n').map(line=>JSON.parse(line) as string[]);
  assert.deepEqual(calls.map(args=>args.at(-1)),['ytsearch5:별의 노래 예고편','https://www.youtube.com/watch?v='+row.id]);
  assert.deepEqual(calls.map(args=>args[args.indexOf('--use-extractors')+1]),['^youtube:search$,^youtube$','^youtube$']);
  for(const args of calls){
    assert.equal(args.at(-2),'--'); assert.equal(args[args.indexOf('--proxy')+1],proxy);
    for(const flag of ['--ignore-config','--no-plugin-dirs','--skip-download','--no-remote-components'])assert.ok(args.includes(flag));
  }
});
