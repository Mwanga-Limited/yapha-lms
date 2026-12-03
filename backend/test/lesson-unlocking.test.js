import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { agent, buy, call, correctAnswers, loginRoot, makeTeacher, pool, registerStudent, resetDb } from './helpers.js';

let root, teacher;
before(async () => {
  await resetDb();
  root = await loginRoot();
  teacher = (await makeTeacher('Timed Teacher', root)).a;
});
after(async () => { await pool.end(); });

const quiz = (id, unlock) => ({ id, kind: 'quiz', title: 'Check-in', ...(unlock !== undefined ? { unlock } : {}), questions: [
  { id: 'a', type: 'single', prompt: '2 + 2 = ?', options: [{ id: 'x', text: '4' }, { id: 'y', text: '5' }], correct: ['x'] },
  { id: 'b', type: 'truefalse', prompt: 'The sky is blue', correct: ['true'] },
  { id: 'c', type: 'multi', prompt: 'Even numbers', options: [{ id: 'm', text: '2' }, { id: 'n', text: '3' }, { id: 'o', text: '4' }], correct: ['m', 'o'] },
] });
const text = (id, title, unlock) => ({ id, kind: 'lesson', title, type: 'text', body: 'Hi', ...(unlock !== undefined ? { unlock } : {}) });
const hoursFromNow = (h) => new Date(Date.now() + h * 3600e3).toISOString();

/** Section 1: an open reading, a reading that opens 72 hours after enrolment, a quiz with a fixed date. Section 2: one reading. */
const timed = ({ t2 = { afterHours: 72 }, q1 = { at: hoursFromNow(24 * 10) }, delay = null } = {}) => ({
  sections: [
    { id: 's1', title: 'Week one', items: [text('t1', 'Start here'), text('t2', 'Day three', t2), quiz('q1', q1)] },
    { id: 's2', title: 'Week two', items: [text('t3', 'Next week')] },
  ],
  completion: { lessons: ['t1', 't2', 't3'], quizzes: ['q1'] },
  unlock: { afterHours: delay },
});

async function course(title, content) {
  const { body: { id } } = await call(teacher, 'courses', 'create', { title }).expect(200);
  await call(teacher, 'courses', 'updateMeta', { id, title, summary: 's', category: 'Maths', outline: 'o', suggestedPrice: 5000 }).expect(200);
  await call(teacher, 'courses', 'saveContent', { id, content }).expect(200);
  await call(teacher, 'courses', 'submit', { id }).expect(200);
  const q = (await call(root, 'admin', 'reviewQueue')).body.queue.find((x) => x.course.id === id);
  await call(root, 'admin', 'approveCourse', { versionId: q.versionId }).expect(200);
  await call(teacher, 'courses', 'publish', { id }).expect(200);
  return id;
}
const player = async (s, id) => (await call(s.a, 'learn', 'player', { courseId: id }).expect(200)).body;
const item = (p, id) => p.outline.flatMap((s) => s.items).find((i) => i.id === id);
const enrolledHoursAgo = (s, id, hours) => pool.query(
  `UPDATE enrollments SET enrolled_at = now() - make_interval(hours => $3) WHERE user_id = $1 AND course_id = $2`, [s.id, id, hours]);
/** Move a published course's fixed item time (as if the date has come or not), straight in its live version. */
const setLiveItemAt = (id, itemId, at) => pool.query(
  `UPDATE course_versions v SET content = jsonb_set(content, $2::text[], to_jsonb($3::text))
     FROM courses c WHERE c.id = $1 AND v.id = c.live_version_id`,
  [id, `{sections,0,items,${itemId === 't2' ? 1 : 2},unlock,at}`, at]);

