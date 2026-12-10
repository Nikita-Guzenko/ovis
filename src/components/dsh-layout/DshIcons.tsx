import type { SVGProps } from "react";

interface IconProps extends SVGProps<SVGSVGElement> {
  size?: number;
}

/** Panel-left sidebar collapse/expand glyph matching dsh-client-ui-primitives IconPanelLeftOutlineRegular. */
export function DshPanelLeftIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <rect x="1.75" y="2.5" width="12.5" height="11" rx="2.25" stroke="currentColor" strokeWidth="1.35" />
      <path d="M5.75 2.75V13.25" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  );
}

/** New workspace / compose glyph matching dsh-client-ui-primitives IconNewChatOutlineMedium. */
export function DshNewWorkspaceIcon({ size = 15, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M8.5 2.75H4.5C3.39543 2.75 2.5 3.64543 2.5 4.75V11.5C2.5 12.6046 3.39543 13.5 4.5 13.5H11.25C12.3546 13.5 13.25 12.6046 13.25 11.5V7.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path
        d="M11.65 2.35C12.04 1.96 12.67 1.96 13.06 2.35L13.65 2.94C14.04 3.33 14.04 3.96 13.65 4.35L8.2 9.8L6.1 10.2L6.5 8.1L11.65 2.35Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Magnifying glass search glyph matching dsh-client-ui-primitives IconSearchOutlineRegular. */
export function DshSearchIcon({ size = 15, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="7.25" cy="7.25" r="4.5" stroke="currentColor" strokeWidth="1.35" />
      <path d="M10.6 10.6L13.5 13.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  );
}

/** Filled right triangle expand arrow matching dsh-client-ui-primitives IconTriangleRightFillRegular. */
export function DshTriangleArrowIcon({ size = 10, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" fill="none" aria-hidden="true" {...props}>
      <path d="M3.2 2.1L7.4 5L3.2 7.9V2.1Z" fill="currentColor" />
    </svg>
  );
}

/** Sun glyph for 1-click theme toggle. */
export function DshSunIcon({ size = 15, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="8" r="2.9" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M8 1.75V3.1M8 12.9V14.25M1.75 8H3.1M12.9 8H14.25M3.58 3.58L4.54 4.54M11.46 11.46L12.42 12.42M12.42 3.58L11.46 4.54M4.54 11.46L3.58 12.42"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Moon glyph for 1-click theme toggle. */
export function DshMoonIcon({ size = 15, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M13.15 9.85A5.4 5.4 0 0 1 6.15 2.85A5.4 5.4 0 1 0 13.15 9.85Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** UI shell mode switch glyph (DSH <-> Classic). */
export function DshUiModeIcon({ size = 14, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M8 2L9.45 5.55L13 7L9.45 8.45L8 12L6.55 8.45L3 7L6.55 5.55L8 2Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M12.5 11.2V13.8M11.2 12.5H13.8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  );
}

/** Add-workspace folder-plus glyph matching dsh-client-ui-primitives IconProjectAddOutlineRegular. */
export function DshFolderAddIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M2.25 4.25C2.25 3.42157 2.92157 2.75 3.75 2.75H6.15C6.51 2.75 6.85 2.91 7.08 3.19L7.92 4.25H12.25C13.0784 4.25 13.75 4.92157 13.75 5.75V7.5M2.25 4.25V11.75C2.25 12.5784 2.92157 13.25 3.75 13.25H8"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M11.75 9.25V13.75M9.5 11.5H14"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Subtle filled-circle clear glyph matching dsh-client-ui-primitives IconCloseFillRegular. */
export function DshCloseCircleIcon({ size = 14, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="8" r="6" fill="currentColor" fillOpacity="0.18" />
      <path
        d="M6 6L10 10M10 6L6 10"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Clean settings gear glyph matching dsh-client-ui-primitives IconSettingsOutlineMedium. */
export function DshSettingsIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M6.75 2.35H9.25L9.65 3.75C10.05 3.9 10.42 4.1 10.76 4.35L12.12 3.98L13.37 6.14L12.35 7.12C12.4 7.41 12.42 7.7 12.42 8C12.42 8.3 12.4 8.59 12.35 8.88L13.37 9.86L12.12 12.02L10.76 11.65C10.42 11.9 10.05 12.1 9.65 12.25L9.25 13.65H6.75L6.35 12.25C5.95 12.1 5.58 11.9 5.24 11.65L3.88 12.02L2.63 9.86L3.65 8.88C3.6 8.59 3.58 8.3 3.58 8C3.58 7.7 3.6 7.41 3.65 7.12L2.63 6.14L3.88 3.98L5.24 4.35C5.58 4.1 5.95 3.9 6.35 3.75L6.75 2.35Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Horizontal ellipsis glyph matching dsh-client-ui-primitives IconEllipsisOutlineMedium. */
export function DshEllipsisIcon({ size = 14, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="3.5" cy="8" r="1.15" fill="currentColor" />
      <circle cx="8" cy="8" r="1.15" fill="currentColor" />
      <circle cx="12.5" cy="8" r="1.15" fill="currentColor" />
    </svg>
  );
}

/** Sign-out glyph matching dsh-client-ui-settings-account LogoutIcon. */
export function DshSignOutIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M6.5 2.75H4.25C3.42157 2.75 2.75 3.42157 2.75 4.25V11.75C2.75 12.5784 3.42157 13.25 4.25 13.25H6.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <path
        d="M10.5 5.25L13.25 8L10.5 10.75M13 8H6.25"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
