// Synthetic isolated MOA + real plugin SDK/API; image bytes only are fixtures.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildApp} from '../src/app.js';
import {unpackPlugin} from '../src/plugins/service.js';
const root=fileURLToPath(new URL('../../../',import.meta.url));
const require=createRequire(new URL('../../web/package.json',import.meta.url));
const {createServer}=await import(require.resolve('vite'));
const {chromium}=require(process.env.MOA_PLAYWRIGHT_PATH||'playwright');
const out=process.env.MOA_VERIFY_DIR||path.join(tmpdir(),'moa-reviews-verify');await mkdir(out,{recursive:true});
const dir=await mkdtemp(path.join(tmpdir(),'moa-reviews-app-'));
process.env.MOA_VERSION='0.1.2-beta.3';process.env.VITE_MOCK='0';
const upstream:string[]=[];
const koreanOriginal = '큰 사건 없이도 두 사람의 표정만으로 긴장이 전해진다. 끝나고 나서 첫 장면을 다시 보고 싶었다.';
const englishExcerpt = 'The small gestures say more than the dialogue.';
const koreanTranslation = '대사보다 사소한 몸짓이 더 많은 이야기를 들려준다.';
let translationCalls = 0;
const env=await buildApp({dataDir:dir,mediaRoot:dir,webDir:path.join(dir,'web'),requireAccount:false},false,{
translationFetch: async (_url, init) => {
  translationCalls++;
  const prompt = JSON.parse(String(init?.body));
  const {lines} = JSON.parse(prompt.contents[0].parts[0].text) as {lines: {id:number; text:string}[]};
  const reply = lines.map(line => ({...line, text: line.text === englishExcerpt ? koreanTranslation : line.text}));
  return Response.json({candidates: [{finishReason:'STOP', content:{parts:[{text:JSON.stringify({lines:reply})}]}}]});
},
reviews:{fetch:async(input,init)=>{
 upstream.push(String(input));const body=JSON.parse(String(init?.body));
 return Response.json({data:body.variables.search?{Page:{media:[{id:1,isAdult:false,title:{native:'검증용 시리즈',english:'Example Season One'},startDate:{year:2023},format:'TV'},{id:2,isAdult:false,title:{native:'검증용 시리즈 2기',english:'Example Season Two'},startDate:{year:2025},format:'TV'}]}}:{Media:{id:1,isAdult:false,reviews:{nodes:[{mediaId:1,summary:'A story worth revisiting',body:'Synthetic anime review, not a real user review.',siteUrl:'https://anilist.co/review/123',user:{name:'Example viewer'}},{mediaId:1,summary:'Short take only',body:'',siteUrl:'https://anilist.co/review/124',user:{name:'Example reader'}}]}}}});}},
tmdb:{token:'synthetic-provider-token',fetch:async input=>{
 const u=new URL(String(input));upstream.push(u.pathname);
 if(u.pathname==='/3/tv/1/videos')return Response.json({results:[]}); // Title page trailer lookup is independent of reviews.
 if(u.pathname==='/3/tv/1/reviews')return Response.json({results:[{author:'Example writer',url:'https://www.themoviedb.org/review/abcdef',content:'Synthetic review. Not a real user review.',created_at:'2026-10-11'},{author:'Jules',url:'https://www.themoviedb.org/review/dead123',content:englishExcerpt,created_at:'2026-10-13'},{author:'예시 작성자',url:'https://www.themoviedb.org/review/korean1',content:koreanOriginal,created_at:'2026-10-12'}]});
 throw Error(`Unexpected upstream endpoint ${u.pathname}`);
}}});
let vite:any,browser:any;
try {
  env.translations.configure({apiKey:'fixture-only', enabled:true, requestIntervalMs:0, retryCount:0});
  env.db.run("INSERT INTO media VALUES('demo',NULL,'검증용 시리즈','series','{}','2026')");
  env.db.run("INSERT INTO tmdb_links VALUES('demo','tv',1,NULL,'manual',100,?)",Date.now());
  env.db.run("INSERT INTO tmdb_titles VALUES('tv',1,?,?,?)",JSON.stringify({title:'검증용 시리즈',adult:false,certification:'ALL',genreIds:[10751],genres:['가족'],originCountries:['KR']}),JSON.stringify({people:[{name:'예제 배우 1',role:'캐릭터 1',photo:'https://image.tmdb.org/t/p/w185/person1.jpg',identity:{provider:'tmdb',id:'1'}},{name:'이전 캐시 배우',role:'배역'}],similar:[]}),Date.now());
  env.db.run("INSERT INTO tmdb_seasons VALUES(1,1,'[]',?)",Date.now());
  const pkg=await unpackPlugin({files:[{name:'manifest.json',content:await readFile(path.join(root,'plugins/title-reviews/manifest.json'),'utf8')},{name:'plugin.js',content:await readFile(path.join(root,'plugins/title-reviews/plugin.js'),'utf8')}]});
  const installed=await env.app.inject({method:'POST',url:'/api/admin/plugins',payload:pkg});assert.equal(installed.statusCode,200,installed.body);
  const p=(await env.app.inject({method:'POST',url:'/api/profiles',payload:{name:'검증 프로필'}})).json();
  await env.app.listen({host:'127.0.0.1',port:0});process.env.MOA_API=`http://127.0.0.1:${(env.app.server.address() as any).port}`;
  vite=await createServer({root:path.join(root,'apps/web'),logLevel:'error',server:{host:'127.0.0.1',port:0,strictPort:false}});await vite.listen();
  const base=vite.resolvedUrls.local[0],origin=new URL(base).origin;
  browser=await chromium.launch({executablePath:process.env.MOA_BROWSER_EXECUTABLE,args:['--disable-background-networking']});
  const context=await browser.newContext({viewport:{width:1280,height:1000}});
  await context.addInitScript((id:string)=>{if(window!==window.top)return;localStorage.setItem('moa.profile',id);localStorage.setItem('moa.remoteMode','off');},p.id);
  const errors:string[]=[],unexpected:string[]=[],reviewRequests:any[]=[];let images=0;
  const sharp=createRequire(import.meta.url)('sharp');
  const portrait=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="185" height="278"><rect width="185" height="278" fill="#263841"/><circle cx="92" cy="90" r="40" fill="#75a5b1"/><path d="M27 230a65 65 0 0 1 130 0" fill="#75a5b1"/></svg>')).png().toBuffer();
  await context.route('**/*',async(route:any)=>{
    const u=new URL(route.request().url());
    if(u.origin==='https://image.tmdb.org'){
      assert.match(u.pathname,/^\/t\/p\/(w185|w342)\/(person\d+|work\d+)\.jpg$/);images++;return route.fulfill({contentType:'image/png',body:portrait});
    }
    if(u.origin!==origin){unexpected.push(u.origin);return route.abort();}
    if(/\/title-reviews\/reviews$/.test(u.pathname)){
      reviewRequests.push(route.request().postDataJSON());
      return route.continue();
    }
    if(u.pathname==='/api/admin/updates')return route.fulfill({json:{state:'idle',available:false,supported:false,helperConnected:false}});
    return route.continue();
  });
  const page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',(e:Error)=>errors.push(e.message));
  await page.goto(`${base}title/demo`);
  const section=page.getByRole('region',{name:'리뷰 모아보기'});
  await section.getByRole('button',{name:/리뷰 모아보기/}).waitFor();assert.deepEqual(upstream.filter(x=>x!=='/3/tv/1/videos'),[],'no review requests until the user opens reviews');
  await section.getByRole('button',{name:/리뷰 모아보기/}).click();
  await section.getByText('Example writer',{exact:false}).waitFor();
  assert.equal(translationCalls,1,'one batch translated through the enabled server provider');
  assert.ok(reviewRequests.length>0&&reviewRequests.every(x=>x.translate===true),'plugin requests Korean excerpts');
  // Opening the section once shows bodies directly: Korean originals first, then translations, then labelled originals.
  const entries=section.locator('.review-entry');
  assert.deepEqual(await entries.locator('.review-excerpt').allTextContents(),[koreanOriginal,koreanTranslation,'Synthetic review. Not a real user review.']);
  assert.deepEqual(await entries.evaluateAll(xs=>xs.map(x=>[x.querySelector('.review-tag')?.textContent??'',x.querySelector('.review-excerpt')?.getAttribute('lang')??''])),[['','ko'],['번역','ko'],['원문','']]);
  // Every review keeps its original link; page translation is offered only for untranslated foreign text.
  assert.deepEqual(await entries.evaluateAll(xs=>xs.map(x=>[...x.querySelectorAll('a')].map(a=>new URL(a.href).hostname))),[['www.themoviedb.org'],['www.themoviedb.org'],['www.themoviedb.org','translate.google.com']]);
  assert.equal(await entries.getByText('사용자 리뷰',{exact:true}).count(),0,'generic provider titles are not repeated');
  assert.equal(await section.locator('.review-hint').filter({hasText:'자동 번역'}).count(),1,'the translation notice appears once');
  const requested=reviewRequests.length;
  await section.getByRole('button',{name:'TMDB',exact:true}).click();
  assert.equal(await entries.count(),3,'selecting the active provider keeps the loaded reviews');assert.equal(reviewRequests.length,requested);
  await section.getByText('This product uses the TMDB API but is not endorsed or certified by TMDB.').waitFor();
  await section.screenshot({path:path.join(out,'reviews-desktop.png')});
  await page.setViewportSize({width:390,height:844});await section.scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await section.getByRole('button',{name:'AniList · 애니',exact:true}).click();
  await section.getByRole('button',{name:/Example Season One/}).waitFor();
  assert.equal(await section.locator('.review-entry').count(),0);
  await section.screenshot({path:path.join(out,'reviews-selection-mobile.png')});
  await section.getByRole('button',{name:/Example Season One/}).click();
  await section.getByText('Example viewer',{exact:false}).waitFor();
  await section.getByRole('heading',{name:'A story worth revisiting'}).waitFor();
  // A summary without a body is shown once as the body, not repeated as a heading.
  const titleOnly=section.locator('.review-entry').filter({hasText:'Example reader'});
  assert.equal(await titleOnly.locator('h3').count(),0);assert.equal(await titleOnly.getByText('Short take only',{exact:true}).count(),1);
  assert.match((await section.getByRole('link',{name:'Example viewer 원문을 Google 번역으로 읽기'}).getAttribute('href'))!,/^https:\/\/translate.google.com\/translate/);
  await section.screenshot({path:path.join(out,'reviews-anilist-mobile.png')});
  await section.getByRole('button',{name:'작품 다시 선택'}).click();
  await section.getByRole('button',{name:/Example Season One/}).waitFor();assert.equal(await section.locator('.review-entry').count(),0);
  env.db.run('UPDATE profiles SET kids=1 WHERE id=?',p.id);
  await section.getByRole('button',{name:'다시 확인'}).click();
  await section.getByText('이 프로필에서는 외부 리뷰를 표시하지 않아요.').waitFor();assert.equal(await section.locator('.review-entry').count(),0);assert.equal(await section.locator('.review-search-links a').count(),0);
  env.db.run("UPDATE website_plugins SET enabled=0 WHERE id='title-reviews'");await page.reload();await page.waitForTimeout(500);assert.equal(await section.count(),0);
  assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
  console.log(JSON.stringify({ok:true,upstream,screenshots:out}));
} finally {await browser?.close();await vite?.close();await env.app.close();await rm(dir,{recursive:true,force:true});}
