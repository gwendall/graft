export function GraftLogo({ className = "h-7 w-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" fill="none" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="gLogoBg" x1="8" y1="6" x2="58" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#10251e" />
          <stop offset="100%" stopColor="#070d0b" />
        </linearGradient>
        <linearGradient id="gLogoLine" x1="16" y1="14" x2="50" y2="50" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6ee7b7" />
          <stop offset="55%" stopColor="#34d399" />
          <stop offset="100%" stopColor="#2dd4bf" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="16" fill="url(#gLogoBg)" stroke="rgba(110,231,183,0.3)" strokeWidth="2.2" />
      <path d="M22 48V18" stroke="url(#gLogoLine)" strokeWidth="4.5" strokeLinecap="round" />
      <path d="M22 40C22 29 42 32 42 20" stroke="url(#gLogoLine)" strokeWidth="4.5" strokeLinecap="round" />
      <circle cx="22" cy="18" r="5" fill="#6ee7b7" />
      <circle cx="42" cy="18" r="5" fill="#2dd4bf" />
      <circle cx="22" cy="46" r="5" fill="#34d399" />
    </svg>
  );
}
