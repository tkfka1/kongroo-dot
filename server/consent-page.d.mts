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
