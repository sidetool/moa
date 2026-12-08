import test from 'node:test';
import assert from 'node:assert/strict';
import { selectNativeTrailer } from '../src/shorts/native.js';

const base = 'https://media.googlevideo.com/';
const id = 'A'.repeat(11);
const mp4 = (path:string, height:number, audio = {}) => ({ext:'mp4',url:base+path,protocol:'https',
  vcodec:'avc1.42',acodec:'mp4a.40.2',height,...audio});
const pick = (formats:unknown[]) => selectNativeTrailer({id,duration:80,formats},id);

test('progressive playback prioritizes the original regardless of language and resolution, then the default', () => {
  const original = mp4('original',360,{language:'en',format_note:'English original',language_preference:10});
  const generated = mp4('dub?xtags=acont%3Ddubbed-auto%3Alang%3Dko',720,{language:'ko',language_preference:10,format_note:'Korean (default)'});
  const manual = mp4('manual',720,{language:'ko',format_note:'Korean - dubbed'});
  assert.equal(pick([generated,manual,original]).url, original.url);
  assert.equal(pick([manual,generated]).url, generated.url);
  assert.equal(pick([manual,mp4('pref',360,{language_preference:10})]).url,base+'pref');
  assert.equal(pick([mp4('low',360),mp4('first',720),mp4('later',720)]).url,base+'first');
});
