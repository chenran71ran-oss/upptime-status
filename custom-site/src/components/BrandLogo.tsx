import { useId } from "react";

export function BrandLogo({ size = 34 }: { size?: number }) {
  const gradId = useId();

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradId} x1="12" y1="18" x2="46" y2="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F6821F" />
          <stop offset="100%" stopColor="#E56717" />
        </linearGradient>
      </defs>
      <g transform="translate(32 35) scale(1.26) translate(-31.8 -31.5)">
        <path
          d="M 42.5 45 L 50.2 45 A 5.4 5.4 0 0 0 51.75 34.45 A 4.6 4.6 0 0 0 43.4 31.5 Z"
          fill="#FAAD3F"
        />
        <path
          d="M 14.5 45 A 6.5 6.5 0 0 1 14.0 32.0 A 6.6 6.6 0 0 1 22.2 24.4 A 11.5 11.5 0 0 1 43.8 31.5 A 6.8 6.8 0 0 1 42.5 45 Z"
          fill={`url(#${gradId})`}
        />
        <path
          d="M 15.5 36.4 H 23.0 L 26.2 28.8 L 30.6 40.2 L 34.6 32.0 L 37.2 36.4 H 44.5"
          stroke="#FFFFFF"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <circle cx="54" cy="18.5" r="5.5" fill="#22C55E" />
    </svg>
  );
}
