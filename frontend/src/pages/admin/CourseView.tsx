import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../api';
import { ContentPreview } from '../../components/ContentPreview';
import { Learners } from '../../components/Learners';
import { Alert, Button, ErrorState, Field, Loading, ReasonModal, StatusBadge, Tabs, TextArea, fmtDateTime, levelLabel, useAction, useDocumentTitle, useLoad, useToast } from '../../ui';
import { CourseActions, type CourseDetails, type CourseGet } from '../teacher/CourseEditor';
import { AdminNav } from './Dashboard';
import { UnlockDelayField, describeUnlock } from '../../components/UnlockSetting';
import { formatMoney, fromMinor, MIN_PRICE, formatMoney, fromMinor, priceInput, priceProblem } from '../../money';
import type { CourseMeta } from '../../api';

/** The Admin sets what learners pay (empty = free), before or after publishing. Learners who already have access keep it. */
function PriceEditor({ c, reload }: { c: CourseMeta; reload: () => Promise<void> }) {
  const [price, setPrice] = useState(c.price > 0 ? String(fromMinor(c.price)) : '');
  const { busy, run } = useAction();
  const problem = priceProblem(price, c.currency);
  const changed = priceInput(price) !== fromMinor(c.price);
  return (
    <section className="panel price-panel" data-testid="price-editor">
      <h2>Price</h2>
      <p className="muted small">
        {c.price > 0 ? <>Learners pay <strong>{formatMoney(c.price, c.currency)}</strong>.</> : <>This course is <strong>free</strong>.</>}
        {' '}The teacher suggested {c.suggestedPrice > 0 ? formatMoney(c.suggestedPrice, c.currency) : 'no price'}.
        {' '}Leave the price empty for a free course; a price must be at least {formatMoney(MIN_PRICE * 100, c.currency)}. Changing it doesn't affect learners who already have access.
      </p>
      <form className="row-gap" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api('courses', 'setPrice', { id: c.id, price: priceInput(price) }); await reload(); }, 'Price saved'); }}>
        <Field label={`Price (${c.currency}, optional)`} type="number" min={0} max={10000000} step="0.01" inputMode="decimal" placeholder="Free"
          value={price} onChange={(e) => setPrice(e.target.value)} error={problem ?? undefined} />
        <Button type="submit" busy={busy} disabled={!changed || !!problem}>Save price</Button>
      </form>
    </section>
  );
}

/**
 * The Admin sets the course's time-based unlocking directly: it applies to the live course at once (and to any revision).
 * Sections always open in order. A teacher's proposed change instead waits for approval with the rest of the course.
 */
function UnlockEditor({ g, reload }: { g: CourseGet; reload: () => Promise<void> }) {
  const current = (g.live ?? g.draft)?.content.unlock?.afterHours ?? null;
  const proposed = g.live && g.draft ? g.draft.content.unlock?.afterHours ?? null : current;
  const [afterHours, setAfterHours] = useState<number | null>(current);
  const { busy, run } = useAction();
  return (
    <section className="panel price-panel" data-testid="unlock-editor">
      <h2>Unlocking</h2>
      <p className="muted small">{describeUnlock(current)} A change here applies straight away.</p>
      {proposed !== current && (
        <Alert tone="info">The teacher's revision changes this to: {describeUnlock(proposed)} It takes effect if you approve the revision.</Alert>
      )}
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api('courses', 'setUnlock', { id: g.course.id, unlock: { afterHours } }); await reload(); }, 'Unlocking saved'); }}>
        <UnlockDelayField value={current} onChange={setAfterHours} />
        <div><Button type="submit" busy={busy} disabled={afterHours === current}>Save unlocking</Button></div>
      </form>
    </section>
  );
}

const DETAIL_LABELS: [keyof CourseDetails, string][] = [
  ['title', 'Title'], ['summary', 'Summary'], ['category', 'Category'], ['level', 'Level'], ['language', 'Language'],
  ['outline', 'Outline'], ['description', 'Description'], ['thumbnailFileId', 'Thumbnail'],
];

/** A revision's changes to the course details, next to the live ones, so the Admin sees exactly what they approve. */
function DetailChanges({ live, proposed }: { live: CourseMeta; proposed: CourseDetails }) {
  const rows = DETAIL_LABELS.filter(([k]) => (live[k] ?? '') !== (proposed[k] ?? ''));
  if (!rows.length) return null;
  const show = (k: keyof CourseDetails, v: CourseDetails) => (k === 'thumbnailFileId' ? (v.thumbnailUrl ? <img src={v.thumbnailUrl} alt="" className="thumb-sm" /> : 'None') : String(v[k] ?? '') || '—');
  return (
    <div className="detail-changes" data-testid="detail-changes">
      <h3>Changed details</h3>
      <table className="table">
        <thead><tr><th>Field</th><th>Live now</th><th>After approval</th></tr></thead>
        <tbody>{rows.map(([k, label]) => <tr key={k}><td>{label}</td><td className="muted">{show(k, live)}</td><td><strong>{show(k, proposed)}</strong></td></tr>)}</tbody>
      </table>
    </div>
  );
}

