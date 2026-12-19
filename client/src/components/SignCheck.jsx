import { useState } from 'react';
import { api } from '../lib/api.js';

/** Downscale a photo in the browser before upload (smaller, faster, less data sent). */
function toJpegDataUrl(file, maxSide = 1280) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => reject(new Error('Could not read that image'));
    img.src = URL.createObjectURL(file);
  });
}

const DECISION = {
  likely_allowed: ['ok', 'Parking looks allowed'],
  likely_not_allowed: ['error', 'Parking looks NOT allowed'],
  possible_closure: ['warn', 'Possible road closure'],
  info: ['', 'Entrance information'],
  unclear: ['warn', 'Unclear: please read the sign yourself'],
};

/**
 * Photo of a parking sign / road notice / entrance (capability G). The model only transcribes;
 * the server interprets; the user confirms. Nothing here changes routing unless the user reports a closure.
 */
export function SignCheck({ location }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [reported, setReported] = useState(false);

  async function onFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null); setResult(null); setFeedback(null); setReported(false); setBusy(true);
    try {
      const image = await toJpegDataUrl(file);
      setPreview(image);
      setResult(await api('/vision/sign', { method: 'POST', body: { image, hint: 'auto', utcOffsetMin: -new Date().getTimezoneOffset() } }));
    } catch (err) { setError(err.message); }
    finally { setBusy(false); e.target.value = ''; }
  }

  async function report() {
    await api('/disruptions/report', { method: 'POST', body: { type: 'road_closure', location: { lat: location.lat, lng: location.lng }, note: 'Reported from a photo of a road notice (unverified)' } });
    setReported(true);
  }

  const d = result && DECISION[result.interpretation.decision];
  return (
    <section className="sign-check">
      <button type="button" className="link" onClick={() => setOpen((o) => !o)}>📷 {open ? 'Hide' : 'Check a parking sign or road notice from a photo'}</button>
      {open && (
        <div>
          <input type="file" accept="image/*" capture="environment" onChange={onFile} disabled={busy} aria-label="Photo of a sign" />
          <p className="hint">The photo is read by an AI vision model and not stored.</p>
          {busy && <p className="hint">Reading the photo…</p>}
          {error && <p className="error">{error}</p>}
          {preview && <img src={preview} alt="Uploaded sign" className="sign-preview" />}
          {result && (
            <div className="bubble">
              <div className={d[0]}><strong>{d[1]}</strong></div>
              <p>{result.interpretation.summary}</p>
              {result.reading.rules.length > 0 && (
                <table className="checks"><tbody>
                  {result.reading.rules.map((r, i) => (
                    <tr key={i}><td>{r.text}<div className="hint">{[r.days, r.startTime && `${r.startTime}–${r.endTime}`, r.limitMinutes && `${r.limitMinutes} min`].filter(Boolean).join(' · ')}</div></td>
                      <td className={r.confidence < 0.6 ? 'error' : 'hint'}>{Math.round(r.confidence * 100)}% sure</td></tr>
                  ))}
                </tbody></table>
              )}
              {result.reading.uncertainties.length > 0 && <p className="hint">Uncertain: {result.reading.uncertainties.join('; ')}</p>}
              <p className="hint">{result.interpretation.disclaimer}</p>
              {result.interpretation.canReportAsDisruption && location && !reported && (
                <button onClick={report}>Report as a closure near me (unverified)</button>
              )}
              {reported && <p className="ok">Reported. It shows as "Reported by you (unverified)" during navigation.</p>}
              {!feedback ? (
                <div className="row"><span className="hint">Is this reading right?</span>
                  <button onClick={() => setFeedback('yes')}>Yes</button><button onClick={() => setFeedback('no')}>No</button></div>
              ) : <p className="hint">{feedback === 'yes' ? 'Thanks for confirming.' : 'Thanks. Please rely on the posted sign.'}</p>}
              <p className="hint">Read by {result.model} · photo not stored</p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
