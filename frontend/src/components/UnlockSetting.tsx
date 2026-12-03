import { useState } from 'react';

/** The longest delay the server accepts (a year, in hours). */
export const MAX_UNLOCK_HOURS = 365 * 24;

/** "2 days", "36 hours", "1 hour". */
export function describeDelay(hours: number): string {
  if (hours % 24 === 0) { const d = hours / 24; return `${d} ${d === 1 ? 'day' : 'days'}`; }
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** How a course unlocks, in one sentence, for teachers, Admins and learners. */
export function describeUnlock(afterHours: number | null | undefined): string {
  return afterHours
    ? `The course opens ${describeDelay(afterHours)} after a learner enrols. Then each section opens when the one before it is complete.`
    : 'The course opens as soon as a learner enrols. Each section opens when the one before it is complete.';
}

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

/**
 * Optional time-based unlocking: "as soon as the learner enrols" or "after a delay" of so many hours or days.
 * Calls onChange with the delay in hours (null = no delay) whenever the choice is valid; invalid input is shown, not sent.
 */
export function UnlockDelayField({ value, onChange, disabled }: { value: number | null; onChange: (afterHours: number | null) => void; disabled?: boolean }) {
  const [delayed, setDelayed] = useState(!!value);
  const [{ amount, unit }, setParts] = useState(() => split(value));
  const problem = delayed ? delayProblem(amount, unit) : null;
  const emit = (on: boolean, a: string, u: Unit) => {
    if (!on) return onChange(null);
    if (!delayProblem(a, u)) onChange(u === 'days' ? Number(a) * 24 : Number(a));
  };
  return (
    <fieldset className="unlock-field plain" disabled={disabled}>
      <legend>When the course opens</legend>
      <label className="radio-row">
        <input type="radio" name="unlock-when" checked={!delayed} onChange={() => { setDelayed(false); emit(false, amount, unit); }} />
        As soon as the learner enrols
      </label>
      <label className="radio-row">
        <input type="radio" name="unlock-when" checked={delayed} onChange={() => {
          const a = amount || '2';
          setDelayed(true); setParts({ amount: a, unit }); emit(true, a, unit);
        }} />
        After a delay
      </label>
      {delayed && (
        <div className="unlock-delay">
          <input type="number" aria-label="Delay" min={1} step={1} inputMode="numeric" value={amount} aria-invalid={!!problem || undefined}
            onChange={(e) => { setParts({ amount: e.target.value, unit }); emit(true, e.target.value, unit); }} />
          <select aria-label="Delay unit" value={unit} onChange={(e) => { const u = e.target.value as Unit; setParts({ amount, unit: u }); emit(true, amount, u); }}>
            <option value="hours">hours</option>
            <option value="days">days</option>
          </select>
          <span className="muted small">after enrolling</span>
        </div>
      )}
      {problem && <small className="field-error">{problem}</small>}
    </fieldset>
  );
}

// ------------------------------------------------------------- one lesson's or quiz's own unlock time

/** "15 Dec 2026, 09:00" in the viewer's time zone. */
export const formatOpensAt = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** "Opens 3 days after enrolling" / "Opens 15 Dec 2026, 09:00" / null (opens with its section). */
export function describeItemUnlock(u: { afterHours?: number; at?: string } | null | undefined): string | null {
  if (u?.at) return `Opens ${formatOpensAt(u.at)}`;
  if (u?.afterHours) return `Opens ${describeDelay(u.afterHours)} after enrolling`;
  return null;
}

/** A date for <input type="datetime-local">: "2026-12-15T09:00" in the viewer's time zone. */
const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

type ItemMode = 'none' | 'after' | 'at';
const modeOf = (u: { afterHours?: number; at?: string } | null | undefined): ItemMode => (u?.at ? 'at' : u?.afterHours ? 'after' : 'none');

/**
 * Optional unlock time for one lesson or quiz: none (opens with its section), so many hours or days after enrolling, or a fixed
 * date and time (typed in the viewer's time zone, sent as UTC). Calls onChange only with valid values; problems are shown.
 */
export function ItemUnlockField({ value, onChange, name }: {
  value: { afterHours?: number; at?: string } | null | undefined; onChange: (u: { afterHours: number } | { at: string } | null) => void; name: string;
}) {
  const [mode, setMode] = useState<ItemMode>(modeOf(value));
  const [{ amount, unit }, setParts] = useState(() => split(value?.afterHours ?? null));
  const [when, setWhen] = useState(value?.at ? toLocalInput(value.at) : '');
  const delayError = mode === 'after' ? delayProblem(amount, unit) : null;
  const dateError = mode === 'at' && (when === '' || Number.isNaN(new Date(when).getTime())) ? 'Choose a date and time.' : null;
  const emit = (m: ItemMode, a: string, u: Unit, w: string) => {
    if (m === 'none') return onChange(null);
    if (m === 'after' && !delayProblem(a, u)) return onChange({ afterHours: u === 'days' ? Number(a) * 24 : Number(a) });
    if (m === 'at' && w && !Number.isNaN(new Date(w).getTime())) return onChange({ at: new Date(w).toISOString() });
  };
  const pick = (m: ItemMode) => {
    const a = m === 'after' && !amount ? '1' : amount;
    setMode(m); setParts({ amount: a, unit }); emit(m, a, unit, when);
  };
  return (
    <fieldset className="unlock-field plain item-unlock">
      <legend>When this opens</legend>
      <label className="radio-row"><input type="radio" name={name} checked={mode === 'none'} onChange={() => pick('none')} /> With its section</label>
      <label className="radio-row"><input type="radio" name={name} checked={mode === 'after'} onChange={() => pick('after')} /> A set time after enrolling</label>
      {mode === 'after' && (
        <div className="unlock-delay">
          <input type="number" aria-label="Opens after" min={1} step={1} inputMode="numeric" value={amount} aria-invalid={!!delayError || undefined}
            onChange={(e) => { setParts({ amount: e.target.value, unit }); emit('after', e.target.value, unit, when); }} />
          <select aria-label="Opens after unit" value={unit} onChange={(e) => { const u = e.target.value as Unit; setParts({ amount, unit: u }); emit('after', amount, u, when); }}>
            <option value="hours">hours</option>
            <option value="days">days</option>
          </select>
          <span className="muted small">after enrolling</span>
        </div>
      )}
      <label className="radio-row"><input type="radio" name={name} checked={mode === 'at'} onChange={() => pick('at')} /> On a date and time</label>
      {mode === 'at' && (
        <div className="unlock-delay">
          <input type="datetime-local" aria-label="Opens on" value={when} aria-invalid={!!dateError || undefined}
            onChange={(e) => { setWhen(e.target.value); emit('at', amount, unit, e.target.value); }} />
          <span className="muted small">your local time</span>
        </div>
      )}
      {(delayError || dateError) && <small className="field-error">{delayError || dateError}</small>}
    </fieldset>
  );
}