export function AdminCourse() {
  const { id = '' } = useParams();
  const { data, error, loading, reload } = useLoad(() => api<CourseGet>('courses', 'get', { id }), [id]);
  const [tab, setTab] = useState<'content' | 'learners' | 'history'>('content');
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [approvePrice, setApprovePrice] = useState<string | null>(null);
  const { busy, run } = useAction();
  const toast = useToast();
  useDocumentTitle(data?.course.title ?? 'Course');

  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} />;
  if (!data) return null;
  const g = data;
  const c = g.course;
  const inReview = g.draft?.status === 'in_review';
  const newInReview = inReview && !g.live;
  const priceOnApproval = approvePrice ?? (c.suggestedPrice > 0 ? String(fromMinor(c.suggestedPrice)) : '');
  const approvalPriceProblem = priceProblem(priceOnApproval, c.currency);
  const shown = inReview || (!g.live && g.draft) ? g.draft!.content : g.live?.content;

  return (
    <>
      <AdminNav />
      <div className="page-head editor-head">
        <div>
          <Link to={inReview ? '/admin/reviews' : '/admin/courses'} className="small">{inReview ? 'Course reviews' : 'All courses'}</Link>
          <h1>{c.title}</h1>
          <div className="row-gap"><StatusBadge status={c.status} />{g.draft && g.live && <span className="badge badge-in_review">Revision {g.draft.versionNo}: {g.draft.status.replace('_', ' ')}</span>}
            <span className="muted small">by {g.teacher.name} ({g.teacher.email}) · {g.enrollments} enrolled</span></div>
        </div>
        <div className="row-gap">
          {c.status !== 'archived' && !inReview && <Link className="btn btn-secondary" to={`/teach/courses/${c.id}`}>Edit course</Link>}
          <CourseActions g={g} reload={reload} />
        </div>
      </div>

      {inReview && (
        <section className="decision">
          <div>
            <h2>{g.live ? `Revision ${g.draft!.versionNo} of a live course` : 'New course'} submitted {fmtDateTime(g.draft!.submittedAt)}</h2>
            <p className="muted">{g.live ? 'Items marked New or Changed differ from the live version. If you approve, this version replaces it for every learner.' : 'If you approve, the teacher can publish it to the catalog.'}</p>
            {g.problems.length > 0 && <Alert tone="warn" title="Automatic checks found issues">{g.problems.join('; ')}</Alert>}
            {g.live && g.draft?.details && <DetailChanges live={c} proposed={g.draft.details} />}
          </div>
          <div className="decision-actions">
            {newInReview && (
              <Field label={`Price learners pay (${c.currency}, optional)`} type="number" min={0} max={10000000} step="0.01" inputMode="decimal" placeholder="Free"
                value={priceOnApproval} onChange={(e) => setApprovePrice(e.target.value)} error={approvalPriceProblem ?? undefined}
                hint={`The teacher suggested ${c.suggestedPrice > 0 ? formatMoney(c.suggestedPrice, c.currency) : 'no price'}. Leave it empty for a free course. You can change it later.`} />
            )}
            <TextArea label="Note to the teacher (optional)" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
            <div className="row-gap">
              <Button busy={busy} disabled={newInReview && !!approvalPriceProblem} onClick={() => run(async () => {
                await api('admin', 'approveCourse', { versionId: g.draft!.id, note, ...(newInReview ? { price: priceInput(priceOnApproval) } : {}) });
                await reload();
              }, 'Course approved')}>Approve</Button>
              <Button variant="danger" onClick={() => setRejecting(true)}>Reject with a reason</Button>
            </div>
          </div>
        </section>
      )}

      {!newInReview && <PriceEditor key={`${c.id}-${c.price}`} c={c} reload={reload} />}
      {c.status !== 'archived' && <UnlockEditor key={`${c.id}-${(g.live ?? g.draft)?.content.unlock?.afterHours ?? 'none'}`} g={g} reload={reload} />}

      <div className="meta-grid">
        <div><span className="muted small">Category</span><div>{c.category || '—'}</div></div>
        <div><span className="muted small">Level</span><div>{levelLabel(c.level)}</div></div>
        <div><span className="muted small">Language</span><div>{c.language}</div></div>
        <div className="span-3"><span className="muted small">Summary</span><div>{c.summary || '—'}</div></div>
        <div className="span-3"><span className="muted small">Outline</span><div className="pre">{c.outline || '—'}</div></div>
      </div>

      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'content', label: 'Content' }, { id: 'learners', label: 'Learners' }, { id: 'history', label: `Review history (${g.reviews.length})` }]} />
      <div className="tab-panel">
        {tab === 'content' && (shown ? <ContentPreview content={shown} compareTo={inReview ? g.live?.content : null} fileUrls={g.fileUrls} /> : <p className="muted">No content.</p>)}
        {tab === 'learners' && <Learners courseId={c.id} />}
        {tab === 'history' && (g.reviews.length ? (
          <ol className="history">{g.reviews.map((r) => <li key={r.id}><StatusBadge status={r.decision} /> <strong>Version {r.versionNo}</strong> by {r.adminName}, {fmtDateTime(r.createdAt)}{r.reason && <p>{r.reason}</p>}</li>)}</ol>
        ) : <p className="muted">No decisions yet.</p>)}
      </div>

      <ReasonModal open={rejecting} onClose={() => setRejecting(false)} title="Reject this course" label="What should the teacher change?" confirmLabel="Reject course"
        onConfirm={async (reason) => {
          try { await api('admin', 'rejectCourse', { versionId: g.draft!.id, reason }); toast('Course rejected. The teacher can see your reason.'); setRejecting(false); await reload(); }
          catch (e) { toast((e as Error).message, 'error'); }
        }} />
    </>
  );
}
