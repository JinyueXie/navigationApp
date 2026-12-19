// Brand mark: a route (angled path) connecting two stops, in route blue. Decorative (aria-hidden):
// the heading text next to it names the app.
export function Logo({ size = 28 }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="9" fill="#2563EB" />
      <path d="M9.5 22.5 L15 15.5 L19 18.5 L22.5 9.5" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="9.5" cy="22.5" r="3" fill="#2563EB" stroke="#fff" strokeWidth="2.2" />
      <circle cx="22.5" cy="9.5" r="3.2" fill="#fff" />
    </svg>
  );
}

// Oversized, minimalist map with a route from a start to a destination (sign-in page). Decorative.
export function RouteArt() {
  return (
    <svg className="route-art" viewBox="0 0 640 420" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid meet">
      <defs>
        <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
          <path d="M32 0H0V32" fill="none" stroke="#DBEAFE" strokeWidth="1" />
        </pattern>
      </defs>
      <rect width="640" height="420" rx="28" fill="#fff" />
      <rect width="640" height="420" rx="28" fill="url(#grid)" />
      {/* water */}
      <path d="M430 0 C470 60 560 70 640 52 V0Z" fill="#EFF6FF" />
      <path d="M0 330 C90 300 150 360 230 420 H0Z" fill="#EFF6FF" />
      {/* roads */}
      <g fill="none" stroke="#DBEAFE" strokeLinecap="round">
        <path d="M-10 120 C160 140 320 90 650 150" strokeWidth="14" />
        <path d="M120 -10 L180 430" strokeWidth="12" />
        <path d="M-10 270 L650 300" strokeWidth="10" />
        <path d="M470 -10 C440 140 520 260 500 430" strokeWidth="12" />
        <path d="M300 -10 L330 430" strokeWidth="7" />
      </g>
      {/* route */}
      <path d="M96 344 L176 276 L318 286 L344 170 L488 138 L540 86" fill="none" stroke="#2563EB" strokeOpacity=".18" strokeWidth="18" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M96 344 L176 276 L318 286 L344 170 L488 138 L540 86" fill="none" stroke="#2563EB" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
      {/* stops */}
      <circle cx="96" cy="344" r="11" fill="#fff" stroke="#2563EB" strokeWidth="5" />
      <circle cx="318" cy="286" r="7" fill="#fff" stroke="#2563EB" strokeWidth="4" />
      <circle cx="540" cy="86" r="22" fill="#0D9488" fillOpacity=".15" />
      <circle cx="540" cy="86" r="11" fill="#0D9488" stroke="#fff" strokeWidth="4" />
    </svg>
  );
}
