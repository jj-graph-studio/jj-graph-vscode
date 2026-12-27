// Shared file decorations for SCM's virtual URIs and actual Explorer files.
import type { FileEntry, FileStatus } from './shared/messages';

export const labels: Record<FileStatus, string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
};

const colors: Record<FileStatus, string> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'added',
};

export interface DecorationSpec {
  badge: string;
  tooltip: string;
  color: string;
  propagate: boolean;
}

export function decorationSpec(
  entry: Pick<FileEntry, 'status' | 'conflict' | 'conflictUnknown'> | undefined,
  explorer = false,
): DecorationSpec | undefined {
  if (!entry || !labels[entry.status]) return undefined;
  const badge = entry.conflict ? '!' : entry.conflictUnknown ? '?' : entry.status;
  const tooltip = entry.conflict
    ? 'Unresolved conflict'
    : entry.conflictUnknown
      ? 'Conflict status unavailable'
      : labels[entry.status];
  return {
    badge,
    tooltip: explorer ? `JJ: ${tooltip}` : tooltip,
    color: entry.conflict
      ? 'gitDecoration.conflictingResourceForeground'
      : `gitDecoration.${colors[entry.status]}ResourceForeground`,
    propagate: explorer,
  };
}

export function changedKeys(
  before: ReadonlyMap<string, Pick<FileEntry, 'status' | 'conflict' | 'conflictUnknown'>>,
  after: ReadonlyMap<string, Pick<FileEntry, 'status' | 'conflict' | 'conflictUnknown'>>,
): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((k) => {
    const a = before.get(k);
    const b = after.get(k);
    return (
      a?.status !== b?.status ||
      a?.conflict !== b?.conflict ||
      a?.conflictUnknown !== b?.conflictUnknown
    );
  });
}
