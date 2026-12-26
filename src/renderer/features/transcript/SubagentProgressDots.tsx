import { useDynStyle } from '../../lib/useDynStyle';

/** Only a running loop is implied. No proportional progress is inferred from elapsed time. */
export function subagentRhythm(delegationId: string) {
  let hash = 2166136261;
  for (const char of delegationId) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return {
    '--subagent-period': 2500 + (hash % 601) + 'ms',
    '--subagent-phase': -(800 + ((hash >>> 10) % 2500)) + 'ms',
  };
}
export function SubagentProgressDots({
  delegationId,
  state,
}: {
  delegationId: string;
  state: 'active' | 'complete' | 'stopped';
}) {
  const rhythm = useDynStyle(subagentRhythm(delegationId));
  return (
    <span {...rhythm} className={`work-process-subagent-dots is-${state}`} aria-hidden="true">
      {Array.from({ length: 24 }, (_, index) => (
        <span key={index} />
      ))}
    </span>
  );
}
