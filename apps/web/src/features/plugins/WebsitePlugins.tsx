import { registerReviewHook } from '../title/review-hooks';
import { registerPeopleHook } from '../title/people-hooks';
import { Puzzle, Upload, X } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useMatch, useNavigate } from 'react-router-dom';
import type { WebsitePlugin, WebsitePluginData, WebsitePluginPackage, WebsitePluginRuntime } from '@moa/shared';
import { useMe } from '../../api/queries';
import { api, ApiError, currentProfileId } from '../../lib/api';
import { Button, ButtonLink, ConfirmDialog, IconButton } from '../../components/ui';
import { registerCatalogHook } from './plugin-hooks';

const usePlugins = () => {
  const me = useMe().data;
  return useQuery({ queryKey: ['website-plugin-runtime', me?.id, me?.role, currentProfileId()], queryFn: () => api<WebsitePluginRuntime[]>('/plugin-runtime'), enabled: Boolean(me), retry: false, refetchInterval: 30000 });
};
const catalogQueries = ['home', 'media', 'media-list', 'search', 'watchlist', 'source-page', 'source-browse', 'tab-source', 'tab-source-latest', 'grouped-cards'];
const path = (id: string) => `/plugins/${encodeURIComponent(id)}`;
const runtimePath = (id: string) => `/plugin-runtime/${encodeURIComponent(id)}`;
const permissionLabels = { 'reviews.read':'현재 작품의 공개 리뷰·애니 후보 읽기', 'boxoffice.read':'국내 극장 박스오피스 읽기', 'schedule.read':'한국 개봉·방영 일정 읽기', 'watchlist.read': '현재 프로필의 내 목록 읽기', 'history.read': '현재 프로필의 시청 기록 읽기', 'metadata.read': '작품 정보·출연진·제작진과 참여 작품 읽기', 'discovery.read': '인기 영화·TV 목록 읽기', 'app.context': '현재 페이지 읽기·변경 감지', 'app.navigate': 'MOA 내 페이지 이동', ui: '플러그인 도구 화면 표시', 'player.context': '현재 작품·회차·재생 위치 읽기', 'player.control': '재생·일시정지·탐색', 'subtitles.import': '자막 가져오기·서버 저장', storage: '프로필별 데이터 저장', notifications: '알림 표시', 'catalog.modify': '작품 제목·소개·장르·배지 표시 변경' };
type Player = { episodeId: string; title: string; getTime: () => number; onImport: (files: File[]) => Promise<boolean>; control: (action: string, seconds?: number) => Promise<void> };
const act = (pluginId: string, actionId?: string) => window.dispatchEvent(new CustomEvent('moa:plugin-action', { detail: { pluginId, actionId } }));
const sdk = `
(() => {
  let port, sequence = 0;
  const pending = new Map(), listeners = new Map(), hooks = new Map();
  const ready = new Promise(resolve => addEventListener('message', event => {
    if (port || event.source !== parent || event.data !== 'moa-connect' || !event.ports[0]) return;
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data.hook) {
        Promise.resolve().then(() => { const hook = hooks.get(data.hook); if (!hook) throw new Error('Hook not registered'); return hook(data.value); })
          .then(result => port.postMessage({ hookResult: data.id, result }), error => port.postMessage({ hookResult: data.id, error: String(error.message || error).slice(0, 200) }));
        return;
      }
      if (data.event) {
        for (const listener of listeners.get(data.event) || []) Promise.resolve().then(() => listener(data.value)).catch(error => call('error', String(error.message || error).slice(0, 200)).catch(() => {}));
        return;
      }
      const task = pending.get(data.id);
      if (!task) return;
      pending.delete(data.id); clearTimeout(task.timer);
      data.error ? task.reject(new Error(data.error)) : task.resolve(data.result);
    };
    resolve();
  }));
  const call = async (method, value) => {
    await ready;
    if (pending.size >= 4) throw new Error('Too many requests');
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Request timed out')); }, 30000);
      pending.set(id, { resolve, reject, timer });
      port.postMessage({ id, method, value });
    });
  };
  window.moa = Object.freeze({
    hooks: Object.freeze({ register: (name, handler) => {
      if (!['catalog.transform','title.people','title.reviews'].includes(name) || typeof handler !== 'function') throw new Error('Unknown hook or invalid handler');
      hooks.set(name, handler); return call('hooks.register', name);
    } }),
    on: (event, listener) => {
      if (!['ready', 'routechange', 'timeupdate', 'action'].includes(event) || typeof listener !== 'function') throw new Error('Unknown event or invalid listener');
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return () => listeners.get(event).delete(listener);
    },
    context: () => call('player.context'),
    app: Object.freeze({ context: () => call('app.context'), navigate: path => call('app.navigate', path) }),
    ui: Object.freeze({ open: () => call('ui', true), close: () => call('ui', false), resize: height => call('ui.resize', height) }),
    player: Object.freeze({ play: () => call('player.control', { action: 'play' }), pause: () => call('player.control', { action: 'pause' }), seek: seconds => call('player.control', { action: 'seek', seconds }) }),
    watchlist: Object.freeze({ news: () => call('watchlist.news', {}), list: query => call('watchlist.read', query || {}) }),
    history: Object.freeze({ list: query => call('history.read', query || {}) }),
    reviews: Object.freeze({ list: (provider, selection, options) => call('reviews.list', {provider: provider || 'tmdb', ...(selection === undefined ? {} : {selection}), ...(options?.translate === true ? {translate:true} : {})}) }),
    metadata: Object.freeze({ lookup: query => call('metadata.lookup', query), details: () => call('metadata.details'), credits: () => call('metadata.credits'), person: identity => call('metadata.person', identity) }),
    discovery: Object.freeze({ boxOffice: query => call('discovery.boxoffice',query), trending: query => call('discovery.trending', query), schedule: query => call('discovery.schedule',query) }),
    storage: Object.freeze({ get: () => call('storage'), set: value => call('storage', value) }),
    notify: text => call('notifications', text),
    fetch: async url => {
      const result = await call('fetch', { url });
      return new Response(Uint8Array.from(atob(result.base64), c => c.charCodeAt(0)));
    },
    importSubtitles: async file => {
      if (!(file instanceof File) || file.size > 10 * 1024 * 1024) throw new Error('Choose a subtitle file up to 10 MB');
      return call('subtitles.import', { filename: file.name, bytes: await file.arrayBuffer() });
    }
  });
})();`;

