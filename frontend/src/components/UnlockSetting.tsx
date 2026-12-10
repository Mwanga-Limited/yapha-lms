import { useState } from 'react';

/** The longest delay the server accepts (a year, in hours). */
export const MAX_UNLOCK_HOURS = 365 * 24;

/** A module's optional opening time: so many hours after the learner enrolled, or a fixed date and time (UTC ISO). */
export type ModuleUnlock = { afterHours: number } | { at: string };

/** "2 days", "36 hours", "1 hour". */
export function describeDelay(hours: number): string {
  if (hours % 24 === 0) { const d = hours / 24; return `${d} ${d === 1 ? 'day' : 'days'}`; }
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** "15 Jan 2027, 09:00" in the viewer's time zone. */
export const formatOpensAt = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** "This module opens 3 days after enrolling" / "This module opens at 15 Jan 2027, 09:00" / null (no set time). */
export function describeModuleUnlock(u: { afterHours?: number; at?: string } | null | undefined): string | null {
  if (u?.at) return `This module opens at ${formatOpensAt(u.at)}`;
  if (u?.afterHours) return `This module opens ${describeDelay(u.afterHours)} after enrolling`;
  return null;
}

export const COMPLETE_PREVIOUS = 'Complete the previous module to open this module';

/** What the editor shows under a module title: its set time, or the completion rule (module 1 has no previous module). */
export const moduleUnlockSummary = (u: { afterHours?: number; at?: string } | null | undefined, first: boolean) =>
  describeModuleUnlock(u) ?? (first ? 'No set unlock time' : COMPLETE_PREVIOUS);

type Unit = 'hours' | 'days';
const split = (h: number | null): { amount: string; unit: Unit } =>
  !h ? { amount: '', unit: 'days' } : h % 24 === 0 ? { amount: String(h / 24), unit: 'days' } : { amount: String(h), unit: 'hours' };

/** What's wrong with a typed delay, or null. */
export function delayProblem(amount: string, unit: Unit): string | null {
  const n = Number(amount);
  if (amount.trim() === '' || !Number.isInteger(n) || n < 1) return `Enter a whole number of ${unit} (1 or more).`;
  if ((unit === 'days' ? n * 24 : n) > MAX_UNLOCK_HOURS) return 'The delay must be under a year.';
  return null;
}

/** A date for <input type="datetime-local">: "2027-01-15T09:00" in the viewer's time zone. */
const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

type Mode = 'none' | 'after' | 'at';
const modeOf = (u: { afterHours?: number; at?: string } | null | undefined): Mode => (u?.at ? 'at' : u?.afterHours ? 'after' : 'none');

/**
 * A module's optional unlock time. Every module also unlocks only once the module before it is complete (automatic, not a
 * choice here). Options: no set time, a set time after enrolling (hours or days), or a set date and time (typed in the
 * viewer's time zone, sent as UTC). Calls onChange only with valid values.
 */
export function ModuleUnlockField({ value, onChange, name }: {
  value: { afterHours?: number; at?: string } | null | undefined; onChange: (u: ModuleUnlock | null) => void; name: string;
}) {
  const [mode, setMode] = useState<Mode>(modeOf(value));
  const [{ amount, unit }, setParts] = useState(() => split(value?.afterHours ?? null));
  const [when, setWhen] = useState(value?.at ? toLocalInput(value.at) : '');
  const delayError = mode === 'after' ? delayProblem(amount, unit) : null;
  const dateError = mode === 'at' && (when === '' || Number.isNaN(new Date(when).getTime())) ? 'Choose a date and time.' : null;
  const emit = (m: Mode, a: string, u: Unit, w: string) => {
    if (m === 'none') return onChange(null);
    if (m === 'after' && !delayProblem(a, u)) return onChange({ afterHours: u === 'days' ? Number(a) * 24 : Number(a) });
    if (m === 'at' && w && !Number.isNaN(new Date(w).getTime())) return onChange({ at: new Date(w).toISOString() });
  };
  const pick = (m: Mode) => {
    const a = m === 'after' && !amount ? '1' : amount;
    setMode(m); setParts({ amount: a, unit }); emit(m, a, unit, when);
  };
  return (
    <fieldset className="unlock-field plain">
      <legend>Unlock time (optional)</legend>
      <label className="radio-row"><input type="radio" name={name} checked={mode === 'none'} onChange={() => pick('none')} /> No set time</label>
      <label className="radio-row"><input type="radio" name={name} checked={mode === 'after'} onChange={() => pick('after')} /> Unlocks after a set time after enrolling</label>
      {mode === 'after' && (
        <div className="unlock-delay">
          <input type="number" aria-label="Unlocks after" min={1} step={1} inputMode="numeric" value={amount} aria-invalid={!!delayError || undefined}
            onChange={(e) => { setParts({ amount: e.target.value, unit }); emit('after', e.target.value, unit, when); }} />
          <select aria-label="Unlocks after unit" value={unit} onChange={(e) => { const u = e.target.value as Unit; setParts({ amount, unit: u }); emit('after', amount, u, when); }}>
            <option value="hours">hours</option>
            <option value="days">days</option>
          </select>
          <span className="muted small">after enrolling</span>
        </div>
      )}
      <label className="radio-row"><input type="radio" name={name} checked={mode === 'at'} onChange={() => pick('at')} /> Unlocks after a set time or date</label>
      {mode === 'at' && (
        <div className="unlock-delay">
          <input type="datetime-local" aria-label="Unlocks on" value={when} aria-invalid={!!dateError || undefined}
            onChange={(e) => { setWhen(e.target.value); emit('at', amount, unit, e.target.value); }} />
          <span className="muted small">your local time</span>
        </div>
      )}
      {(delayError || dateError) && <small className="field-error">{delayError || dateError}</small>}
    </fieldset>
  );
}
