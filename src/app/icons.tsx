/** Minimal inline SVG icon set — no icon library, keeps the bundle lean. */
import type { JSX } from 'react';

const S = (props: { children: JSX.Element | JSX.Element[]; size?: number }) => (
  <svg
    width={props.size ?? 18}
    height={props.size ?? 18}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {props.children}
  </svg>
);

export const IconRecords = () => (
  <S>
    <path d="M4 5h16M4 12h16M4 19h10" />
  </S>
);
export const IconCamera = () => (
  <S>
    <path d="M3 7h4l2-2h6l2 2h4v12H3z" />
    <circle cx="12" cy="13" r="3.4" />
  </S>
);
export const IconSolve = () => (
  <S>
    <path d="M3 17l6-6 4 4 8-8" />
    <path d="M14 7h7v7" />
  </S>
);
export const IconReplay = () => (
  <S>
    <circle cx="12" cy="12" r="9" />
    <path d="M10 8.5l6 3.5-6 3.5z" fill="currentColor" />
  </S>
);
export const IconStats = () => (
  <S>
    <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
  </S>
);
export const IconSettings = () => (
  <S>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1" />
  </S>
);
export const IconPlay = () => (
  <S size={16}>
    <path d="M7 4l12 8-12 8z" fill="currentColor" />
  </S>
);
export const IconPause = () => (
  <S size={16}>
    <path d="M7 4v16M17 4v16" strokeWidth="3" />
  </S>
);
export const IconPlus = () => (
  <S size={15}>
    <path d="M12 5v14M5 12h14" />
  </S>
);
export const IconCheck = () => (
  <S size={15}>
    <path d="M4 12l5 5L20 6" />
  </S>
);
export const IconAlert = () => (
  <S size={15}>
    <path d="M12 3l9 16H3z" />
    <path d="M12 10v4M12 17v.01" />
  </S>
);
export const IconDownload = () => (
  <S size={15}>
    <path d="M12 3v12M7 11l5 5 5-5M4 20h16" />
  </S>
);
export const IconUpload = () => (
  <S size={15}>
    <path d="M12 20V8M7 12l5-5 5 5M4 4h16" />
  </S>
);
export const IconTrash = () => (
  <S size={15}>
    <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
  </S>
);
export const IconTarget = () => (
  <S size={15}>
    <circle cx="12" cy="12" r="8" />
    <circle cx="12" cy="12" r="3.5" />
  </S>
);
export const IconZoom = () => (
  <S size={15}>
    <circle cx="11" cy="11" r="7" />
    <path d="M21 21l-4.5-4.5M11 8v6M8 11h6" />
  </S>
);
