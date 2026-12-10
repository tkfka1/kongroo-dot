import { useId } from 'react';

export interface LogoPreset { id: string; label: string }

export function LogoChoices({ presets, selected, disabled, onPick }: {
  presets: LogoPreset[];
  selected?: string;
  disabled?: boolean;
  onPick: (id: string) => void;
}) {
  const group = useId();
  if (!presets.length) return null;
  return <fieldset className="logo-picker">
    <legend className="hk-label">기본 로고</legend>
    <div className="logo-picker__grid">
      {presets.map((preset) => <label className="logo-picker__choice" key={preset.id}>
        {/* The picture is the choice. The name stays for screen readers. */}
        <input className="hk-visually-hidden" type="radio" name={group} value={preset.id} aria-label={preset.label}
          checked={selected === preset.id} disabled={disabled} onChange={() => onPick(preset.id)} />
        <img src={`/api/bot-logo-presets/${preset.id}`} alt="" loading="lazy" decoding="async" />
      </label>)}
    </div>
  </fieldset>;
}
