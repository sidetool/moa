import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { Agent as HttpsAgent, createServer as httpsServer } from 'node:https';
import { connect, createServer as tcpServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { ConnectionOptions, TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { publicStream } from '../../src/sources/extensions/stream.js';
import { StreamPool } from '../../src/sources/extensions/stream-pool.js';

let key: Buffer, cert: Buffer, dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'moa-stream-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=cdn.test',
    '-addext', 'subjectAltName=DNS:cdn.test,DNS:alt.test', '-keyout', join(dir,'key'), '-out', join(dir,'cert')], { stdio: 'ignore' });
  cert = readFileSync(join(dir,'cert')); key = readFileSync(join(dir,'key'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function listen(t: TestContext, server: Server) {
  const clients = new Set<Socket>();
  server.on('connection', socket => {
    clients.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => clients.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => {
    for (const socket of clients) socket.destroy();
    server.close(() => resolve());
  }));
  return (server.address() as AddressInfo).port;
}

async function bytes(socket: Socket, size: number): Promise<Buffer> {
  let data: Buffer | null;
  while ((data = socket.read(size)) === null) await once(socket, 'readable');
  return data;
}

async function proxyFixture(t: TestContext, scheme: string, port: number, pins: string[]) {
  const pipe = (socket: NodeJS.ReadWriteStream) => {
    const origin = connect(port, '127.0.0.1');
    origin.on('error', () => origin.destroy());
    socket.once('close', () => origin.destroy());
    socket.pipe(origin).pipe(socket);
  };
  if (scheme === 'http') {
    const server = httpServer();
    server.on('connect', (req, socket) => {
      pins.push(req.url!);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      pipe(socket);
    });
    return 'http://127.0.0.1:' + await listen(t, server);
  }
  const server = tcpServer(socket => {
    void (async () => {
      assert.deepEqual([...(await bytes(socket, 3))], [5,1,0]);
      socket.write(Buffer.from([5,0]));
      const req = await bytes(socket, 10);
      assert.deepEqual([...req.subarray(0,4)], [5,1,0,1]);
      pins.push([...req.subarray(4,8)].join('.') + ':' + req.readUInt16BE(8));
      socket.write(Buffer.from([5,0,0,1,127,0,0,1,0,0]));
      pipe(socket);
    })().catch(error => socket.destroy(error));
  });
  return 'socks5://127.0.0.1:' + await listen(t, server);
}

for (const route of ['direct', 'http', 'socks5']) test(route + ' reuses only fully read responses on the same validated pin', { timeout: 15_000 }, async t => {
  let preview = false;
  const referer = 'https://cdn.test/page?sig=fixture';
  const server = httpsServer({ key, cert }, (req, res) => {
    const tls = req.socket as TLSSocket;
    const hostname = req.url === '/key' ? 'alt.test' : 'cdn.test';
    assert.equal(req.headers.host, hostname + ':' + port);
    assert.equal(tls.servername, hostname);
    if (req.url === '/redirect') {
      assert.equal(req.headers.cookie, 'fixture=1');
      res.writeHead(302, {location:'https://alt.test:' + port + '/key'}).end();
      return;
    }
    if (req.url === '/key' || req.url === '/return') {
      assert.equal(req.headers['x-provider-token'], preview ? undefined : 'fixture');
      assert.equal(req.headers.referer, preview ? 'https://cdn.test/' : referer);
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers.authorization, undefined);
    }
    if (req.url === '/key') { res.writeHead(302, {location:'https://cdn.test:' + port + '/return'}).end(); return; }
    assert.equal(req.headers.range, 'bytes=0-1');
    res.writeHead(206, { 'Content-Length': 2, 'Content-Range': 'bytes 0-1/20' });
    if (req.url === '/partial') res.write('a'); else res.end('ok');
  });
  let sockets = 0;
  let lastSocket: TLSSocket;
  server.on('secureConnection', socket => { sockets++; lastSocket = socket; });
  const port = await listen(t, server), pins: string[] = [];
  const proxy = route === 'direct' ? undefined : await proxyFixture(t, route, port, pins);
  let address = '8.8.8.8', now = 0, lookups = 0;
  const pool = new StreamPool(async () => { lookups++; return [{ address, family: 4 }]; }, () => now);
  t.after(() => pool.close());
  const acquire = pool.acquire.bind(pool);
  t.mock.method(pool, 'acquire', (...args: Parameters<typeof acquire>) => {
    const loan = acquire(...args)!;
    loan.agent.options.ca = cert;
    return loan;
  });
  if (route === 'direct') {
    // Record the IP supplied by the real pinned lookup. Only the fixture dial maps it to loopback.
    const dial = HttpsAgent.prototype.createConnection;
    t.mock.method(HttpsAgent.prototype, 'createConnection', function(this: HttpsAgent, options: ConnectionOptions, cb: Parameters<typeof dial>[1]) {
      const lookup = options.lookup!;
      return dial.call(this, { ...options, lookup(host, opts, done) {
        lookup(host, { ...opts, all: false }, (err, ip) => {
          if (err) return done(err, '', 0);
          pins.push(ip + ':' + port);
          if (opts.all) done(null, [{address:'127.0.0.1',family:4}]);
          else done(null, '127.0.0.1', 4);
        });
      } }, cb);
    });
  }
  const read = async (path = '/', signal = new AbortController().signal) =>
    (await publicStream('https://cdn.test:' + port + path, { Range:'bytes=0-1' }, signal, proxy, pool)).response;
  const whole = async (signal?: AbortSignal) => {
    const res = await read('/', signal);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), 'ok');
  };
  const first = new AbortController();
  await whole(first.signal);
  first.abort(); // A completed request must no longer own a reusable tunnel.
  await whole();
  assert.equal(sockets, 1); assert.equal(lookups, 1);
  now += 5001; address = '1.1.1.1';
  await whole();
  assert.deepEqual(pins, ['8.8.8.8:' + port, '1.1.1.1:' + port]);
  now += 5001; address = '127.0.0.1';
  await assert.rejects(whole(), /source_address_denied/);
  address = '1.1.1.1'; await whole(); // A rejected DNS answer was not cached.
  assert.equal(sockets, 2); assert.equal(lookups, 4);

  const partial = new AbortController();
  const unfinished = await read('/partial', partial.signal);
  const closed = new Promise<void>(resolve => unfinished.once('close', resolve));
  partial.abort(); await closed;
  await whole();
  assert.equal(sockets, 3);
  const abandoned = await read('/partial');
  const destroyed = once(abandoned, 'close');
  abandoned.destroy(); await destroyed;
  await whole();
  assert.equal(sockets, 4);
  for (const purpose of ['playback', 'preview'] as const) {
    preview = purpose === 'preview';
    const redirected = await publicStream('https://cdn.test:' + port + '/redirect',
      {range:'bytes=0-1', cookie:'fixture=1', authorization:'Bearer fixture', 'x-provider-token':'fixture', referer},
      new AbortController().signal, proxy, pool, preview ? purpose : undefined);
    assert.equal(redirected.credentialsStripped,true);
    assert.equal(redirected.url, 'https://cdn.test:' + port + '/return');
    for await (const _chunk of redirected.response) { /* Fully consume before the next checkout. */ }
    if (!preview) assert.equal(sockets, 6);
  }
  const idleClosed = new Promise<void>(resolve => lastSocket.once('close', resolve));
  pool.close();
  await idleClosed;
  await assert.rejects(whole(), /source_connection_failed/);
});