function PluginWindow({ plugin, player, inline = false, onClose }: { plugin: WebsitePluginRuntime; player?: Player; inline?: boolean; onClose?: () => void }) {
  const location = useLocation(), navigate = useNavigate();
  const client = useQueryClient();
  const page = useRef(location); page.current = location;
  const content = useQuery({ queryKey: ['website-plugin', plugin.id, plugin.revision], queryFn: () => api<Pick<WebsitePluginPackage, 'html' | 'script'> & { revision: string }>(runtimePath(plugin.id)), staleTime: 0, retry: false });
  const installedPlugins = usePlugins();
  const available = installedPlugins.data?.some(item => item.id === plugin.id && item.enabled && item.revision === plugin.revision) ?? false;
  const granted = useRef(available); granted.current = available;
  const dialog = useRef<HTMLDialogElement>(null), port = useRef<MessagePort | null>(null);
  const unregisterReviews = useRef<(() => void) | null>(null);
  const unregisterPeople = useRef<(() => void) | null>(null);
  const unregister = useRef<(() => void) | null>(null);
  const clearHook = () => { unregisterReviews.current?.(); unregisterReviews.current = null; unregisterPeople.current?.(); unregisterPeople.current = null; if (!unregister.current) return; unregister.current(); unregister.current = null; void client.invalidateQueries({ predicate: query => catalogQueries.includes(String(query.queryKey[0])) }); };
  const hookCalls = useRef(new Map<string, (data: { result?: unknown; error?: string }) => void>());
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [dismissed, setDismissed] = useState(false);
  const [uiOpen, setUiOpen] = useState(inline || plugin.kind === 'html');
  const [height, setHeight] = useState(320);
  const active = useRef(true);
  const session = useRef(currentProfileId());
  const current = useRef(player); current.current = player;
  const canSend = () => active.current && granted.current && currentProfileId() === session.current;
  const context = () => { const p = current.current; return p ? { episodeId: p.episodeId, title: p.title, currentTime: p.getTime() } : null; };
  const appContext = () => ({ pathname: page.current.pathname, search: page.current.search, hash: page.current.hash });
  useEffect(() => {
    active.current = true;
    const action = (event: Event) => {
      const { pluginId, actionId } = (event as CustomEvent).detail;
      if (!canSend() || pluginId !== plugin.id) return;
      if (actionId === undefined && plugin.permissions.includes('ui')) setUiOpen(true);
      else if (plugin.actions?.some(a => a.id === actionId)) port.current?.postMessage({ event: 'action', value: { id: actionId } });
    };
    window.addEventListener('moa:plugin-action', action);
    const timer = plugin.permissions.includes('player.context') && player ? window.setInterval(() => { if (canSend()) port.current?.postMessage({ event: 'timeupdate', value: context() }); }, 1000) : undefined;
    return () => { active.current = false; clearHook(); for (const finish of hookCalls.current.values()) finish({ error: 'Plugin closed' }); hookCalls.current.clear(); port.current?.close(); window.removeEventListener('moa:plugin-action', action); clearInterval(timer); };
  }, []);
  useEffect(() => { if (uiOpen) dialog.current?.showModal(); else dialog.current?.close(); }, [uiOpen]);
  useEffect(() => { if (canSend() && plugin.permissions.includes('app.context')) port.current?.postMessage({ event: 'routechange', value: appContext() }); }, [location]);
  useEffect(() => { if (notice) { const timer = setTimeout(() => setNotice(''), 6000); return () => clearTimeout(timer); } }, [notice]);
  useEffect(() => { if (!available) { clearHook(); port.current?.close(); } }, [available]);
  const connect = (frame: HTMLIFrameElement) => {
    if (!canSend()) return;
    if (port.current) { port.current.close(); setError('플러그인 화면이 이동했어요. 닫은 뒤 다시 열어 주세요.'); return; }
    const channel = new MessageChannel(); port.current = channel.port1;
    let pending = 0;
    let reviewRequest: {mediaId: string; provider: string; selection?: string; signal: AbortSignal} | undefined;
    channel.port1.onmessage = async ({ data }) => {
      if (typeof data?.hookResult === 'string') { hookCalls.current.get(data.hookResult)?.(data); return; }
      if (!data || !Number.isSafeInteger(data.id) || typeof data.method !== 'string') return;
      const reply = (response: object) => channel.port1.postMessage({ id: data.id, ...response });
      if (pending >= 4) { reply({ error: '요청이 너무 많아요.' }); return; }
      pending++;
      try {
        const installed = (await api<WebsitePluginRuntime[]>('/plugin-runtime')).find(p => p.id === plugin.id && p.enabled);
        if (!active.current || currentProfileId() !== session.current) throw new Error('프로필이 변경되었어요. 다시 열어 주세요.');
        if (!installed) throw new Error('사용할 수 없는 플러그인이에요.');
        if (installed.revision !== plugin.revision) throw new Error('플러그인이 업데이트되었어요. 닫은 뒤 다시 열어 주세요.');
        let result: unknown;
        if (data.method === 'hooks.register' && data.value === 'catalog.transform' && installed.hooks?.includes('catalog.transform') && installed.permissions.includes('catalog.modify')) {
          if (!unregister.current) {
            unregister.current = registerCatalogHook(plugin.id, { profile: session.current!, run: async (value, signal) => {
              const enabled = (await api<WebsitePluginRuntime[]>('/plugin-runtime', { signal })).find(item => item.id === plugin.id && item.revision === plugin.revision && item.permissions.includes('catalog.modify') && item.hooks?.includes('catalog.transform'));
              if (!canSend() || !enabled || signal.aborted) throw new Error('Plugin unavailable');
              return new Promise((resolve, reject) => {
                const id = crypto.randomUUID();
                const cancel = () => finish({ error: 'Hook timed out' });
                const finish = (response: { result?: unknown; error?: string }) => { hookCalls.current.delete(id); signal.removeEventListener('abort', cancel); response.error || !canSend() ? reject(new Error(response.error || 'Plugin unavailable')) : resolve(response.result); };
                signal.addEventListener('abort', cancel, { once: true });
                hookCalls.current.set(id, finish);
                channel.port1.postMessage({ id, hook: 'catalog.transform', value });
              });
            } });
            void client.invalidateQueries({ predicate: query => catalogQueries.includes(String(query.queryKey[0])) });
          }
        } else if (data.method === 'watchlist.read' && installed.permissions.includes('watchlist.read')) {
          result = await api(`${runtimePath(plugin.id)}/watchlist`, { method: 'POST', body: { revision: plugin.revision, query: data.value } });
        } else if (data.method === 'history.read' && installed.permissions.includes('history.read')) {
          result = await api(`${runtimePath(plugin.id)}/history`, { method: 'POST', body: { revision: plugin.revision, query: data.value } });
        } else if (data.method === 'hooks.register' && data.value === 'title.people' && installed.hooks?.includes('title.people') && installed.permissions.includes('metadata.read')) {
          if (!unregisterPeople.current) unregisterPeople.current = registerPeopleHook(plugin.id, {
            profile: session.current!, name: plugin.name,
            run: async (value, signal) => {
              const pathname = page.current.pathname, match = /^\/title\/([^/]+)\/?$/.exec(pathname);
              if (!match || decodeURIComponent(match[1]) !== value.mediaId) throw new Error('Title changed');
              const enabled = (await api<WebsitePluginRuntime[]>('/plugin-runtime', {signal})).find(item => item.id === plugin.id && item.revision === plugin.revision && item.permissions.includes('metadata.read') && item.hooks?.includes('title.people'));
              if (!canSend() || !enabled || signal.aborted) throw new Error('Plugin unavailable');
              const answer = await new Promise((resolve, reject) => {
                const id = crypto.randomUUID();
                const cancel = () => finish({error:'Request cancelled'});
                const finish = (response: {result?:unknown;error?:string}) => {
                  hookCalls.current.delete(id); signal.removeEventListener('abort',cancel);
                  if (response.error || !canSend() || page.current.pathname !== pathname) reject(new Error(response.error || 'Plugin unavailable'));
                  else resolve(response.result);
                };
                signal.addEventListener('abort',cancel,{once:true}); hookCalls.current.set(id,finish);
                channel.port1.postMessage({id,hook:'title.people',value});
              });
              const stillEnabled = (await api<WebsitePluginRuntime[]>('/plugin-runtime', {signal})).some(item => item.id === plugin.id && item.revision === plugin.revision && item.permissions.includes('metadata.read') && item.hooks?.includes('title.people'));
              if (!stillEnabled || !canSend() || signal.aborted || page.current.pathname !== pathname) throw new Error('Plugin unavailable');
              return answer;
            }
          });
        } else if (data.method === 'hooks.register' && data.value === 'title.reviews' && installed.hooks?.includes('title.reviews') && installed.permissions.includes('reviews.read')) {
          if (!unregisterReviews.current) unregisterReviews.current = registerReviewHook(plugin.id, {
            profile: session.current!, name: plugin.name,
            run: async (value, signal) => {
              const pathname = page.current.pathname, match = /^\/title\/([^/]+)\/?$/.exec(pathname);
              if (!match || decodeURIComponent(match[1]) !== value.mediaId) throw new Error('Title changed');
              const enabled = (await api<WebsitePluginRuntime[]>('/plugin-runtime', {signal})).find(item => item.id === plugin.id && item.revision === plugin.revision && item.permissions.includes('reviews.read') && item.hooks?.includes('title.reviews'));
              if (!canSend() || !enabled || signal.aborted) throw new Error('Plugin unavailable');
              reviewRequest = {...value, signal};
              const answer = await new Promise((resolve, reject) => {
                const id = crypto.randomUUID();
                const cancel = () => finish({error:'Request cancelled'});
                const finish = (response: {result?:unknown;error?:string}) => {
                  if (reviewRequest?.signal === signal) reviewRequest = undefined;
                  hookCalls.current.delete(id); signal.removeEventListener('abort',cancel);
                  if (response.error || !canSend() || page.current.pathname !== pathname) reject(new Error(response.error || 'Plugin unavailable'));
                  else resolve(response.result);
                };
                signal.addEventListener('abort',cancel,{once:true}); hookCalls.current.set(id,finish);
                channel.port1.postMessage({id,hook:'title.reviews',value});
              });
              const stillEnabled = (await api<WebsitePluginRuntime[]>('/plugin-runtime', {signal})).some(item => item.id === plugin.id && item.revision === plugin.revision && item.permissions.includes('reviews.read') && item.hooks?.includes('title.reviews'));
              if (!stillEnabled || !canSend() || signal.aborted || page.current.pathname !== pathname) throw new Error('Plugin unavailable');
              return answer;
            }
          });
        } else if (data.method === 'fetch') {
          if (typeof data.value?.url !== 'string' || data.value.url.length > 2048) throw new Error('주소를 확인해 주세요.');
          result = await api(`${runtimePath(plugin.id)}/request`, { method: 'POST', body: { url: data.value.url, revision: plugin.revision } });
        } else if (data.method === 'metadata.lookup' && installed.permissions.includes('metadata.read')) {
          result = await api(`${runtimePath(plugin.id)}/metadata/lookup`, { method: 'POST', body: { revision: plugin.revision, query: data.value } });
        } else if (['metadata.credits','metadata.person','metadata.details'].includes(data.method) && installed.permissions.includes('metadata.read')) {
          const pathname = page.current.pathname, match = /^\/title\/([^/]+)\/?$/.exec(pathname);
          if (!match) throw new Error('작품 상세에서 열어 주세요.');
          const mediaId = decodeURIComponent(match[1]);
          const action = data.method.slice('metadata.'.length);
          result = await api(`${runtimePath(plugin.id)}/metadata/${action}`, {method:'POST',body:{revision:plugin.revision,mediaId,...(action === 'person' ? {person:data.value} : {})}});
          if (page.current.pathname !== pathname) throw new Error('작품이 변경되었어요. 다시 열어 주세요.');
        } else if (data.method === 'reviews.list' && installed.permissions.includes('reviews.read')) {
          const pathname=page.current.pathname,match=/^\/title\/([^/]+)\/?$/.exec(pathname);
          if(!match||!['tmdb','anilist'].includes(data.value?.provider))throw new Error('리뷰 요청을 확인해 주세요.');
          const mediaId = decodeURIComponent(match[1]);
          const translate = data.value.translate === true;
          const request = reviewRequest;
          if (translate && (!request || request.signal.aborted || request.mediaId !== mediaId || request.provider !== data.value.provider || request.selection !== data.value.selection)) throw new Error('리뷰 화면을 다시 열어 주세요.');
          result = await api(`${runtimePath(plugin.id)}/reviews`, {
            method: 'POST', signal: translate ? request?.signal : undefined,
            body: {revision: plugin.revision, mediaId, provider: data.value.provider, ...(data.value.selection === undefined ? {} : {selection: data.value.selection}), ...(translate ? {translate: true} : {})},
          });
          if(page.current.pathname!==pathname)throw new Error('작품이 변경되었어요.');
        } else if (data.method === 'discovery.trending' && installed.permissions.includes('discovery.read')) {
          result = await api(`${runtimePath(plugin.id)}/discovery/trending`, { method: 'POST', body: { revision: plugin.revision, query: data.value } });
        } else if (data.method === 'watchlist.news' && installed.permissions.includes('watchlist.read') && installed.permissions.includes('schedule.read')) {
          result = await api(`${runtimePath(plugin.id)}/watchlist/news`, { method:'POST',body:{revision:plugin.revision,query:{}} });
        } else if (data.method === 'discovery.boxoffice' && installed.permissions.includes('boxoffice.read')) {
          result = await api(`${runtimePath(plugin.id)}/discovery/boxoffice`, { method:'POST',body:{revision:plugin.revision,query:data.value} });
        } else if (data.method === 'discovery.schedule' && installed.permissions.includes('schedule.read')) {
          result = await api(`${runtimePath(plugin.id)}/discovery/schedule`, { method: 'POST', body: { revision: plugin.revision, query: data.value } });
        } else if (data.method === 'app.context' && installed.permissions.includes('app.context')) {
          result = appContext();
        } else if (data.method === 'app.navigate' && installed.permissions.includes('app.navigate')) {
          if (typeof data.value !== 'string' || !data.value.startsWith('/') || data.value.startsWith('//') || data.value.length > 2048 || new URL(data.value, window.location.origin).origin !== window.location.origin) throw new Error('MOA 안의 페이지 주소를 입력해 주세요.');
          void navigate(data.value);
        } else if (data.method === 'ui' && installed.permissions.includes('ui')) {
          if (typeof data.value !== 'boolean') throw new Error('화면 요청을 확인해 주세요.');
          setUiOpen(data.value);
          if (!data.value) onClose?.();
        } else if (data.method === 'ui.resize' && installed.permissions.includes('ui')) {
          if (!inline || typeof data.value !== 'number' || !Number.isFinite(data.value)) throw new Error('화면 높이를 확인해 주세요.');
          setHeight(Math.max(120, Math.min(1200, Math.ceil(data.value))));
        } else if (data.method === 'player.context' && installed.permissions.includes('player.context')) {
          result = context();
        } else if (data.method === 'player.control' && installed.permissions.includes('player.control')) {
          const value = data.value;
          if (!current.current || !['play', 'pause', 'seek'].includes(value?.action) || value.action === 'seek' && (typeof value.seconds !== 'number' || !Number.isFinite(value.seconds))) throw new Error('재생 요청을 확인해 주세요.');
          await current.current.control(value.action, value.seconds);
        } else if (data.method === 'storage' && installed.permissions.includes('storage')) {
          if (data.value !== undefined && (!data.value || typeof data.value !== 'object' || Array.isArray(data.value))) throw new Error('저장할 데이터를 확인해 주세요.');
          result = await api(`${runtimePath(plugin.id)}/storage`, { method: 'POST', body: { revision: plugin.revision, ...(data.value === undefined ? {} : { value: data.value }) } });
        } else if (data.method === 'notifications' && installed.permissions.includes('notifications') || data.method === 'error') {
          if (typeof data.value !== 'string' || !data.value.trim() || data.value.length > 200) throw new Error('알림은 200자 이내로 입력해 주세요.');
          setNotice(data.value); setDismissed(false);
        } else if (data.method === 'subtitles.import' && installed.permissions.includes('subtitles.import')) {
          const value = data.value;
          if (!current.current) throw new Error('재생 화면에서 자막을 가져와 주세요.');
          if (typeof value?.filename !== 'string' || value.filename.length > 255 || !(value.bytes instanceof ArrayBuffer) || value.bytes.byteLength > 10 * 1024 * 1024) throw new Error('자막 파일을 확인해 주세요.');
          result = await current.current.onImport([new File([value.bytes], value.filename)]);
          if (!result) throw new Error('자막을 저장하지 못했어요. 파일을 확인해 주세요.');
        } else throw new Error('허용되지 않은 플러그인 기능이에요.');
        if (!active.current || currentProfileId() !== session.current) throw new Error('프로필이 변경되었어요. 다시 열어 주세요.');
        reply({ result });
      } catch (e) { reply({ error: e instanceof Error ? e.message : '요청에 실패했어요.' }); }
      finally { pending--; }
    };
    frame.contentWindow?.postMessage('moa-connect', '*', [channel.port2]);
    channel.port1.postMessage({ event: 'ready', value: plugin.permissions.includes('player.context') ? context() : null });
    if (plugin.permissions.includes('app.context')) channel.port1.postMessage({ event: 'routechange', value: appContext() });
  };
  const frame = content.data?.revision === plugin.revision && available && !error && <iframe title={plugin.name} hidden={plugin.kind === 'script' && !uiOpen} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={event => connect(event.currentTarget)} srcDoc={`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'"><style>:root{--moa-text:#fafafa;--moa-muted:#a1a1aa;--moa-accent:#ef4444;--moa-surface:#18181b;color-scheme:dark;font:15px/1.5 system-ui;background:transparent;color:var(--moa-text)}body{margin:16px}button,input,textarea{font:inherit;max-width:100%;box-sizing:border-box}button{cursor:pointer}</style><script>${sdk}</script><body>${content.data.script === undefined ? content.data.html : `<script>const script = document.createElement('script'); script.textContent = ${JSON.stringify(content.data.script).replace(/</g, '\\u003c')}; document.head.append(script);</script>`}`} />;
  const failure = error || (content.isError || !installedPlugins.isPending && !available || content.data && content.data.revision !== plugin.revision ? '플러그인을 불러오지 못했어요. 다시 열어 주세요.' : '');
  useEffect(() => { setDismissed(false); }, [failure]);
  const close = () => { setUiOpen(false); onClose?.(); };
  if (inline) return <section className="home-plugin" aria-label={plugin.name} hidden={!uiOpen} style={{ '--plugin-height': `${height}px` } as CSSProperties}>
    {content.isPending && <p role="status">플러그인을 불러오는 중…</p>}
    {failure && <p role="alert">{failure}</p>}{notice && <p role="status">{notice}</p>}{frame}
  </section>;
  return <><dialog ref={dialog} className="plugin-dialog" onCancel={event => { event.preventDefault(); close(); }}>
    <header><h2>{plugin.name}</h2><IconButton label="플러그인 닫기" onClick={close}><X size={20} /></IconButton></header>
    {content.isPending && <p>플러그인을 여는 중…</p>}
    {failure && <p role="alert" className="form-error">{failure}</p>}{plugin.kind === 'html' && notice && <p role="status">{notice}</p>}{frame}
  </dialog>{plugin.kind === 'script' && !dismissed && (notice || failure) && <div className="plugin-notice" role="status"><b>{plugin.name}</b><span>{failure || notice}</span><IconButton label="알림 닫기" onClick={() => { setNotice(''); setDismissed(true); }}><X size={16} /></IconButton></div>}</>;
}

