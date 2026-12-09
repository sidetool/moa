import test from 'node:test';
import assert from 'node:assert/strict';
import { selectNativeTrailer, selectTrailerMaster } from '../src/shorts/native.js';
import { capturedMasters } from '../src/shorts/extractor.js';

const base = 'https://media.googlevideo.com/';
const id = 'A'.repeat(11);
const mp4 = (path:string, height:number, audio = {}) => ({ext:'mp4',url:base+path,protocol:'https',
  vcodec:'avc1.42',acodec:'mp4a.40.2',height,...audio});
const pick = (formats:unknown[], masters = {}) => selectNativeTrailer({id,duration:80,formats,[capturedMasters]:masters},id);

test('progressive playback prioritizes the original regardless of language and resolution, then the default', () => {
  const original = mp4('original',360,{language:'en',format_note:'English original',language_preference:10});
  const generated = mp4('dub?xtags=acont%3Ddubbed-auto%3Alang%3Dko',720,{language:'ko',language_preference:10,format_note:'Korean (default)'});
  const manual = mp4('manual',720,{language:'ko',format_note:'Korean - dubbed'});
  assert.equal(pick([generated,manual,original]).url, original.url);
  assert.equal(pick([manual,generated]).url, generated.url);
  assert.equal(pick([manual,mp4('pref',360,{language_preference:10})]).url,base+'pref');
  assert.equal(pick([mp4('low',360),mp4('first',720),mp4('later',720)]).url,base+'first');
});

const rendition = (group:string,path:string,attrs:string) =>
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${group}",URI="${path}",${attrs}`;
const variant = (group:string,height:number) =>
  `#EXT-X-STREAM-INF:RESOLUTION=640x${height},CODECS="avc1.42,mp4a.40.2",AUDIO="${group}"\n${group}.m3u8`;
const playlist = (...lines:string[]) => ['#EXTM3U',...lines,''].join('\n');
const auto = rendition('main','auto.m3u8','LANGUAGE="en",NAME="English - dubbed-auto",DEFAULT=YES');
const original = rendition('main','original.m3u8','LANGUAGE="ja",NAME="Japanese - original",DEFAULT=NO');
const split = {...mp4('video',720),protocol:'m3u8_native',acodec:'none',manifest_url:base+'master'};
test('every switchable HLS quality has the preferred track, including when an earlier group lacks it', () => {
  const doc = playlist(auto,original,rendition('low','other.m3u8','NAME="English - dubbed-auto",DEFAULT=YES'),
    variant('low',360),variant('main',720));
  const selected = selectTrailerMaster(doc);
  assert.match(selected,/original\.m3u8/);
  assert.doesNotMatch(selected,/auto\.m3u8|other\.m3u8|low\.m3u8/);
  assert.equal(selectTrailerMaster(selected),selected);
  const choice = pick([mp4('unmarked',360),split],{[base+'master']:doc});
  assert.equal(choice.url,base+'master');
  assert.equal(choice.snapshot?.body.toString(),selected);
});
test('HLS uses rendition-specific extraction hints, then the manifest default, preserving unmarked choices', () => {
  const neutral = rendition('main','b.m3u8','NAME="B",DEFAULT=NO');
  const doc = playlist(auto,neutral,variant('main',720));
  const defaultOnly = selectTrailerMaster(doc);
  assert.match(defaultOnly,/auto\.m3u8/);assert.doesNotMatch(defaultOnly,/b\.m3u8/);
  const track = {protocol:'m3u8_native',manifest_url:base+'master',url:base+'b.m3u8',vcodec:'none',language_preference:10};
  const choice = pick([mp4('unmarked',360),track,split]);
  assert.equal(choice.url,base+'master');
  const filtered = selectTrailerMaster(doc,choice.url,choice.audioHints);
  assert.match(filtered,/b\.m3u8/);assert.doesNotMatch(filtered,/auto\.m3u8/);
  const unmarked = playlist(rendition('main','a.m3u8','NAME="A"'),neutral,variant('main',720));
  assert.equal(selectTrailerMaster(unmarked),unmarked);
  const single = playlist(rendition('main','a.m3u8','NAME="Default",DEFAULT=YES'),variant('main',720));
  assert.equal(pick([mp4('usual',360),split],{[base+'master']:single}).url,base+'usual');
});

test('an in-band original remains selectable and filtered masters can be served repeatedly', () => {
  const inBand = '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="main",NAME="English - original",LANGUAGE="en",DEFAULT=NO';
  const doc = playlist(auto,inBand,variant('main',720));
  const filtered = selectTrailerMaster(doc);
  assert.match(filtered,/English - original/);
  assert.doesNotMatch(filtered,/auto\.m3u8/);
  assert.equal(selectTrailerMaster(filtered),filtered);
});

test('an original on an Opus-only variant cannot outrank playable MP4 or AAC variants', () => {
  const mp4Choice = mp4('playable.mp4',360);
  const track = {protocol:'m3u8_native',manifest_url:split.manifest_url,url:base+'original.m3u8',
    vcodec:'none',format_note:'Japanese - original',language_preference:10};
  const opusVariant = variant('main',720).replace('mp4a.40.2','opus');
  const rejected = playlist(original,opusVariant);
  const mixed = playlist(original,opusVariant,variant('aac',360),
    rendition('aac','aac.m3u8','NAME="Default",DEFAULT=YES'));
  assert.equal(pick([mp4Choice,split,{...track,acodec:'opus'}]).url,mp4Choice.url);
  for (const master of [rejected,mixed]) {
    assert.equal(pick([mp4Choice,split,track],{[split.manifest_url]:master}).url,mp4Choice.url);
  }
  assert.throws(()=>pick([split,track],{[split.manifest_url]:rejected}),{statusCode:422});
  const pending = pick([mp4Choice,split,track]);
  assert.equal(pending.url,split.manifest_url);
  assert.equal(pending.mp4Fallback?.url,mp4Choice.url);
});
