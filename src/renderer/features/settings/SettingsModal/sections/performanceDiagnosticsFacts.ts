import type { DiagnosticFact } from '../../../../patterns/CopyDiagnostics';
import type { MainThreadStall, PerformanceDiagnostics } from '@shared/types/performanceDiagnostics';

const MiB = 1024 * 1024;
const mib = (bytes: number): string => `${(bytes / MiB).toFixed(1)} MiB`;

function describeDelegations(diagnostics: PerformanceDiagnostics): string {
  const samples = diagnostics.storage.delegations;
  const appended = samples.reduce((sum, sample) => sum + sample.appendBytes, 0);
  const kept = samples.reduce((sum, sample) => sum + sample.contentBytes, 0);
  return `${samples.length} finished, ${mib(appended)} appended for ${mib(kept)} kept`;
}

function describeRequestSnapshots(diagnostics: PerformanceDiagnostics): string {
  const samples = diagnostics.storage.requestSnapshots;
  const written = samples.reduce((sum, sample) => sum + sample.manifestBytes + sample.newPartBytes, 0);
  const parts = samples.reduce((sum, sample) => sum + sample.parts, 0);
  const newParts = samples.reduce((sum, sample) => sum + sample.newParts, 0);
  return `${samples.length} recent, ${mib(written)} written, ${newParts} of ${parts} parts new`;
}

function describeStall(stall: MainThreadStall | undefined): string | null {
  if (!stall) return null;
  return `${new Date(stall.at).toISOString()} ${stall.stallMs} ms (${stall.label ?? 'unlabelled'})`;
}

/**
 * 性能诊断 as copied text: the headline numbers first, for whoever reads it, then the whole measurement as JSON for
 * anyone comparing runs.
 */
export function performanceDiagnosticsFacts(diagnostics: PerformanceDiagnostics): DiagnosticFact[] {
  const { eventLoop, storage, mainMemory } = diagnostics;
  const worstMinute = eventLoop.minutes.reduce(
    (worst, minute) => (minute.p99Ms > worst.p99Ms ? minute : worst),
    eventLoop.current,
  );
  return [
    { label: 'Captured at', value: new Date(diagnostics.capturedAt).toISOString() },
    { label: 'Uptime', value: `${Math.round(diagnostics.uptimeMs / 1000)} s` },
    {
      label: 'Event loop, this minute',
      value: `p50 ${eventLoop.current.p50Ms} ms, p99 ${eventLoop.current.p99Ms} ms, max ${eventLoop.current.maxMs} ms`,
    },
    { label: 'Event loop, worst minute p99', value: `${worstMinute.p99Ms} ms (max ${worstMinute.maxMs} ms)` },
    { label: 'Main-thread stalls kept', value: eventLoop.stalls.length },
    { label: 'Latest stall', value: describeStall(eventLoop.stalls.at(-1)) },
    {
      label: 'Sync writes',
      value: `${storage.sync.writes} (${mib(storage.sync.bytes)}, ${storage.sync.fsyncs} fsync)`,
    },
    {
      label: 'Async writes',
      value: `${storage.async.writes} (${mib(storage.async.bytes)}, ${storage.async.fsyncs} fsync)`,
    },
    { label: 'Appends', value: `${storage.appends.writes} (${mib(storage.appends.bytes)})` },
    {
      label: 'Latest-only writes',
      value: `${storage.latest.requested} asked, ${storage.latest.superseded} superseded, ${storage.latest.failed} failed`,
    },
    { label: 'Directory fsyncs', value: storage.directorySyncs },
    { label: 'Rename retries', value: storage.renameRetries },
    { label: 'Delegation journals', value: describeDelegations(diagnostics) },
    { label: 'Request snapshots', value: describeRequestSnapshots(diagnostics) },
    { label: 'Main heap', value: `${mib(mainMemory.heapUsedBytes)} of ${mib(mainMemory.heapTotalBytes)}` },
    { label: 'Main RSS', value: mib(mainMemory.rssBytes) },
    ...diagnostics.processes.map((process, index) => ({
      label: `Process ${index + 1} (${process.type})`,
      value: `${(process.workingSetKb / 1024).toFixed(1)} MiB, peak ${(process.peakWorkingSetKb / 1024).toFixed(1)} MiB`,
    })),
    { label: 'Raw', value: JSON.stringify(diagnostics) },
  ];
}