export function PluginScripts({ player }: { player?: Player }) {
  const plugins = usePlugins();
  const [opened, setOpened] = useState<{ id: string; profile: string | null } | null>(null);
  useEffect(() => {
    if (player) return;
    const open = (event: Event) => {
      const { pluginId, actionId } = (event as CustomEvent).detail;
      const plugin = plugins.data?.find(item => item.id === pluginId && item.enabled && item.kind === 'html' && item.placements.some(place => place === 'app' || place === 'settings'));
      if (plugin && actionId === undefined) setOpened({ id: plugin.id, profile: currentProfileId() });
    };
    window.addEventListener('moa:plugin-action', open);
    return () => window.removeEventListener('moa:plugin-action', open);
  }, [plugins.data, player]);
  const tool = opened?.profile === currentProfileId() ? plugins.data?.find(item => item.id === opened?.id && item.enabled && item.kind === 'html') : undefined;
  const location = useLocation();
  const home = useMatch('/tabs/:tabId')?.params.tabId === 'home' || location.pathname === '/';
  const detail = Boolean(useMatch('/title/:id'));
  return <>{plugins.data?.filter(plugin => plugin.enabled && plugin.kind === 'script' && (player ? plugin.placements.includes('player') : !(home && plugin.placements.includes('home') || detail && plugin.placements.includes('detail')) && plugin.placements.some(place => place === 'app' || place === 'settings'))).map(plugin => <PluginWindow key={`${plugin.id}:${plugin.revision}:${currentProfileId()}:${player?.episodeId || ''}`} plugin={plugin} player={player} />)}{tool && <PluginWindow key={`${tool.id}:${tool.revision}:${opened?.profile}`} plugin={tool} onClose={() => setOpened(null)} />}</>;
}

