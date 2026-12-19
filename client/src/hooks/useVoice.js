import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

// Voice pipeline (capability C).
//
// Engine "cloud" (preferred): the browser records the mic itself, a small voice-activity detector (VAD) finds
// where speech starts and ends, and the clip is transcribed on the server (OpenAI, with place-name hints).
// Because the mic stays open during a conversation, talking over the assistant stops its speech (barge-in).
//
// Engine "browser" (fallback): Chrome's built-in Web Speech recognizer. Free but generic, and it cannot
// listen while the assistant is speaking, so barge-in only works by tapping the mic.
//
// Privacy: the mic is open only while conversation mode is on (shown on screen), it closes after
// 30 s without speech, and no audio is stored.

const TARGET_RATE = 16000;
const PREROLL_MS = 450;          // keep audio from just before speech was detected (first word not cut)
const END_SILENCE_MS = 900;      // this much quiet ends the turn
const MAX_TURN_MS = 15000;
const MIN_TURN_MS = 350;
const IDLE_CLOSE_MS = 30000;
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
  const [active, setActive] = useState(false);       // conversation mode on (mic open)
  const [hearing, setHearing] = useState(false);     // speech currently detected
  const [transcribing, setTranscribing] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState(null);
  const s = useRef({});

  useEffect(() => {
    const canRecord = Boolean(navigator.mediaDevices?.getUserMedia && (window.AudioContext || window.webkitAudioContext));
    api('/voice/status')
      .then((st) => { setEngine(st.transcription && canRecord ? 'cloud' : SR ? 'browser' : 'none'); setEngineModel(st.model); })
      .catch(() => setEngine(SR ? 'browser' : 'none'));
    return () => { stopSession(); if (ttsSupported) window.speechSynthesis.cancel(); };
  }, []);

  const stopSpeaking = useCallback(() => {
    if (ttsSupported) window.speechSynthesis.cancel();
    s.current.tts = false; setSpeaking(false);
  }, [ttsSupported]);

  const speak = useCallback((text, { onEnd } = {}) => {
    if (!ttsSupported || !text) { onEnd?.(); return; }
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = navigator.language || 'en-CA'; u.rate = 1.05;
    u.onstart = () => { s.current.tts = true; s.current.ttsStartedAt = performance.now(); setSpeaking(true); };
    u.onend = () => { const interrupted = s.current.bargedIn; s.current.tts = false; s.current.bargedIn = false; setSpeaking(false); if (!interrupted) onEnd?.(); };
    u.onerror = () => { s.current.tts = false; setSpeaking(false); };
    window.speechSynthesis.speak(u);
  }, [ttsSupported]);

  // ---------------- cloud engine: own recording + VAD + server transcription ----------------
  async function startCloud(onFinal) {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      setError(e.name === 'NotAllowedError' ? 'Microphone permission was denied. Allow it in the browser, or type instead.' : `Microphone error: ${e.message}`);
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(2048, 1, 1);
    const frameMs = (2048 / ctx.sampleRate) * 1000;
    const st = s.current;
    Object.assign(st, { stream, ctx, proc, onFinal, floor: 0, calib: [], preroll: [], hist: [], rec: null, silence: 0, busy: false, lastVoice: performance.now() });

    proc.onaudioprocess = (ev) => {
      const x = new Float32Array(ev.inputBuffer.getChannelData(0));
      let sum = 0; for (let i = 0; i < x.length; i++) sum += x[i] * x[i];
      const rms = Math.sqrt(sum / x.length);
      if (st.calib.length < Math.ceil(400 / frameMs)) { st.calib.push(rms); st.floor = Math.max(0.003, st.calib.reduce((a, b) => a + b, 0) / st.calib.length); return; }
      if (st.busy) return; // transcribing: ignore audio for a moment
      const ttsOn = st.tts && performance.now() - (st.ttsStartedAt ?? 0) > BARGE_GRACE_MS;
      const thr = ttsOn ? Math.max(0.04, st.floor * 8) : Math.max(0.012, st.floor * 3.5);
      if (window.__voiceDebug) window.__voiceDebug.push({ t: Math.round(performance.now()), rms: +rms.toFixed(4), thr: +thr.toFixed(4), tts: Boolean(st.tts), rec: Boolean(st.rec), busy: st.busy });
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
          if (st.tts) { st.bargedIn = true; stopSpeaking(); } // barge-in: user talks over the assistant
          st.rec = [...st.preroll]; st.silence = 0; st.lastVoice = performance.now();
          setHearing(true); setInterim('');
        } else if (!st.tts && performance.now() - st.lastVoice > IDLE_CLOSE_MS) {
          setInterim(''); setError('Conversation mode closed after 30 s of silence. Tap the mic to talk again.'); stopSession();
        }
        return;
      }
      st.rec.push(x);
      st.silence = rms > thr * 0.6 ? 0 : st.silence + frameMs;
      const len = st.rec.length * frameMs;
      if (st.silence >= END_SILENCE_MS || len >= MAX_TURN_MS) endTurn(len);
    };
    src.connect(proc); proc.connect(ctx.destination);
    setError(null); setActive(true);
  }

  async function endTurn(lenMs) {
    const st = s.current;
    const chunks = st.rec; st.rec = null; st.hist = []; setHearing(false);
    if (lenMs < MIN_TURN_MS + END_SILENCE_MS * 0.5) return; // a click or cough
    st.busy = true; setTranscribing(true);
    try {
      const audio = toWavBase64(downsample(concat(chunks), st.ctx.sampleRate, TARGET_RATE), TARGET_RATE);
      const { text } = await api('/voice/transcribe', { method: 'POST', body: { audio, hints: (getHints?.() ?? []).slice(0, 20) } });
      setInterim(text);
      if (text) st.onFinal?.({ transcript: text, confidence: 0.9, alternatives: [] });
    } catch (e) {
      setError(e.message);
    } finally { st.busy = false; st.lastVoice = performance.now(); setTranscribing(false); }
  }

  function stopSession() {
    const st = s.current;
    try { st.proc?.disconnect(); st.ctx?.close(); } catch { /* already closed */ }
    st.stream?.getTracks().forEach((t) => t.stop());
    st.rec?.abort?.();
    Object.assign(st, { stream: null, ctx: null, proc: null, rec: null });
    setActive(false); setHearing(false);
  }

  // ---------------- browser engine: Web Speech API (fallback) ----------------
  function startBrowser(onFinal) {
    stopSpeaking();
    const r = new SR();
    r.lang = navigator.language || 'en-CA'; r.interimResults = true; r.maxAlternatives = 3; r.continuous = false;
    let done = false;
    r.onresult = (e) => {
      const res = e.results[e.results.length - 1];
      setInterim(res[0].transcript); setHearing(true);
      if (res.isFinal && !done) { done = true; onFinal({ transcript: res[0].transcript, confidence: res[0].confidence, alternatives: Array.from(res).slice(1).map((a) => a.transcript) }); }
    };
    r.onerror = (e) => setError(e.error === 'not-allowed' ? 'Microphone permission was denied. Allow it in the browser, or type instead.' : e.error === 'no-speech' ? 'I did not hear anything. Tap the mic and try again.' : `Voice error: ${e.error}`);
    r.onend = () => { setActive(false); setHearing(false); };
    s.current.rec = r;
    setError(null); setActive(true); r.start();
  }

  const start = useCallback((onFinal) => {
    if (engine === 'cloud') return startCloud(onFinal);
    if (engine === 'browser') return startBrowser(onFinal);
  }, [engine]);
  const stop = useCallback(() => { if (engine === 'browser') s.current.rec?.stop(); else stopSession(); }, [engine]);
  const updateHandler = useCallback((onFinal) => { s.current.onFinal = onFinal; }, []);

  return {
    engine, engineModel, supported: engine === 'cloud' || engine === 'browser', continuous: engine === 'cloud',
    active, hearing, transcribing, speaking, interim, error, ttsSupported,
    start, stop, speak, stopSpeaking, updateHandler,
  };
}
