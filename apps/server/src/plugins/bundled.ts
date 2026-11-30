import { readFileSync } from 'node:fs';
import type { WebsitePluginPackage } from '@moa/shared';

const ids = ['anime-schedule', 'release-calendar', 'title-people', 'trending-titles', 'watchlist-news'] as const;

export function bundledPluginPackages(): WebsitePluginPackage[] {
  return ids.map(id => {
    const directory = new URL(`../../../../plugins/${id}/`, import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('manifest.json', directory), 'utf8'));
    if (manifest.id !== id) throw new Error(`Bundled plugin ID mismatch: ${id}`);
    return { ...manifest, script: readFileSync(new URL('plugin.js', directory), 'utf8') };
  });
}