export function HomePlugins() {
  return <InlinePlugins placement="home" />;
}

export function InlinePlugins({ placement }: { placement: 'home' | 'detail' }) {
  const plugins = usePlugins();
  return <>{plugins.data?.filter(plugin => plugin.enabled && plugin.placements.includes(placement)).map(plugin => <PluginWindow key={`${plugin.id}:${plugin.revision}:${currentProfileId()}`} plugin={plugin} inline />)}</>;
}

export function PluginShortcuts({ onSelect }: { onSelect: () => void }) {
  const plugins = usePlugins();
  return <>{plugins.data?.filter(plugin => plugin.enabled && plugin.placements.some(place => place === 'app' || place === 'settings')).map(plugin => <Fragment key={plugin.id}>
    {(plugin.kind === 'html' || plugin.permissions.includes('ui')) && <button className="menu-item" role="menuitem" onClick={() => { act(plugin.id); onSelect(); }}><Puzzle size={18} />{plugin.name}</button>}
    {plugin.kind === 'script' && plugin.actions?.map(action => <button key={action.id} className="menu-item" role="menuitem" onClick={() => { act(plugin.id, action.id); onSelect(); }}><Puzzle size={18} />{action.label}</button>)}
  </Fragment>)}</>;
}

export function PluginTools(player: Player) {
  const plugins = usePlugins(), [opened, setOpened] = useState<WebsitePluginRuntime | null>(null);
  const shown = plugins.data?.filter(plugin => plugin.enabled && plugin.placements.includes('player')) ?? [];
  if (!shown.length) return null;
  return <div className="pf-block"><span className="pf-label">도구</span>{shown.map(plugin => <div key={plugin.id}>
    {(plugin.kind === 'html' || plugin.permissions.includes('ui')) && <button className="opt opt-action" onClick={() => plugin.kind === 'script' ? act(plugin.id) : setOpened(plugin)}><Puzzle size={18} /><span>{plugin.name}</span><small>플러그인</small></button>}
    {plugin.kind === 'script' && plugin.actions?.map(action => <button key={action.id} className="opt opt-action" onClick={() => act(plugin.id, action.id)}><Puzzle size={18} /><span>{action.label}</span><small>{plugin.name}</small></button>)}
  </div>)}{opened && <PluginWindow key={opened.id} plugin={opened} player={player} onClose={() => setOpened(null)} />}</div>;
}

