import type { ZodType } from 'zod';

export interface LogoPreset {
  id: string;
  label: string;
}

export interface PresetLogo {
  type: string;
  bytes: Buffer;
}

export const botLogoPresets: LogoPreset[];
export const presetField: ZodType<string>;
export function presetLogo(id: string): PresetLogo;
