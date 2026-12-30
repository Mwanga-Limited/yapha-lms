import { query } from '../db.js';
import { fail } from '../lib/errors.js';
import { certificatePdf } from '../lib/learning.js';
import { storage } from '../lib/storage.js';
import { currentTenant, settingsOf, tenantName } from '../lib/tenant.js';

/** An image file of this organisation as a Buffer, or null (missing or unreadable: the certificate still renders). */
async function imageBuffer(fileId) {
  if (!fileId) return null;
  const { rows: [f] } = await query(`SELECT * FROM files WHERE id = $1 AND status = 'ready'`, [fileId]);
  return f ? storage.readBuffer(f).catch(() => null) : null;
}

/**
 * Who signs a certificate: the Head of Faculty copied onto it when it was issued. Certificates issued before signatories
 * were recorded (signatory_name is NULL) use the organisation's current settings.
 */
async function signatoryFor(cert, tenant) {
  const s = settingsOf(tenant).certificate;
  const recorded = cert.signatory_name !== null && cert.signatory_name !== undefined;
  return {
    name: recorded ? cert.signatory_name : s.facultyName,
    title: (recorded ? cert.signatory_title : s.facultyTitle) || 'Head of Faculty',
    image: await imageBuffer(recorded ? cert.signature_file_id : s.signatureFileId),
  };
}

function sendPdf(res, doc, filename, download) {
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${filename}"`);
  doc.pipe(res);
}

/** GET /api/:tenant/certificates/:code — public verification inside the issuing organisation.
 *  ?format=pdf downloads the certificate. Codes from another organisation are not found. */
export async function certificateHandler(req, res) {
  const code = String(req.params.code).toUpperCase().trim();
  if (!/^EL-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) fail(404, 'No certificate has this code');
  const { rows: [c] } = await query(`SELECT * FROM certificates WHERE code = $1`, [code]);
  if (!c) fail(404, 'No certificate has this code');
  if (req.query.format === 'pdf') {
    if (c.revoked_at) fail(410, 'This certificate has been revoked');
    const tenant = currentTenant();
    const [logo, signatory] = await Promise.all([imageBuffer(settingsOf(tenant).branding.logoFileId), signatoryFor(c, tenant)]);
    sendPdf(res, certificatePdf(c, { tenant, logo, signatory }), `certificate-${c.code}.pdf`, req.query.download !== undefined);
    return undefined;
  }
  return {
    certificate: {
      code: c.code, valid: !c.revoked_at, recipientName: c.recipient_name, memberCode: c.member_code, courseTitle: c.course_title,
      teacherName: c.teacher_name, issuerName: c.issuer_name, issuedAt: c.issued_at, revokedAt: c.revoked_at,
      revokeReason: c.revoked_at ? c.revoke_reason : null, courseId: c.course_id,
    },
  };
}

/** GET /api/:tenant/certificates/preview — Admins only: a sample certificate with the organisation's saved settings. */
export async function certificatePreviewHandler(req, res) {
  if (!req.user) fail(401, 'Sign in to continue');
  if (req.user.role !== 'admin' && !req.user.isSuper) fail(403, 'Only Admins can preview certificates');
  const tenant = currentTenant();
  const s = settingsOf(tenant);
  const sample = {
    code: 'EL-XXXX-XXXX-XXXX', recipient_name: 'Learner Name', course_title: 'Course Title',
    issuer_name: tenantName(tenant), issued_at: new Date().toISOString(),
  };
  const [logo, image] = await Promise.all([imageBuffer(s.branding.logoFileId), imageBuffer(s.certificate.signatureFileId)]);
  res.set('Cache-Control', 'private, no-store');
  sendPdf(res, certificatePdf(sample, { tenant, logo, signatory: { name: s.certificate.facultyName, title: s.certificate.facultyTitle, image } }),
    'certificate-preview.pdf', false);
  return undefined;
}