export function WebsitePlugins({ admin }: { admin: boolean }) {
  const plugins = useQuery({ queryKey: ['website-plugins'], queryFn: () => api<WebsitePlugin[]>('/plugins'), enabled: admin, retry: false, refetchInterval: 30000 }), client = useQueryClient(), input = useRef<HTMLInputElement>(null), folder = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<WebsitePluginPackage | null>(null), [opened, setOpened] = useState<WebsitePlugin | null>(null);
  const [deleting, setDeleting] = useState<WebsitePlugin[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [updateUrl, setUpdateUrl] = useState('');
  const [dataPlugin, setDataPlugin] = useState<WebsitePlugin | null>(null);
  const data = useQuery({ queryKey: ['website-plugin-data', dataPlugin?.id], queryFn: () => api<WebsitePluginData[]>(`/admin${path(dataPlugin!.id)}/data`), enabled: admin && !!dataPlugin, retry: false });
  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await operation(); }
    catch (error) { setError(error instanceof ApiError ? '플러그인을 처리하지 못했어요. 파일 형식과 연결을 확인해 주세요.' : error instanceof Error ? error.message : '플러그인을 처리하지 못했어요.'); }
    finally { await client.invalidateQueries({ predicate: query => ['website-plugins', 'website-plugin-runtime', ...catalogQueries].includes(String(query.queryKey[0])) }); setBusy(false); }
  };
  const choose = async (selection: Array<{ file: File; name: string }> | Promise<Array<{ file: File; name: string }>>) => {
    if (busy) return;
    setBusy(true); setError(''); setDraft(null);
    try {
      const files = await selection;
      if (!files.length) return;
      if (files.length > 256 || files.reduce((sum, { file }) => sum + file.size, 0) > 4 * 1024 * 1024) throw new Error('플러그인 패키지는 4MB, 256개 파일 이하여야 해요.');
      const body = files.length === 1 && /\.zip$/i.test(files[0].name)
        ? { archive: await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(new Error('ZIP 파일을 읽지 못했어요.')); reader.readAsDataURL(files[0].file); }) }
        : { files: await Promise.all(files.filter(({ name }) => /(?:^|\/)(?:manifest\.json|plugin\.js|index\.html)$|\.moa-plugin\.json$/i.test(name) && !name.startsWith('__MACOSX/') && !/(?:^|\/)\._/.test(name)).map(async ({ file, name }) => ({ name, content: await file.text() }))) };
      setDraft(await api<WebsitePluginPackage>('/admin/plugins/preview', { method: 'POST', body }));
    } catch (error) {
      setError(error instanceof ApiError ? error.code === 'plugin-package-too-large' ? '플러그인 패키지가 너무 커요. 패키지는 4MB, 실행 코드는 200KB 이하여야 해요.' : error.code === 'plugin-manifest-missing' ? '플러그인 정보가 없거나 여러 개예요. 설치할 플러그인의 ZIP 또는 폴더를 선택해 주세요.' : error.code === 'plugin-entry-missing' ? '실행 파일이 없거나 여러 개예요. manifest.json과 plugin.js 또는 index.html이 함께 있는 ZIP이나 폴더를 선택해 주세요.' : '플러그인 패키지를 읽지 못했어요. ZIP 또는 폴더의 파일을 확인해 주세요.' : error instanceof Error ? error.message : '플러그인 파일을 읽지 못했어요.');
    }
    finally { setBusy(false); }
  };
  const dropped = async (entries: FileSystemEntry[]) => {
    const files: Array<{ file: File; name: string }> = [];
    let count = 0, size = 0;
    const visit = async (entry: FileSystemEntry, parent = ''): Promise<void> => {
      if (++count > 512) throw new Error('플러그인 폴더에 파일이 너무 많아요.');
      const name = parent + entry.name;
      if (entry.name === '__MACOSX' || entry.name.startsWith('._') || entry.name === '.DS_Store') return;
      if (entry.isFile) {
        const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
        if ((size += file.size) > 4 * 1024 * 1024 || files.length >= 256) throw new Error('플러그인 패키지는 4MB, 256개 파일 이하여야 해요.');
        files.push({ file, name });
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        for (;;) {
          const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
          if (!children.length) break;
          for (const child of children) await visit(child, name + '/');
        }
      }
    };
    for (const entry of entries) await visit(entry);
    return files;
  };
  const shown = plugins.data ?? [];
  const selectedPlugins = shown.filter(plugin => selected.has(plugin.id));
  const bulk = (items: WebsitePlugin[], action: 'enable' | 'disable' | 'delete') => run(async () => {
    const failed: WebsitePlugin[] = [];
    for (const plugin of items) {
      try { await api(`/admin${path(plugin.id)}`, { method: action === 'delete' ? 'DELETE' : 'PATCH', ...(action === 'delete' ? {} : { body: { enabled: action === 'enable' } }) }); }
      catch { failed.push(plugin); }
    }
    setSelected(new Set(failed.map(plugin => plugin.id)));
    if (action === 'delete') setDeleting(failed.length ? failed : null);
    if (failed.length) throw new Error(`${items.length - failed.length}개 처리됨 · ${failed.map(plugin => plugin.name).join(', ')} 처리 실패. 선택된 항목만 다시 시도해 주세요.`);
  });
  if (!admin) return null;
  return <section className="settings-group" id="plugins"><h2>웹사이트 플러그인</h2><div className="settings-card">
    <div className={`plugin-install${dragging ? ' is-dragging' : ''}`} aria-busy={busy}
      onDragOver={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); event.dataTransfer.dropEffect = busy ? 'none' : 'copy'; if (!busy) setDragging(true); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={event => { event.preventDefault(); setDragging(false); if (busy) return; const entries = Array.from(event.dataTransfer.items).map(item => item.webkitGetAsEntry?.()).filter((entry): entry is FileSystemEntry => !!entry); void choose(entries.length ? dropped(entries) : Array.from(event.dataTransfer.files, file => ({ file, name: file.webkitRelativePath || file.name }))); }}>
      <div className="plugin-install-files"><b>{dragging ? '여기에 놓기' : '플러그인 설치'}</b><div className="plugin-actions"><Button icon={<Upload size={16} />} disabled={busy} onClick={() => input.current?.click()}>ZIP·파일 선택</Button><Button disabled={busy} onClick={() => folder.current?.click()}>폴더 선택</Button></div></div>
      <form className="plugin-install-link" onSubmit={event => { event.preventDefault(); void run(async () => setDraft(await api<WebsitePluginPackage>('/admin/plugins/preview', { method: 'POST', body: { url: updateUrl.trim() } }))); }}><input type="url" aria-label="플러그인 업데이트 링크" placeholder="https://…/plugin.zip" value={updateUrl} onChange={event => setUpdateUrl(event.target.value)} disabled={busy} required /><Button type="submit" disabled={busy || !updateUrl.trim()}>링크 불러오기</Button></form>
      <input ref={input} type="file" accept=".zip,.json,.js,.html" multiple hidden aria-label="플러그인 파일" onChange={event => { void choose(Array.from(event.target.files || [], file => ({ file, name: file.name }))); event.target.value = ''; }} /><input ref={folder} type="file" {...{ webkitdirectory: '' }} multiple hidden aria-label="플러그인 폴더" onChange={event => { void choose(Array.from(event.target.files || [], file => ({ file, name: file.webkitRelativePath || file.name }))); event.target.value = ''; }} /></div>
    {draft && <div className="plugin-preview"><b>{draft.name} · {draft.version}</b><p>{draft.description}</p><p>최소 지원: {draft.minMoaVersion ? `MOA ${draft.minMoaVersion} · ` : ''}플러그인 API {draft.apiVersion}</p><p>권한: {draft.permissions.map(p => permissionLabels[p]).join(', ') || '없음'}</p><p>외부 연결: {draft.connect.join(', ') || '없음'}</p>{draft.updateUrl && <p>업데이트 링크: {draft.updateUrl}</p>}<div className="plugin-actions"><Button disabled={busy} variant="primary" onClick={() => void run(async () => { await api('/admin/plugins', { method: 'POST', body: { ...draft } }); setDraft(null); })}>{shown.some(plugin => plugin.id === draft.id) ? '업데이트' : '설치'}</Button><Button disabled={busy} onClick={() => { setDraft(null); setError(''); }}>취소</Button></div></div>}
    {!!shown.length && <div className="list-selection"><label><input className="selection-checkbox" type="checkbox" aria-label="플러그인 전체 선택" checked={selectedPlugins.length === shown.length} disabled={busy} onChange={event => setSelected(new Set(event.target.checked ? shown.map(plugin => plugin.id) : []))} /> 전체 선택 · {selectedPlugins.length}개</label><div className="plugin-actions"><Button disabled={busy || !selectedPlugins.length} onClick={() => void bulk(selectedPlugins, 'enable')}>선택 사용</Button><Button disabled={busy || !selectedPlugins.length} onClick={() => void bulk(selectedPlugins, 'disable')}>선택 중지</Button><Button disabled={busy || !selectedPlugins.length} onClick={() => { setError(''); setDeleting(selectedPlugins); }}>선택 삭제</Button></div></div>}
    {shown.map(plugin => <div className="setting plugin-row" key={plugin.id}><input className="selection-checkbox" type="checkbox" aria-label={`${plugin.name} 선택`} checked={selected.has(plugin.id)} disabled={busy} onChange={event => setSelected(previous => { const next = new Set(previous); if (event.target.checked) next.add(plugin.id); else next.delete(plugin.id); return next; })} /><div className="plugin-summary"><b>{plugin.name} <small>{plugin.version}</small></b><small>{plugin.description}</small><small>권한: {plugin.permissions.map(p => permissionLabels[p]).join(', ') || '없음'}</small><small>저장 데이터 {(plugin.storage?.bytes ?? 0).toLocaleString()}B · {plugin.storage?.profiles ?? 0}개 프로필</small><small>최소 지원: {plugin.minMoaVersion ? `MOA ${plugin.minMoaVersion} · ` : ''}플러그인 API {plugin.apiVersion}</small>{plugin.compatibility?.supported === false && <small className="form-error">MOA {plugin.minMoaVersion ?? `플러그인 API ${plugin.apiVersion}`} 이상이 필요해요.</small>}</div><div className="plugin-actions">
      {plugin.compatibility?.supported === false && <ButtonLink to="/settings#updates">MOA 업데이트</ButtonLink>}
      {plugin.compatibility?.supported !== false && plugin.enabled && plugin.placements.includes('home') && <ButtonLink to="/">홈에서 보기</ButtonLink>}
      {plugin.compatibility?.supported !== false && plugin.enabled && plugin.permissions.includes('ui') && plugin.kind === 'script' && plugin.placements.some(place => place === 'app' || place === 'settings') && <Button onClick={() => act(plugin.id)}>열기</Button>}
      {plugin.compatibility?.supported !== false && plugin.enabled && plugin.placements.some(place => place === 'app' || place === 'settings') && (plugin.kind === 'script' ? plugin.actions?.map(action => <Button key={action.id} onClick={() => act(plugin.id, action.id)}>{action.label}</Button>) : <Button onClick={() => setOpened(plugin)}>열기</Button>)}
      <Button onClick={() => setDataPlugin(plugin)}>데이터 보기</Button>
      {plugin.updateUrl && <Button disabled={busy} onClick={() => void run(async () => setDraft(await api<WebsitePluginPackage>(`/admin${path(plugin.id)}/preview`, { method: 'POST' })))}>업데이트 확인</Button>}
      {admin && <><button role="switch" aria-label={`${plugin.name} 사용`} aria-checked={plugin.enabled} className={`switch ${plugin.enabled ? 'is-on' : ''}`} disabled={busy} onClick={() => void run(() => api(`/admin${path(plugin.id)}`, { method: 'PATCH', body: { enabled: !plugin.enabled } }))}><i /></button><Button disabled={busy} onClick={() => { setError(''); setDeleting([plugin]); }}>삭제</Button></>}
    </div></div>)}
    {!shown.length && <p className="plugin-empty">설치된 플러그인이 없습니다.</p>}
    {(error || plugins.isError) && <p className="plugin-empty form-error" role="alert">{error || '플러그인 목록을 불러오지 못했어요.'}</p>}
  </div>{opened && <PluginWindow key={opened.id} plugin={opened} onClose={() => setOpened(null)} />}{dataPlugin && <ConfirmDialog title={`${dataPlugin.name} 데이터`} onClose={() => setDataPlugin(null)}><p>권한: {dataPlugin.permissions.map(p => permissionLabels[p]).join(', ') || '없음'}</p><p>외부 연결: {dataPlugin.connect.join(', ') || '없음'}</p>{dataPlugin.updateUrl && <p className="plugin-data-url">업데이트 링크: {dataPlugin.updateUrl}</p>}{data.isPending ? <p>불러오는 중…</p> : data.isError ? <p role="alert" className="form-error">저장 데이터를 불러오지 못했어요.</p> : data.data?.length ? data.data.map(row => <details className="plugin-data" key={row.profileId}><summary>{row.profileName} · {row.bytes.toLocaleString()}B</summary><pre>{JSON.stringify(row.value, null, 2)}</pre></details>) : <p>저장된 데이터가 없습니다.</p>}</ConfirmDialog>}{deleting && <ConfirmDialog title="플러그인 삭제" confirmLabel="삭제" busy={busy} onClose={() => setDeleting(null)} onConfirm={() => void bulk(deleting, 'delete')}><p>{deleting.map(plugin => plugin.name).join(', ')} {deleting.length}개 플러그인과 저장 데이터를 삭제할까요?</p>{error && <p className="form-error" role="alert">{error}</p>}</ConfirmDialog>}</section>;
}
