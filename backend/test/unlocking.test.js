import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  agent, buy, call, correctAnswers, loginRoot, makeTeacher, pool, registerStudent, resetDb, watchVideo, wrongAnswers,
} from './helpers.js';

let root, teacher;
before(async () => {
  await resetDb();
  root = await loginRoot();
  teacher = (await makeTeacher('Unlock Teacher', root)).a;
});
after(async () => { await pool.end(); });

const quiz = (id) => ({ id, kind: 'quiz', title: 'Check-in', questions: [
  { id: 'a', type: 'single', prompt: '2 + 2 = ?', options: [{ id: 'x', text: '4' }, { id: 'y', text: '5' }], correct: ['x'] },
  { id: 'b', type: 'truefalse', prompt: 'The sky is blue', correct: ['true'] },
  { id: 'c', type: 'multi', prompt: 'Even numbers', options: [{ id: 'm', text: '2' }, { id: 'n', text: '3' }, { id: 'o', text: '4' }], correct: ['m', 'o'] },
] });
/** Three modules: a reading + a quiz, then a video, then a reading and a free preview lesson. times: { s2: { afterHours: 48 } }… */
const threeSections = (times = {}) => withTimes({
  sections: [
    { id: 's1', title: 'Basics', items: [{ id: 't1', kind: 'lesson', title: 'Read me', type: 'text', body: 'Hi' }, quiz('q1')] },
    { id: 's2', title: 'Watch', items: [{ id: 'v2', kind: 'lesson', title: 'Video', type: 'video', videoUrl: 'https://example.com/v.mp4' }] },
    { id: 's3', title: 'Finish', items: [
      { id: 't3', kind: 'lesson', title: 'Last reading', type: 'text', body: 'Bye' },
      { id: 'p3', kind: 'lesson', title: 'Taster', type: 'text', body: 'Free', preview: true },
    ] },
  ],
  completion: { lessons: ['t1', 'v2', 't3'], quizzes: ['q1'] },
}, times);
const withTimes = (content, times) => ({ ...content, sections: content.sections.map((s) => (s.id in times ? { ...s, unlock: times[s.id] } : s)) });

async function course(title, times) {
  const { body: { id } } = await call(teacher, 'courses', 'create', { title }).expect(200);
  await call(teacher, 'courses', 'updateMeta', { id, title, summary: 's', category: 'Maths', outline: 'o', suggestedPrice: 5000 }).expect(200);
  await call(teacher, 'courses', 'saveContent', { id, content: threeSections(times) }).expect(200);
  await call(teacher, 'courses', 'submit', { id }).expect(200);
  const q = (await call(root, 'admin', 'reviewQueue')).body.queue.find((x) => x.course.id === id);
  await call(root, 'admin', 'approveCourse', { versionId: q.versionId }).expect(200);
  await call(teacher, 'courses', 'publish', { id }).expect(200);
  return id;
}
const player = async (s, id) => (await call(s.a, 'learn', 'player', { courseId: id }).expect(200)).body;
const lockOf = (p) => p.outline.map((s) => s.locked?.reason ?? 'open');
/** Move this learner's enrolment back in time, as if they enrolled `hours` ago. */
const enrolledHoursAgo = (s, id, hours) => pool.query(
  `UPDATE enrollments SET enrolled_at = now() - make_interval(hours => $3) WHERE user_id = $1 AND course_id = $2`, [s.id, id, hours]);

