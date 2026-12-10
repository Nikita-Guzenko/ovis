import { memo } from "react";

/**
 * 14px stepped arc spinner matching dsh's StateDot running spinner while obeying
 * Ovis's stepped-motion rule (src/motion.test.ts).
 */
export const DshRunningSpinner = memo(function DshRunningSpinner({ className }: { className?: string }) {
  return (
    <svg className={className ? `dsh-traj-spinner ${className}` : "dsh-traj-spinner"} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <circle className="dsh-traj-spinner-track" cx="8" cy="8" r="5.75" />
      <circle className="dsh-traj-spinner-arc" cx="8" cy="8" r="5.75" />
    </svg>
  );
});

/**
 * 14px DeepSeek Harness outline thinking bulb/node glyph for ReasoningRow parity.
 */
export const DshThinkGlyph = memo(function DshThinkGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <path
        d="M8 2.25a4.25 4.25 0 0 0-2.62 7.6c.42.33.67.83.67 1.37v.53c0 .41.34.75.75.75h2.4c.41 0 .75-.34.75-.75v-.53c0-.54.25-1.04.67-1.37A4.25 4.25 0 0 0 8 2.25Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M6.6 14h2.8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  );
});
