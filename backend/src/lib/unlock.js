// Module unlocking: when an enrolled learner can open each module (section) of a course.
//
// In order (every course): Module 1 is open; each later module opens when every lesson in the module before it is complete
// (under its own completion rules, e.g. a video must be watched) and every quiz in it is passed.
//
// Opening time (optional, per module): a module can also wait for a time, either a number of hours after the learner enrolled
// ({ afterHours: 72 }) or a fixed date and time ({ at: '2027-01-15T08:00:00.000Z' }). A module with a time opens only when
// both are met: the module before it is complete AND its time has come. Module 1 can have a time too.
// The time lives on the section in the course content (section.unlock), so a teacher's change goes through review with the
// rest of the course and only takes effect when an Admin approves it.
//
// Free preview lessons are always open: anyone can open them from the course page anyway.
import { z } from 'zod';
import { fail } from './errors.js';

export const MAX_UNLOCK_HOURS = 365 * 24;

/** A module's opening time: null (no time), { afterHours } or { at } (stored as a UTC ISO date-time). */
export const moduleUnlockSchema = z.union([
  z.object({ afterHours: z.number().int('Use whole hours').min(1, 'The delay must be at least 1 hour').max(MAX_UNLOCK_HOURS, 'The delay must be under a year') }).strict(),
  z.object({ at: z.string().datetime({ offset: true, message: 'Use a date and time, e.g. 2027-01-15T09:00+01:00' }) }).strict(),
]).nullable().default(null)
  .transform((u) => (u && 'at' in u ? { at: new Date(u.at).toISOString() } : u));

/** When a module opens for this learner by its own time (null = it has none). */
export function moduleOpensAt(section, enrollment) {
  const u = section?.unlock;
  if (u?.at) return new Date(u.at);
  if (Number.isInteger(u?.afterHours) && u.afterHours > 0) return new Date(new Date(enrollment.enrolled_at).getTime() + u.afterHours * 3600 * 1000);
  return null;
}

const sectionDone = (section, st) => section.items.every((it) => (it.kind === 'lesson' ? st.completed.has(it.id) : st.passed.has(it.id)));

/**
 * For each module, whether this learner can open it now:
 * { open: true } | { open: false, reason: 'completion', after: '<previous module title>' } | { open: false, reason: 'time', opensAt }.
 * The previous module comes first: while it isn't complete, that's the reason shown (its own time may still be ahead too).
 * st = learnerState(...) (completed lessons, passed quizzes).
 */
export function sectionAccess(content, enrollment, st, now = new Date()) {
  let previousOpenAndDone = true;
  let previous = null;
  return (content?.sections ?? []).map((s, i) => {
    let access;
    if (i > 0 && !previousOpenAndDone) access = { open: false, reason: 'completion', after: previous.title || `Module ${i}` };
    else {
      const at = moduleOpensAt(s, enrollment);
      access = at && now < at ? { open: false, reason: 'time', opensAt: at.toISOString() } : { open: true };
    }
    previousOpenAndDone = access.open && sectionDone(s, st);
    previous = s;
    return access;
  });
}

/** Refuse to open a lesson or quiz in a module that is still locked for this learner (the player shows why). */
export function requireUnlocked(content, enrollment, st, itemId) {
  const sections = content?.sections ?? [];
  const i = sections.findIndex((s) => s.items.some((it) => it.id === itemId));
  if (i < 0) return;
  const item = sections[i].items.find((it) => it.id === itemId);
  if (item.kind === 'lesson' && item.preview) return;
  const access = sectionAccess(content, enrollment, st)[i];
  if (access.open) return;
  if (access.reason === 'time') fail(423, `This module opens on ${new Date(access.opensAt).toUTCString()}`, { code: 'MODULE_LOCKED', opensAt: access.opensAt });
  fail(423, `Complete "${access.after}" to unlock this module`, { code: 'SECTION_LOCKED', after: access.after });
}