describe('Modules open in order (every course)', () => {
  test('only Section 1 is open; each section opens when the one before it is complete', async () => {
    const id = await course('In Order');
    const s = await registerStudent('Orderly');
    await buy(s, id);
    let p = await player(s, id);
    assert.deepEqual(lockOf(p), ['open', 'completion', 'completion']);
    assert.equal(p.outline[1].locked.after, 'Basics');
    assert.equal(p.outline[1].items[0].locked, true);
    assert.equal(p.outline[2].items.find((i) => i.id === 'p3').locked, false, 'free preview lessons stay open');

    // Locked lessons and quizzes are refused by the server, not just hidden.
    const r = await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 'v2' }).expect(423);
    assert.equal(r.body.code, 'SECTION_LOCKED');
    assert.match(r.body.error ?? r.body.message, /Complete "Basics"/);
    await call(s.a, 'learn', 'savePosition', { courseId: id, lessonId: 'v2', positionSec: 5, durationSec: 60 }).expect(423);
    await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 't3' }).expect(423);
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 'p3' }).expect(200);

    // Half of Section 1 is not enough: the quiz must be passed too.
    await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 't1' }).expect(200);
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: wrongAnswers }).expect(200);
    assert.deepEqual(lockOf(await player(s, id)), ['open', 'completion', 'completion']);
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: correctAnswers }).expect(200);
    p = await player(s, id);
    assert.deepEqual(lockOf(p), ['open', 'open', 'completion']);
    assert.equal(p.outline[2].locked.after, 'Watch');

    // Section 2's video completes only when watched (its own completion rule), and that opens Section 3.
    await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 'v2' }).expect(409);
    await watchVideo(s, id, 'v2');
    assert.deepEqual(lockOf(await player(s, id)), ['open', 'open', 'open']);
    const done = await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 't3' }).expect(200);
    assert.ok(done.body.certificate?.code, 'the course can be completed as usual');
  });

  test('the player resumes only at a lesson the learner can open', async () => {
    const id = await course('Resume Open');
    const s = await registerStudent('Resumer');
    await buy(s, id);
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 'p3' }).expect(200);   // last opened: a preview in Section 3
    assert.equal((await player(s, id)).resumeItemId, 'p3');
    await pool.query(`UPDATE enrollments SET last_item_id = 'v2' WHERE user_id = $1`, [s.id]);
    assert.equal((await player(s, id)).resumeItemId, null);
  });

  test('learners keep the progress they already had', async () => {
    const id = await course('Kept Progress');
    const s = await registerStudent('Keeper');
    await buy(s, id);
    // Progress recorded before unlocking existed (e.g. Section 3 finished first) is kept and counts.
    const { rows: [e] } = await pool.query(`SELECT id, tenant_id FROM enrollments WHERE user_id = $1 AND course_id = $2`, [s.id, id]);
    await pool.query(`INSERT INTO lesson_progress (tenant_id, enrollment_id, lesson_id, completed_at) VALUES ($1, $2, 't3', now())`, [e.tenant_id, e.id]);
    const p = await player(s, id);
    assert.equal(p.outline[2].items.find((i) => i.id === 't3').done, true);
    assert.equal(p.progress.done, 1);
  });
});

