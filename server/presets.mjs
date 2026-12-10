import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ApiError } from './api-error.mjs';

export const botLogoPresets = [
  { id: 'nuri', label: '누리' },
  { id: 'momo', label: '모모' },
  { id: 'roo', label: '루' },
  { id: 'bbo', label: '뽀' },
  { id: 'choco', label: '초코' },
  { id: 'pio', label: '삐요' },
  { id: 'pong', label: '퐁' },
  { id: 'byeol', label: '별' },
  { id: 'dab', label: '개굴' },
  { id: 'fox', label: '여우' },
  { id: 'kong', label: '콩' },
  { id: 'bam', label: '밤' },
];

export const presetField = z.enum(botLogoPresets.map(({ id }) => id));
const directory = dirname(fileURLToPath(import.meta.url));
const files = new Map(botLogoPresets.map(({ id }) => [id, readFileSync(join(directory, 'presets', `${id}.png`))]));

export function presetLogo(id) {
  const bytes = files.get(presetField.parse(id));
  if (!bytes) throw new ApiError(400, 'Unknown logo', 'invalid_logo');
  return { type: 'image/png', bytes };
}
