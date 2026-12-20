import { useEffect } from 'react';
import { MapContainer, TileLayer, Polyline, CircleMarker, Circle, Tooltip, useMap } from 'react-leaflet';
import { decodePolyline } from '../lib/polyline.js';

const DEFAULT_CENTER = [47.5615, -52.7126]; // St. John's, NL — used only when no location is available

function FitBounds({ points, follow, me, visible }) {
  const map = useMap();
  // The map was hidden (another tab): Leaflet must re-measure its size, then show the route again.
  useEffect(() => {
    if (!visible) return;
    map.invalidateSize();
    if (!follow && points.length > 1) map.fitBounds(points, { padding: [40, 40], animate: false });
  }, [visible]);
  // While navigating, keep the current position in view without re-zooming every tick.
  useEffect(() => { if (follow && me && !map.getBounds().pad(-0.2).contains([me.lat, me.lng])) map.panTo([me.lat, me.lng], { animate: false }); }, [follow, me?.lat, me?.lng]);
  useEffect(() => {
    if (follow) return;
    if (points.length > 1) map.fitBounds(points, { padding: [40, 40], animate: false });
    else if (points.length === 1) map.setView(points[0], 14, { animate: false });
  }, [map, JSON.stringify(points)]);
  return null;
}

const COLORS = { origin: '#1d7a46', waypoint: '#c47f00', destination: '#b3261e', me: '#1a57d6' };

export function MapView({ stops = [], polyline, me, follow = false, hazards = [], visible = true }) {
  const line = polyline ? decodePolyline(polyline) : [];
  const stopPts = stops.map((s) => [s.lat, s.lng]);
  const fitPts = line.length ? line : me ? [[me.lat, me.lng], ...stopPts] : stopPts;

  return (
    <MapContainer center={me ? [me.lat, me.lng] : DEFAULT_CENTER} zoom={12} className="map" aria-label="Route map">
      <TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                 attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' />
      {line.length > 0 && <Polyline positions={line} pathOptions={{ color: '#1a57d6', weight: 5, opacity: 0.8 }} />}
      {stops.map((s, i) => (
        <CircleMarker key={`${s.label}-${i}`} center={[s.lat, s.lng]} radius={9}
                      pathOptions={{ color: '#fff', weight: 2, fillColor: COLORS[s.kind], fillOpacity: 1 }}>
          <Tooltip>{i === 0 ? 'Start' : s.kind === 'destination' ? 'Destination' : `Stop ${i}`}: {s.label}</Tooltip>
        </CircleMarker>
      ))}
      {hazards.map((h) => (
        <Circle key={h.id} center={[h.location.lat, h.location.lng]} radius={Math.max(80, h.radiusM)} pathOptions={{ color: '#b3261e', weight: 2, fillColor: '#b3261e', fillOpacity: 0.25, dashArray: '4 4' }}>
          <Tooltip permanent direction="top">{h.title} ({h.source})</Tooltip>
        </Circle>
      ))}
      {me && (
        <CircleMarker center={[me.lat, me.lng]} radius={7} pathOptions={{ color: '#fff', weight: 3, fillColor: COLORS.me, fillOpacity: 1 }}>
          <Tooltip>You (±{me.accuracyM ?? '?'} m)</Tooltip>
        </CircleMarker>
      )}
      <FitBounds points={fitPts} follow={follow} me={me} visible={visible} />
    </MapContainer>
  );
}
