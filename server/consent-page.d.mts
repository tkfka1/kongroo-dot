export interface ConsentBot {
  id: string;
  handle: string;
  logoUrl?: string;
}

export interface ConsentState {
  mode?: 'existing' | 'new';
  error?: string;
  name?: string;
}

export interface ConsentPageInput {
  client: string;
  bots: ConsentBot[];
  presets: Array<{ id: string; label: string }>;
  request: string;
  nonce: string;
  state?: ConsentState;
  /** Meta Muse (or a client named Muse): tell the owner what to ask Muse for, instead of webhook setup. */
  muse?: boolean;
  /** Host of a client ID metadata document client. */
  publisher?: string | null;
}

export interface KeyPageInput {
  bot: { handle: string; logoUrl?: string };
  token: string;
  href: string;
  scriptNonce: string;
}

export function consentErrorMessage(code: string): string;
export function consentPage(input: ConsentPageInput): string;
export function keyPage(input: KeyPageInput): string;
