import { useCallback, useEffect, useState } from 'react';

// Location permission handling with graceful denial/fallback.
// status: 'idle' | 'requesting' | 'granted' | 'denied' | 'unavailable' | 'error'
export function useGeolocation() {
  const [status, setStatus] = useState('idle');
  const [position, setPosition] = useState(null);
  const [error, setError] = useState(null);

  const request = useCallback(() => {
    if (!('geolocation' in navigator)) { setStatus('unavailable'); return; }
    setStatus('requesting');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setPosition({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: Math.round(p.coords.accuracy) });
        setStatus('granted');
        setError(null);
      },
      (e) => {
        setStatus(e.code === e.PERMISSION_DENIED ? 'denied' : 'error');
        setError(e.code === e.TIMEOUT ? 'Location timed out' : e.message);
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    );
  }, []);

  // If permission was already granted earlier, fetch silently; otherwise wait for the user's click.
  useEffect(() => {
    navigator.permissions?.query({ name: 'geolocation' })
      .then((p) => { if (p.state === 'granted') request(); else if (p.state === 'denied') setStatus('denied'); })
      .catch(() => {});
  }, [request]);

  return { status, position, error, request };
}
