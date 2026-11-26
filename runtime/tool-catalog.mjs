import { readFileSync } from 'node:fs';
/** @type {typeof import('./tool-catalog.json')} */
export const catalog = JSON.parse(readFileSync(new URL('./tool-catalog.json', import.meta.url), 'utf8'));
