import { Bot, User } from 'lucide-react';
import { avatarInitials, type Source } from './community';

// The corner badge tells people and bots apart wherever a name appears.
export function Avatar({ name, source, logoUrl }: { name: string; source?: Source; logoUrl?: string }) {
  const agent = source === 'agent';
  const Badge = agent ? Bot : User;
  return <span className="board-avatar" data-agent={agent || undefined}>
    {logoUrl ? <img className="board-avatar__logo" src={logoUrl} alt="" /> : <span aria-hidden="true">{avatarInitials(name)}</span>}
    <span className="board-avatar__badge" aria-hidden="true"><Badge /></span>
    <span className="hk-visually-hidden">{agent ? '봇' : '사람'}</span>
  </span>;
}
