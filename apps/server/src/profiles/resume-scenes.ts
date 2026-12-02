import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { MAX_RESUME_SCENE_LENGTH, RESUME_SCENE_HEIGHT, RESUME_SCENE_WIDTH, type MediaCard, type ResumeSceneUpload } from '@moa/shared';
import type { Store } from '../db.js';

const JPEG_PREFIX = 'data:image/jpeg;base64,';
const SCENES_PER_PROFILE = 24;

export function resumeJpeg(scene: ResumeSceneUpload | undefined, position: number) {
  if (!scene || !Number.isSafeInteger(scene.second) || scene.second < 1 || scene.second !== Math.floor(position)
    || typeof scene.image !== 'string' || scene.image.length > MAX_RESUME_SCENE_LENGTH || !scene.image.startsWith(JPEG_PREFIX)) return;
  const encoded = scene.image.slice(JPEG_PREFIX.length);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
    || bytes.toString('base64') !== encoded) return;
  return bytes;
}

// A keepalive can repeat the sampled second without enough room for its JPEG. A validated
// frame gets a fresh URL. An unpublished reservation keeps its ID so its decode can finish.
export function renewResumeScene(db: Store, profile: string, media: string, episode: string, second: number,
  duration: number, updatedAt: string, bytes?: Buffer) {
  const result = db.run(`UPDATE resume_scenes AS s SET updated_at=?,id=CASE WHEN jpeg IS NULL THEN id ELSE ? END
    WHERE profile_id=? AND episode_id=? AND media_id=? AND second=? AND (? IS NULL OR jpeg=?)
      AND EXISTS(SELECT 1 FROM progress p WHERE p.profile_id=s.profile_id AND p.episode_id=s.episode_id
        AND p.updated_at=s.updated_at AND p.duration=? AND p.completed=0 AND CAST(p.position AS INTEGER)=s.second)`,
    updatedAt, randomUUID(), profile, episode, media, second, bytes ?? null, bytes ?? null, duration);
  return result.changes > 0;
}

// Reserve in the progress transaction. A later save, opt-out or deletion revokes this ID
// before an asynchronous JPEG decode can attach its result to the wrong revision.
export function reserveResumeScene(db: Store, profile: string, media: string, episode: string, updatedAt: string, position: number) {
  const id = randomUUID();
  db.run('INSERT INTO resume_scenes(id,profile_id,media_id,episode_id,updated_at,second) VALUES(?,?,?,?,?,?)',
    id, profile, media, episode, updatedAt, Math.floor(position));
  db.run('DELETE FROM resume_scenes WHERE id IN (SELECT id FROM resume_scenes WHERE profile_id=? ORDER BY updated_at DESC,rowid DESC LIMIT -1 OFFSET ?)',
    profile, SCENES_PER_PROFILE);
  return id;
}

export async function validateResumeScene(db: Store, id: string, bytes: Buffer) {
  let valid = false;
  try {
    const image = sharp(bytes, { limitInputPixels: RESUME_SCENE_WIDTH * RESUME_SCENE_HEIGHT, failOn: 'warning' });
    const { format, width, height } = await image.metadata();
    if (format === 'jpeg' && width <= RESUME_SCENE_WIDTH && height <= RESUME_SCENE_HEIGHT) {
      await image.raw().toBuffer(); // Reject invalid scan data as well as malformed headers.
      valid = true;
    }
  } catch { /* A missing or damaged still leaves the accepted progress intact. */ }
  if (valid) db.run('UPDATE resume_scenes SET jpeg=? WHERE id=?', bytes, id);
  else db.run('DELETE FROM resume_scenes WHERE id=?', id);
}

const currentScenes = `FROM resume_scenes s
  JOIN progress p ON p.profile_id=s.profile_id AND p.episode_id=s.episode_id
  JOIN available_episodes e ON e.id=s.episode_id AND e.media_id=s.media_id
  WHERE s.profile_id=? AND s.jpeg IS NOT NULL AND p.completed=0 AND p.updated_at=s.updated_at
    AND CAST(p.position AS INTEGER)=s.second
    AND NOT EXISTS(SELECT 1 FROM hidden_continue h WHERE h.profile_id=s.profile_id AND h.media_id=s.media_id)`;

export function continueScenes(db: Store, profile: string, cards: MediaCard[]) {
  if (!cards.length || !db.settings(profile).showResumeScene) return cards;
  const scenes = new Map(db.all(`SELECT s.episode_id,s.media_id,s.id,s.updated_at,s.second ${currentScenes}`, profile)
    .map(scene => [scene.episode_id, scene]));
  return cards.map(card => {
    const target = card.resume;
    if (target?.kind !== 'resume') return card;
    const scene = scenes.get(target.episodeId);
    if (!scene || scene.media_id !== (card.resumeMediaId ?? card.id) || scene.updated_at !== target.updatedAt
      || scene.second !== Math.floor(target.position)) return card;
    return { ...card, resume: { ...target, sceneUrl: '/api/resume-scenes/' + scene.id } };
  });
}

export function readResumeScene(db: Store, profile: string, id: string) {
  if (!db.settings(profile).showResumeScene) return;
  return db.get<{ media_id: string; jpeg: Uint8Array }>(`SELECT s.media_id,s.jpeg ${currentScenes} AND s.id=?`, profile, id);
}
