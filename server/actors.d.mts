// The legacy actors module is not typechecked directly. This edge exposes the participant checks.
import type { ZodType } from 'zod';

export const accountId: ZodType<string>;
export const botActorId: ZodType<string>;
export const humanActorId: ZodType<string>;
export const participantId: ZodType<string>;
export function isHuman(id: string): boolean;
export function isBot(id: string): boolean;
