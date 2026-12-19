import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

// Voice pipeline (capability C).
//
// Turn-based listening: the mic opens for ONE user turn and closes as soon as the user stops speaking
// (end-of-speech detected). The app reopens it only when it has asked a question and expects an answer
// (speak(text, { listen: true })), so the user never has to close the mic by hand.
//
// Engine "cloud" (preferred): the browser records the mic itself, a small voice-activity detector (VAD) finds
// where speech starts and ends, and the clip is transcribed on the server (OpenAI, with place-name hints).
// When a question is spoken, the mic reopens while it is being read, so talking over it stops the speech (barge-in).
//
// Engine "browser" (fallback): Chrome's built-in Web Speech recognizer, one utterance per turn. It cannot
// listen while the assistant is speaking, so it reopens after the question has been read.
//
// Privacy: the mic is open only while the listening indicator is shown, it closes after each turn or after
// a few seconds without speech, and no audio is stored.

const TARGET_RATE = 16000;
const PREROLL_MS = 450;          // keep audio from just before speech was detected (first word not cut)
const END_SILENCE_MS = 900;      // this much quiet ends the turn
const MAX_TURN_MS = 15000;
const MIN_TURN_MS = 350;
const IDLE_CLOSE_MS = 15000;     // tapped the mic but said nothing
const FOLLOWUP_IDLE_MS = 10000;  // we asked a question but got no answer
const BARGE_GRACE_MS = 500;      // ignore the first moments of our own speech

