import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { ToastProvider } from '../ui';

const upload = vi.fn();
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), upload: (...a: unknown[]) => upload(...a) }));
const { CertificateSettings, DEFAULT_SIGNER } = await import('../components/CertificateSettings');

type Signer = typeof DEFAULT_SIGNER;
function Harness({ initial, signatureUrl = null, saved = true, spy }: { initial: Signer; signatureUrl?: string | null; saved?: boolean; spy?: (v: Signer) => void }) {
  const [v, setV] = useState(initial);
  return <ToastProvider><CertificateSettings value={v} onChange={(n) => { setV(n); spy?.(n); }} signatureUrl={signatureUrl} saved={saved} /></ToastProvider>;
}

describe('Admin › Settings › Certificates', () => {
  test('edits the Head of Faculty name and title', () => {
    const spy = vi.fn();
    render(<Harness initial={DEFAULT_SIGNER} spy={spy} />);
    expect(screen.getByLabelText('Title')).toHaveValue('Head of Faculty');
    fireEvent.change(screen.getByLabelText('Head of Faculty name'), { target: { value: 'Oghenetega Osuzoka' } });
    expect(spy).toHaveBeenLastCalledWith({ facultyName: 'Oghenetega Osuzoka', facultyTitle: 'Head of Faculty', signatureFileId: null });
    expect(screen.getByText(/line is left blank to sign by hand/)).toBeInTheDocument();
  });

  test('uploads a signature, shows it, and can remove it', async () => {
    upload.mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', url: null });
    const spy = vi.fn();
    const { container } = render(<Harness initial={{ ...DEFAULT_SIGNER, facultyName: 'Oghenetega Osuzoka' }} spy={spy} />);
    const input = container.querySelector('input[type=file]') as HTMLInputElement;
    await act(async () => { fireEvent.change(input, { target: { files: [new File(['x'], 'sig.png', { type: 'image/png' })] } }); });
    expect(upload).toHaveBeenCalledWith(expect.any(File), 'signature');
    expect(screen.getByAltText('Head of Faculty signature')).toHaveAttribute('src', expect.stringContaining('/files/11111111-1111-4111-8111-111111111111'));
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ signatureFileId: '11111111-1111-4111-8111-111111111111' }));
    fireEvent.click(screen.getByText('Remove'));
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ signatureFileId: null }));
    expect(screen.queryByAltText('Head of Faculty signature')).not.toBeInTheDocument();
  });

  test('shows the saved signature; preview works only when everything is saved', () => {
    const { unmount } = render(<Harness initial={{ ...DEFAULT_SIGNER, signatureFileId: 'abc' }} signatureUrl="/api/yapha/files/abc?sig=1" />);
    expect(screen.getByAltText('Head of Faculty signature')).toHaveAttribute('src', '/api/yapha/files/abc?sig=1');
    expect(screen.getByText('Preview certificate')).toHaveAttribute('href', expect.stringContaining('/certificates/preview'));
    unmount();
    render(<Harness initial={DEFAULT_SIGNER} saved={false} />);
    expect(screen.getByText('Preview certificate')).not.toHaveAttribute('href');
    expect(screen.getByText('Save your changes to preview them.')).toBeInTheDocument();
  });
});
