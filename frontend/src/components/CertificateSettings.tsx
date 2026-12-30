import { useState } from 'react';
import { apiUrl, upload, type TenantSettings } from '../api';
import { Field, useAction } from '../ui';

type CertificateSigner = NonNullable<TenantSettings['certificate']>;
export const DEFAULT_SIGNER: CertificateSigner = { facultyName: '', facultyTitle: 'Head of Faculty', signatureFileId: null };

/**
 * Admin › Settings › Certificates: who signs certificates. Name, title and signature are printed at the bottom left of
 * every certificate issued from now on; certificates already issued keep the signatory they were issued with.
 */
export function CertificateSettings({ value, onChange, signatureUrl, saved }: {
  value: CertificateSigner;
  onChange: (v: CertificateSigner) => void;
  /** A link to show the saved signature (it is a private file). */
  signatureUrl: string | null;
  /** False while there are unsaved changes: the preview shows saved settings only. */
  saved: boolean;
}) {
  const [preview, setPreview] = useState<string | null>(signatureUrl);
  const up = useAction();
  const set = (patch: Partial<CertificateSigner>) => onChange({ ...value, ...patch });

  return (
    <section className="panel" id="certificates">
      <h2>Certificates</h2>
      <p className="muted">Printed at the bottom of every certificate, above the line. Certificates already issued keep the details they were issued with.</p>
      <div className="grid-2">
        <Field label="Head of Faculty name" value={value.facultyName} maxLength={80} placeholder="e.g. Oghenetega Osuzoka"
          onChange={(e) => set({ facultyName: e.target.value })} />
        <Field label="Title" hint="Printed under the name." value={value.facultyTitle} maxLength={60}
          onChange={(e) => set({ facultyTitle: e.target.value })} />
      </div>
      <div className="field">
        <span className="label-like">Signature</span>
        <div className="row-gap">
          {preview && value.signatureFileId
            ? <img src={preview} alt="Head of Faculty signature" className="signature-preview" />
            : <span className="muted small">No signature: the line is left blank to sign by hand.</span>}
          <label className="btn btn-secondary btn-sm">{up.busy ? 'Uploading…' : value.signatureFileId ? 'Replace signature' : 'Upload signature'}
            <input type="file" accept="image/png,image/jpeg" hidden onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void up.run(async () => { const r = await upload(f, 'signature'); setPreview(apiUrl(`/files/${r.id}`)); set({ signatureFileId: r.id }); });
            }} />
          </label>
          {value.signatureFileId && <button type="button" className="link-btn" onClick={() => set({ signatureFileId: null })}>Remove</button>}
        </div>
        <p className="hint">PNG or JPG, up to 2 MB. Sign in dark ink on white paper; a PNG with a transparent background looks best.</p>
      </div>
      <div className="row-gap">
        <a className={`btn btn-secondary btn-sm${saved ? '' : ' disabled'}`} href={saved ? apiUrl('/certificates/preview') : undefined}
          target="_blank" rel="noreferrer" aria-disabled={!saved}>Preview certificate</a>
        {!saved && <span className="muted small">Save your changes to preview them.</span>}
      </div>
    </section>
  );
}