function downsample(buf, from, to) {
  if (from === to) return buf;
  const ratio = from / to, out = new Float32Array(Math.floor(buf.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const s = Math.floor(i * ratio), e = Math.min(buf.length, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = s; j < e; j++) sum += buf[j];
    out[i] = sum / Math.max(1, e - s);
  }
  return out;
}
function toWavBase64(samples, rate) {
  const b = new ArrayBuffer(44 + samples.length * 2), v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 0x7fff, true);
  const bytes = new Uint8Array(b); let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const concat = (chunks) => { const n = chunks.reduce((s, c) => s + c.length, 0), out = new Float32Array(n); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; };

export function useVoice({ getHints } = {}) {
  const SR = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;
  const [engine, setEngine] = useState('checking'); // 'cloud' | 'browser' | 'none'
  const [engineModel, setEngineModel] = useState(null);
  const [active, setActive] = useState(false);       // mic open (listening for a turn)
  const [hearing, setHearing] = useState(false);     // speech currently detected
  const [transcribing, setTranscribing] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState(null);
  const s = useRef({});
  const engineRef = useRef('checking');
  engineRef.current = engine;

  useEffect(() => {
    // React StrictMode (dev) mounts, unmounts and mounts again: clear the flag the first cleanup set,
    // or every later listen() would think the component is gone and do nothing.
    s.current.unmounted = false;
    const canRecord = Boolean(navigator.mediaDevices?.getUserMedia && (window.AudioContext || window.webkitAudioContext));
    api('/voice/status')
      .then((st) => { setEngine(st.transcription && canRecord ? 'cloud' : SR ? 'browser' : 'none'); setEngineModel(st.model); })
      .catch(() => setEngine(SR ? 'browser' : 'none'));
    return () => { s.current.unmounted = true; stopSession(); clearInterval(s.current.ttsWatch); if (ttsSupported) window.speechSynthesis.cancel(); };
  }, []);

  const stopSpeaking = useCallback(() => {
    const st = s.current;
    clearInterval(st.ttsWatch);
    Object.assign(st, { tts: false, ttsPending: false, utterance: null, lastVoice: performance.now() });
    if (ttsSupported) window.speechSynthesis.cancel();
    setSpeaking(false);
  }, [ttsSupported]);

  // Open the mic for one turn (no-op if it is already open). The transcript goes to the latest handler.
  function listen({ followUp = false } = {}) {
    const st = s.current;
    if (st.unmounted || st.stream || st.starting || st.browserRec) return;
    if (engineRef.current === 'cloud') return startCloud({ followUp });
    if (engineRef.current === 'browser') return startBrowser();
  }

  /**
   * Speak a reply. With { listen: true } the reply is a question: the mic reopens for the answer
   * (cloud: right away, so the user can talk over it; browser: once the question has been read).
   */
  const speak = useCallback((text, { onEnd, listen: expectAnswer = false } = {}) => {
    const st = s.current;
    st.lastVoice = performance.now();
    const after = () => { if (expectAnswer && engineRef.current === 'browser') listen({ followUp: true }); onEnd?.(); };
    if (expectAnswer && engineRef.current === 'cloud') listen({ followUp: true });
    if (!ttsSupported || !text) { after(); return; }
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = navigator.language || 'en-CA'; u.rate = 1.05;
    // Keep a reference: Chrome can garbage-collect an unreferenced utterance and then never fire onend,
    // which would leave us "speaking" forever (high barge-in threshold, idle timer paused).
    // From now on, count as speaking even before audio starts (the mic may already be open for the answer).
    Object.assign(st, { utterance: u, bargedIn: false, ttsPending: true, ttsStartedAt: performance.now() });
    const t0 = performance.now();
    // Events from an earlier, cancelled utterance can arrive after this one started; ignore them.
    const mine = () => st.utterance === u;
    const finish = (ok) => {
      if (!mine()) return;
      clearInterval(st.ttsWatch);
      const interrupted = st.bargedIn;
      Object.assign(st, { tts: false, ttsPending: false, bargedIn: false, utterance: null, lastVoice: performance.now() });
      setSpeaking(false);
      if (ok && !interrupted) after();
    };
    u.onstart = () => { if (!mine()) return; st.tts = true; st.ttsPending = false; st.ttsStartedAt = performance.now(); setSpeaking(true); };
    u.onend = () => finish(true);
    u.onerror = () => finish(false); // also fired by cancel() (barge-in / Stop)
    clearInterval(st.ttsWatch);
    // Watchdog: if the engine stops without telling us, end the turn anyway.
    st.ttsWatch = setInterval(() => { if (mine() && (st.tts || performance.now() - t0 > 3000) && !window.speechSynthesis.speaking && !window.speechSynthesis.pending) finish(true); }, 1000);
    window.speechSynthesis.speak(u);
  }, [ttsSupported]);

  // ---------------- cloud engine: own recording + VAD + server transcription ----------------
  async function startCloud({ followUp = false } = {}) {
    const st = s.current;
    st.starting = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      st.starting = false;
      setError(e.name === 'NotAllowedError' ? 'Microphone permission was denied. Allow it in the browser, or type instead.' : `Microphone error: ${e.message}`);
      return;
    }
    st.starting = false;
    if (st.unmounted) { stream.getTracks().forEach((t) => t.stop()); return; }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    // Some platforms suspend the capture context when other audio (our own speech) starts playing; resume it.
    ctx.onstatechange = () => { if (ctx.state === 'suspended' && s.current.ctx === ctx) ctx.resume().catch(() => {}); };
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(2048, 1, 1);
    const frameMs = (2048 / ctx.sampleRate) * 1000;
    const calibFrames = Math.ceil(400 / frameMs);
    // Reopening for an answer while our question is being read: reuse the noise floor measured earlier,
    // because calibrating now would measure our own voice.
    const reuse = st.knownFloor > 0;
    Object.assign(st, {
      stream, ctx, proc, floor: reuse ? st.knownFloor : 0, calib: reuse ? new Array(calibFrames).fill(st.knownFloor) : [],
      preroll: [], hist: [], rec: null, silence: 0, busy: false, lastVoice: performance.now(),
      idleMs: followUp ? FOLLOWUP_IDLE_MS : IDLE_CLOSE_MS,
    });

    proc.onaudioprocess = (ev) => {
      if (st.proc !== proc) return;
      const x = new Float32Array(ev.inputBuffer.getChannelData(0));
      let sum = 0; for (let i = 0; i < x.length; i++) sum += x[i] * x[i];
      const rms = Math.sqrt(sum / x.length);
      if (st.calib.length < calibFrames) {
        st.calib.push(rms); st.floor = Math.max(0.003, st.calib.reduce((a, b) => a + b, 0) / st.calib.length);
        if (st.calib.length === calibFrames) st.knownFloor = st.floor;
        return;
      }
      const talking = st.tts || st.ttsPending;
      const ttsOn = talking && performance.now() - (st.ttsStartedAt ?? 0) > BARGE_GRACE_MS;
      if (talking && !ttsOn) return; // grace period at the start of our own speech
      const thr = ttsOn ? Math.max(0.04, st.floor * 8) : Math.max(0.012, st.floor * 3.5);
      if (window.__voiceDebug) window.__voiceDebug.push({ t: Math.round(performance.now()), rms: +rms.toFixed(4), thr: +thr.toFixed(4), tts: talking, rec: Boolean(st.rec) });
      if (!st.rec) {
        st.preroll.push(x);
        while (st.preroll.length * frameMs > PREROLL_MS) st.preroll.shift();
        // Sliding window: speech has short dips between syllables, so require ~60% voiced frames
        // over the window instead of an unbroken run (an unbroken run never happens in real speech).
        const winFrames = Math.ceil((ttsOn ? 350 : 200) / frameMs);
        st.hist = [...(st.hist ?? []), rms > thr].slice(-winFrames);
        const voicedShare = st.hist.filter(Boolean).length / winFrames;
        if (st.hist.length >= winFrames && voicedShare >= 0.6) {
          st.hist = [];
          if (talking) { st.bargedIn = true; stopSpeaking(); } // barge-in: user talks over the assistant
          st.rec = [...st.preroll]; st.silence = 0; st.lastVoice = performance.now();
          setHearing(true); setInterim('');
        } else if (!talking && performance.now() - st.lastVoice > st.idleMs) {
          stopSession(); // nobody spoke: close quietly (tap the mic to talk again)
        }
        return;
      }
      st.rec.push(x);
      st.silence = rms > thr * 0.6 ? 0 : st.silence + frameMs;
      const len = st.rec.length * frameMs;
      if (st.silence >= END_SILENCE_MS || len >= MAX_TURN_MS) endTurn(st.rec, len, ctx.sampleRate);
    };
    src.connect(proc); proc.connect(ctx.destination);
    setError(null); setActive(true);
  }

  // End of speech: close the mic at once, then transcribe the clip and hand it to the app.
  async function endTurn(chunks, lenMs, rate) {
    const st = s.current;
    st.rec = null; st.hist = []; setHearing(false);
    if (lenMs < MIN_TURN_MS + END_SILENCE_MS * 0.5) return; // a click or cough: keep listening
    stopSession();
    setTranscribing(true);
    let text = '';
    try {
      const audio = toWavBase64(downsample(concat(chunks), rate, TARGET_RATE), TARGET_RATE);
      ({ text } = await api('/voice/transcribe', { method: 'POST', body: { audio, hints: (getHints?.() ?? []).slice(0, 20) } }));
      setInterim(text); setError(null);
    } catch (e) {
      setError(`${e.message}. Tap the mic to try again, or type.`);
      return;
    } finally { setTranscribing(false); }
    if (!text?.trim()) { listen({ followUp: true }); return; } // only noise: listen again for the real answer
    st.onFinal?.({ transcript: text, confidence: 0.9, alternatives: [] });
  }

  function stopSession() {
    const st = s.current;
    try { st.proc?.disconnect(); st.ctx?.close(); } catch { /* already closed */ }
    st.stream?.getTracks().forEach((t) => t.stop());
    try { st.browserRec?.abort(); } catch { /* not running */ }
    Object.assign(st, { stream: null, ctx: null, proc: null, rec: null, browserRec: null });
    setActive(false); setHearing(false);
  }

  // ---------------- browser engine: Web Speech API (fallback), one utterance per turn ----------------
  function startBrowser() {
    stopSpeaking();
    const r = new SR();
    r.lang = navigator.language || 'en-CA'; r.interimResults = true; r.maxAlternatives = 3; r.continuous = false;
    let done = false;
    r.onresult = (e) => {
      const res = e.results[e.results.length - 1];
      setInterim(res[0].transcript); setHearing(true);
      if (res.isFinal && !done) {
        done = true;
        try { r.stop(); } catch { /* already stopping */ }
        s.current.onFinal?.({ transcript: res[0].transcript, confidence: res[0].confidence, alternatives: Array.from(res).slice(1).map((a) => a.transcript) });
      }
    };
    r.onerror = (e) => {
      if (e.error === 'aborted' || e.error === 'no-speech') return; // stopped by us / nobody spoke: just close
      setError(e.error === 'not-allowed' ? 'Microphone permission was denied. Allow it in the browser, or type instead.' : `Voice error: ${e.error}`);
    };
    r.onend = () => { if (s.current.browserRec === r) s.current.browserRec = null; setActive(false); setHearing(false); };
    s.current.browserRec = r;
    setError(null); setActive(true); r.start();
  }

  /** Tap the mic: interrupt any speech and listen for one turn. */
  const start = useCallback((onFinal) => {
    if (onFinal) s.current.onFinal = onFinal;
    if (s.current.tts || s.current.ttsPending) { s.current.bargedIn = true; stopSpeaking(); }
    listen();
  }, [stopSpeaking]);
  const stop = useCallback(() => stopSession(), []);
  const updateHandler = useCallback((onFinal) => { s.current.onFinal = onFinal; }, []);

  return {
    engine, engineModel, supported: engine === 'cloud' || engine === 'browser', continuous: engine === 'cloud',
    active, hearing, transcribing, speaking, interim, error, ttsSupported,
    start, stop, speak, stopSpeaking, updateHandler,
  };
}