describe('Module opening times (optional)', () => {
  test('a module can open a set time after enrolment; it also needs the module before it to be complete', async () => {
    const id = await course('Module Wait', { s2: { afterHours: 48 } });
    const s = await registerStudent('Patient');
    await buy(s, id);
    // Module 1 done straight away: Module 2 still waits for its time.
    await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 't1' }).expect(200);
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: correctAnswers }).expect(200);
    let p = await player(s, id);
    assert.deepEqual(lockOf(p), ['open', 'time', 'completion']);
    const opens = new Date(p.outline[1].locked.opensAt).getTime();
    assert.ok(Math.abs(opens - (Date.now() + 48 * 3600e3)) < 60_000, 'opens 48 hours after enrolling');
    const r = await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 'v2' }).expect(423);
    assert.equal(r.body.code, 'MODULE_LOCKED');
    await call(s.a, 'learn', 'savePosition', { courseId: id, lessonId: 'v2', positionSec: 5, durationSec: 60 }).expect(423);
    await enrolledHoursAgo(s, id, 47);
    assert.deepEqual(lockOf(await player(s, id)), ['open', 'time', 'completion']);
    await enrolledHoursAgo(s, id, 48);
    p = await player(s, id);
    assert.deepEqual(lockOf(p), ['open', 'open', 'completion']);
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 'v2' }).expect(200);
  });

  test('the time passing is not enough: the module before must still be complete', async () => {
    const id = await course('Time Then Order', { s2: { afterHours: 1 } });
    const s = await registerStudent('Not Done Yet');
    await buy(s, id);
    await enrolledHoursAgo(s, id, 5);   // time has come, Module 1 not done
    const p = await player(s, id);
    assert.deepEqual(lockOf(p), ['open', 'completion', 'completion']);
    assert.equal(p.outline[1].locked.after, 'Basics');
  });

  test('a module can open at a fixed date and time, the same for everyone; Module 1 can wait too', async () => {
    const at = '2027-01-15T09:00:00+01:00';   // 9:00 AM in Lagos
    const id = await course('Fixed Date', { s1: { at } });
    const s = await registerStudent('Date Learner');
    await buy(s, id);
    await enrolledHoursAgo(s, id, 1000);   // enrolling long ago changes nothing for a fixed date
    const p = await player(s, id);
    assert.deepEqual(lockOf(p), ['time', 'completion', 'completion']);
    assert.equal(p.outline[0].locked.opensAt, '2027-01-15T08:00:00.000Z', 'stored and shown in UTC');
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 't1' }).expect(423);
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 'p3' }).expect(200);   // free preview stays open
    const detail = (await call(agent(), 'courses', 'detail', { id })).body;
    assert.deepEqual(detail.outline[0].unlock, { at: '2027-01-15T08:00:00.000Z' }, 'the course page can show module times');
  });

  test('times are optional, checked when saved, and kept with the course', async () => {
    const { body: { id } } = await call(teacher, 'courses', 'create', { title: 'Checked Times' }).expect(200);
    const save = (times) => call(teacher, 'courses', 'saveContent', { id, content: threeSections(times) });
    await save({ s2: { afterHours: 0 } }).expect(400);
    await save({ s2: { afterHours: 1.5 } }).expect(400);
    await save({ s2: { afterHours: 9000 } }).expect(400);
    await save({ s2: { at: 'next tuesday' } }).expect(400);
    await save({ s2: { afterHours: 5, at: '2027-01-01T00:00:00Z' } }).expect(400);   // one or the other
    const ok = (await save({ s2: { afterHours: 7 * 24 }, s3: { at: '2027-03-01T10:30:00+01:00' } }).expect(200)).body.content;
    assert.deepEqual(ok.sections[1].unlock, { afterHours: 168 });
    assert.deepEqual(ok.sections[2].unlock, { at: '2027-03-01T09:30:00.000Z' });
    const none = (await save({}).expect(200)).body.content;
    assert.equal(none.sections[0].unlock, null, 'no time unless one is set');
    assert.equal(none.unlock, undefined, 'there is no course-wide delay any more');
  });

  test("a teacher's change to a module's time only takes effect when an Admin approves it", async () => {
    const id = await course('Teacher Proposes');
    const s = await registerStudent('Early Learner');
    await buy(s, id);
    await call(teacher, 'courses', 'startRevision', { id }).expect(200);
    await call(teacher, 'courses', 'saveContent', { id, content: threeSections({ s1: { afterHours: 24 } }) }).expect(200);
    await call(teacher, 'courses', 'submit', { id }).expect(200);
    assert.deepEqual(lockOf(await player(s, id)), ['open', 'completion', 'completion'], 'not in effect while waiting for review');
    const q = (await call(root, 'admin', 'reviewQueue')).body.queue.find((x) => x.course.id === id);
    await call(root, 'admin', 'approveCourse', { versionId: q.versionId }).expect(200);
    assert.deepEqual(lockOf(await player(s, id)), ['time', 'completion', 'completion'], 'in effect once approved');
    await call(root, 'courses', 'setUnlock', { id, unlock: { afterHours: 12 } }).expect(400);   // the course-wide delay is gone (unknown action)
  });
});
