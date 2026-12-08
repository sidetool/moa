import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ApiFailure } from '../util.js';

// Only private worker frames can attach captured responses to the CLI projection.
export const capturedMasters = Symbol('captured HLS masters');
const LIMIT = 4 * 1024 * 1024;
const childOptions = { detached: process.platform !== 'win32', env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } };
const workerFile = fileURLToPath(new URL('./extractor-worker.py', import.meta.url));
export interface ExtractorOptions {
  mode?: 'auto' | 'cli' | 'worker';
  workerFile?: string;
  timeoutMs?: number;
}
const playbackFields = 'id,title,duration,is_live,has_drm,formats,http_headers,subtitles,automatic_captions';
function argumentsFor(proxy: string, fields = playbackFields, extractor = '^youtube$') {
  return ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist', '--no-warnings', '--no-progress',
    '--use-extractors', extractor, '--no-remote-components', '--no-js-runtimes', '--js-runtimes', `node:${process.execPath}`,
    '--extractor-args', 'youtube:skip=translated_subs', '--socket-timeout', '12', '--retries', '0', '--extractor-retries', '0',
    '--print', `%(.{${fields}})j`,
    '--skip-download', '--proxy', proxy];
}
function killTree(child: ChildProcess) {
  if (!child.pid) return;
  try {
    if (childOptions.detached) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch { /* Already exited. */ }
}
// A second video on this same outbound route would encounter the same failure.
export class SharedExtractorFailure extends ApiFailure {}
export function extractorFailure(stderr: string): ApiFailure {
  if (/sign in to confirm (?:you(?: are|['’]re)|that you(?: are|['’]re)) not a bot/i.test(stderr))
    return new SharedExtractorFailure(502, 'shorts-native-auth-required');
  if (/network is unreachable|unable to connect to proxy|cannot connect to proxy|proxy authentication required/i.test(stderr))
    return new SharedExtractorFailure(502, 'shorts-native-unavailable');
  if (/sign in to confirm|confirm your age|age.restricted|login required|cookies are no longer valid/i.test(stderr)) return new ApiFailure(502, 'shorts-native-auth-required');
  if (/timed? out|timeout/i.test(stderr)) return new ApiFailure(504, 'shorts-native-timeout');
  if (/video unavailable|video is unavailable|private video|has been removed|not available in your country|requested format is not available/i.test(stderr)) return new ApiFailure(422, 'shorts-native-unsupported');
  return new ApiFailure(502, 'shorts-native-unavailable');
}
function cliOutput(binary: string, args: string[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args,
      { ...childOptions, stdio: ['ignore', 'pipe', 'pipe'] });
    let size = 0, stderr = '';
    const chunks: Buffer[] = [];
    const fail = (error: Error) => { killTree(child); reject(error); };
    const abort = () => fail(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > LIMIT) fail(extractorFailure(''));
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-16384); });
    child.once('error', () => fail(new ApiFailure(503, 'shorts-native-unconfigured')));
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      killTree(child);
      if (code !== 0) return reject(extractorFailure(stderr));
      resolve(Buffer.concat(chunks).toString().trim());
    });
  });
}

async function cli(binary: string, id: string, proxy: string, signal: AbortSignal): Promise<unknown> {
  const output = await cliOutput(binary, [...argumentsFor(proxy), '--', `https://www.youtube.com/watch?v=${id}`], signal);
  try { return JSON.parse(output); }
  catch { throw extractorFailure(''); }
}

const listingFields = 'id,title,channel,duration,channel_is_verified,channel_follower_count';
export async function trailerListing(binary: string, title: string, proxy: string, signal: AbortSignal): Promise<unknown[]> {
  const args = argumentsFor(proxy, listingFields, '^youtube:search$,^youtube$');
  const output = await cliOutput(binary, [...args, '--flat-playlist', '--', `ytsearch5:${title} 예고편`], signal);
  return output ? output.split('\n').slice(0, 5).map(line => JSON.parse(line)) : [];
}

export async function trailerDetails(binary: string, id: string, proxy: string, signal: AbortSignal): Promise<unknown> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new ApiFailure(400, 'invalid-trailer');
  const fields = listingFields + ',description,upload_date,release_year,live_status,age_limit,availability,has_drm,_has_drm,vcodec';
  // Inspect one real video format regardless of whether ffmpeg is installed.
  return JSON.parse(await cliOutput(binary, [...argumentsFor(proxy, fields), '--format', 'best/bestvideo', '--', `https://www.youtube.com/watch?v=${id}`], signal));
}

// Transport/startup failures may use the CLI. A normal upstream rejection must not repeat extraction.
class WorkerUnavailable extends Error {
  constructor(readonly configuration = false) { super('shorts-native-worker-unavailable'); }
}
interface Pending {
  id: string;
  chunks: Buffer[];
  size: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}