describe('Lesson and quiz unlock times (optional)', () => {
  test('a lesson can open a set time after enrolment; the rest of its section stays open', async () => {
    const id = await course('After Enrolment', timed());
    const s = await registerStudent('Timed Learner');
    await buy(s, id);
    let p = await player(s, id);
    assert.equal(item(p, 't1').locked, false);
    assert.equal(item(p, 't2').locked, true);
    const opens = new Date(item(p, 't2').opensAt).getTime();
    assert.ok(Math.abs(opens - (Date.now() + 72 * 3600e3)) < 60_000, 'opens 72 hours after enrolling');
    assert.equal(p.outline[0].locked, null, 'the section itself is open');
    const r = await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 't2' }).expect(423);
    assert.equal(r.body.code, 'ITEM_LOCKED');
    await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 't2' }).expect(423);
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 't1' }).expect(200);

    await enrolledHoursAgo(s, id, 71);
    assert.equal(item(await player(s, id), 't2').locked, true);
    await enrolledHoursAgo(s, id, 72);
    p = await player(s, id);
    assert.equal(item(p, 't2').locked, false);
    assert.equal(item(p, 't2').opensAt, null);
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 't2' }).expect(200);
  });

  test('a quiz can open at a fixed date and time, the same moment for everyone', async () => {
    const at = '2027-01-15T09:00:00+01:00';   // 9:00 AM in Lagos
    const id = await course('Fixed Date', timed({ q1: { at } }));
    const s = await registerStudent('Date Learner');
    await buy(s, id);
    await enrolledHoursAgo(s, id, 1000);   // enrolling long ago changes nothing for a fixed date
    let p = await player(s, id);
    assert.equal(item(p, 'q1').locked, true);
    assert.equal(item(p, 'q1').opensAt, '2027-01-15T08:00:00.000Z', 'stored and shown in UTC');
    await call(s.a, 'learn', 'quiz', { courseId: id, quizId: 'q1' }).expect(423);
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: correctAnswers }).expect(423);

    await setLiveItemAt(id, 'q1', hoursFromNow(-1));   // the date has come
    p = await player(s, id);
    assert.equal(item(p, 'q1').locked, false);
    await call(s.a, 'learn', 'quiz', { courseId: id, quizId: 'q1' }).expect(200);
  });

  test('a section is complete only when every item in it is: the next section waits for items that open later', async () => {
    const id = await course('Waits For All', timed());
    const s = await registerStudent('Completer');
    await buy(s, id);
    await setLiveItemAt(id, 'q1', hoursFromNow(-1));
    await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 't1' }).expect(200);
    await call(s.a, 'learn', 'submitQuiz', { courseId: id, quizId: 'q1', answers: correctAnswers }).expect(200);
    let p = await player(s, id);
    assert.equal(p.outline[1].locked?.reason, 'completion', 'Day three (not open yet) still has to be done');
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 't3' }).expect(423);

    await enrolledHoursAgo(s, id, 72);
    await call(s.a, 'learn', 'completeLesson', { courseId: id, lessonId: 't2' }).expect(200);
    p = await player(s, id);
    assert.equal(p.outline[1].locked, null);
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 't3' }).expect(200);
  });

  test('item times work together with the course delay: an item opens only when both allow it', async () => {
    const id = await course('Delay And Times', timed({ delay: 48, t2: { afterHours: 24 } }));
    const s = await registerStudent('Both Rules');
    await buy(s, id);
    await enrolledHoursAgo(s, id, 30);   // item time passed, course delay not
    let p = await player(s, id);
    assert.equal(p.outline[0].locked?.reason, 'time');
    assert.equal(item(p, 't2').locked, true);
    await call(s.a, 'learn', 'lesson', { courseId: id, lessonId: 't2' }).expect(423);
    await enrolledHoursAgo(s, id, 48);
    p = await player(s, id);
    assert.equal(item(p, 't2').locked, false);
    assert.equal(item(p, 't1').locked, false);
  });

  test('times are optional, checked when saved, and kept with the course', async () => {
    const { body: { id } } = await call(teacher, 'courses', 'create', { title: 'Checked Times' }).expect(200);
    const save = (content) => call(teacher, 'courses', 'saveContent', { id, content });
    await save(timed({ t2: { afterHours: 0 } })).expect(400);
    await save(timed({ t2: { afterHours: 2.5 } })).expect(400);
    await save(timed({ t2: { at: 'next tuesday' } })).expect(400);
    await save(timed({ t2: { afterHours: 5, at: hoursFromNow(5) } })).expect(400);   // one or the other
    const ok = (await save(timed({ t2: { afterHours: 96 }, q1: { at: '2027-03-01T10:30:00+01:00' } })).expect(200)).body.content;
    assert.deepEqual(ok.sections[0].items[1].unlock, { afterHours: 96 });
    assert.deepEqual(ok.sections[0].items[2].unlock, { at: '2027-03-01T09:30:00.000Z' });
    const none = (await save(timed({ t2: null, q1: null })).expect(200)).body.content;
    assert.equal(none.sections[0].items[0].unlock, null, 'no time unless one is set');
    assert.equal(none.sections[0].items[1].unlock, null);
  });

  test("a teacher's new item time only takes effect when an Admin approves it", async () => {
    const id = await course('Approve Times', timed({ t2: null, q1: null }));
    const s = await registerStudent('Before Approval');
    await buy(s, id);
    await call(teacher, 'courses', 'startRevision', { id }).expect(200);
    await call(teacher, 'courses', 'saveContent', { id, content: timed({ t2: { afterHours: 100 }, q1: null }) }).expect(200);
    await call(teacher, 'courses', 'submit', { id }).expect(200);
    assert.equal(item(await player(s, id), 't2').locked, false, 'not in effect while waiting for review');
    const q = (await call(root, 'admin', 'reviewQueue')).body.queue.find((x) => x.course.id === id);
    await call(root, 'admin', 'approveCourse', { versionId: q.versionId }).expect(200);
    assert.equal(item(await player(s, id), 't2').locked, true, 'in effect once approved');
    assert.equal((await call(agent(), 'courses', 'detail', { id })).body.course.id, id);
  });
});