test('busy sockets are never evicted and idle capacity is available to new origins', () => {
  const pool = new StreamPool(), url = new URL('https://cdn.test');
  try {
    const active = Array.from({length:8}, () => pool.acquire(url, '8.8.8.8')!);
    assert.ok(active.every(Boolean));
    assert.equal(pool.acquire(url, '1.1.1.1'), undefined);
    active[0].release(true);
    const replaced = pool.acquire(url, '1.1.1.1');
    assert.ok(replaced); assert.notEqual(replaced.agent, active[0].agent);
    assert.equal(pool.acquire(url, '8.8.8.8'), undefined);
    replaced.release(false);
    for (const loan of active) loan.release(false);
  } finally { pool.close(); }
});

test('a mixed or failed lookup cannot populate the cache', async () => {
  let attempts = 0;
  const pool = new StreamPool(async () => {
    attempts++;
    if (attempts === 1) throw new Error('EAI_AGAIN');
    if (attempts === 2) return [{address:'8.8.8.8',family:4},{address:'::1',family:6}];
    return [{address:'1.1.1.1',family:4}];
  });
  try {
    await assert.rejects(pool.addresses('cdn.test'), /EAI_AGAIN/);
    await assert.rejects(pool.addresses('cdn.test'), /source_address_denied/);
    assert.equal((await pool.addresses('cdn.test'))[0].address, '1.1.1.1');
    assert.throws(() => pool.acquire(new URL('https://cdn.test'), 'localhost'), /source_address_denied/);
  } finally { pool.close(); }
});

test('an idle entry expires and a later checkout for the same pin gets a fresh agent', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const pool = new StreamPool(), url = new URL('https://cdn.test');
  try {
    const first = pool.acquire(url, '8.8.8.8')!;
    first.release(true);
    t.mock.timers.tick(10_001);
    const next = pool.acquire(url, '8.8.8.8')!;
    assert.notEqual(next.agent, first.agent);
  } finally { pool.close(); }
});

test('aborting a SOCKS negotiation closes the unfinished tunnel', {timeout:10_000}, async t => {
  const server = tcpServer();
  const port = await listen(t, server);
  const pool = new StreamPool(async () => [{ address:'8.8.8.8', family:4 }]);
  t.after(() => pool.close());
  const cancel = new AbortController();
  const connected = once(server, 'connection');
  const request = publicStream('https://cdn.test/', {}, cancel.signal, 'socks5://127.0.0.1:' + port, pool);
  const [socket] = await connected as [Socket];
  await once(socket, 'data');
  const closed = once(socket, 'close');
  cancel.abort();
  await assert.rejects(request);
  await closed;
});

test('idle agents stay separate for different proxies, origins and ports', () => {
  const pool = new StreamPool(), ip = '8.8.8.8';
  const borrow = (origin: string, proxy?: string) => {
    const loan = pool.acquire(new URL(origin), ip, proxy)!;
    loan.release(true);
    return loan.agent;
  };
  try {
    const origin = 'https://cdn.test';
    const direct = borrow(origin);
    assert.notEqual(borrow('https://cdn.test:8443'), direct);
    assert.notEqual(borrow('https://alt.test'), direct);
    const socks = borrow(origin, 'socks5://127.0.0.1:1080');
    assert.notEqual(socks, direct);
    assert.notEqual(borrow(origin, 'socks5://127.0.0.1:1081'), socks);
    assert.equal(borrow('https://cdn.test:443'), direct);
  } finally { pool.close(); }
});