class Worker {
  private child;
  private pending?: Pending;
  private startup?: NodeJS.Timeout;
  private dead = false;
  private jobs = 0;
  get idle() { return !this.pending; }

  constructor(binary: string, readonly proxy: string, script: string, private remove: (worker: Worker) => void) {
    this.child = spawn('python3', ['-I', '-B', '-u', script, binary, ...argumentsFor(proxy)], {
      ...childOptions, stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.startup = setTimeout(() => this.stop(new WorkerUnavailable(true)), 5_000);
    this.startup.unref();
    this.child.once('error', () => this.stop(new WorkerUnavailable(true)));
    // A surviving grandchild can hold the pipes open after the worker exits.
    this.child.once('exit', () => killTree(this.child));
    this.child.once('close', code => this.stop(new WorkerUnavailable(!!this.startup || code === 78)));
    this.child.stdin.on('error', () => this.stop());
    this.child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
  }
  stop(error: Error = new WorkerUnavailable()) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.startup);
    this.remove(this);
    killTree(this.child);
    this.pending?.reject(error);
    this.pending = undefined;
  }
  private receive(chunk: Buffer) {
    const call = this.pending;
    if (!call) return this.stop();
    call.size += chunk.length;
    if (call.size > (this.startup ? 6 : LIMIT + 64)) return this.stop();
    call.chunks.push(chunk);
    const newline = chunk.indexOf(10);
    if (newline < 0) return;
    if (newline !== chunk.length - 1) return this.stop();
    const line = Buffer.concat(call.chunks).toString();
    if (this.startup) {
      if (line !== 'READY\n') return this.stop(new WorkerUnavailable(true));
      clearTimeout(this.startup);
      this.startup = undefined;
      call.size = 0;
      call.chunks = [];
      this.child.stdin.write(call.id + '\n');
      return;
    }
    let frame;
    try { frame = JSON.parse(line); }
    catch { return this.stop(); }
    if (!frame || typeof frame.retire !== 'boolean' || (!('result' in frame) && typeof frame.error !== 'string')) return this.stop();
    this.pending = undefined;
    if ('result' in frame) {
      if (frame.result && typeof frame.result === 'object' && frame.masters && typeof frame.masters === 'object')
        frame.result[capturedMasters] = frame.masters;
      call.resolve(frame.result);
    }
    else call.reject(extractorFailure(frame.error));
    if (++this.jobs >= 64 || frame.retire) this.stop();
  }
  async run(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const abort = () => this.stop(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<unknown>((resolve, reject) => {
        this.pending = { id, chunks: [], size: 0, resolve, reject };
        if (!this.startup) this.child.stdin.write(id + '\n');
      });
    } finally { signal.removeEventListener('abort', abort); }
  }
}

export class ExtractorPool {
  private workers = new Set<Worker>();
  private shutdown = new AbortController();
  private active = 0;
  private retryAfter = 0;
  constructor(private binary: string, private options: ExtractorOptions = {}) {}
  close() {
    this.shutdown.abort();
    for (const worker of this.workers) worker.stop();
  }
  private worker(proxy: string) {
    const idle = [...this.workers].filter(worker => worker.idle);
    const match = idle.find(worker => worker.proxy === proxy);
    if (match) return match;
    if (this.workers.size >= 2) idle[0].stop();
    const worker = new Worker(this.binary, proxy, this.options.workerFile ?? workerFile, retired => this.workers.delete(retired));
    this.workers.add(worker);
    return worker;
  }
  async extract(id: string, signal: AbortSignal, proxy = ''): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new ApiFailure(400, 'invalid-trailer');
    signal.throwIfAborted();
    if (this.shutdown.signal.aborted) throw new ApiFailure(503, 'shorts-native-unconfigured');
    if (this.active >= 2) throw new ApiFailure(503, 'shorts-native-busy');
    const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 40_000);
    const stop = AbortSignal.any([signal, deadline, this.shutdown.signal]);
    this.active++;
    try {
      if (this.options.mode !== 'cli' && Date.now() >= this.retryAfter) {
        try { return await this.worker(proxy).run(id, stop); }
        catch (error) {
          if (!(error instanceof WorkerUnavailable) || stop.aborted) throw error;
          if (this.options.mode === 'worker') throw new ApiFailure(503, 'shorts-native-worker-unavailable');
          if (error.configuration) this.retryAfter = Date.now() + 60_000;
        }
      }
      return await cli(this.binary, id, proxy, stop);
    } catch (error) {
      if (stop.aborted) throw deadline.aborted ? new ApiFailure(504, 'shorts-native-timeout') : new ApiFailure(499, 'shorts-native-cancelled');
      throw error;
    } finally { this.active--; }
  }
}
