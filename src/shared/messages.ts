import type { LaneRow } from './graph';

export type FileStatus = 'A' | 'M' | 'D' | 'R' | 'C';

export interface FileEntry {
  status: FileStatus;
  before: string;
  after: string;
  conflict?: boolean;
  conflictUnknown?: boolean;
  inherited?: boolean;
  added?: number;
  removed?: number;
}

export interface CommitDetails {
  id: string;
  change: string;
  parents: string[];
  author: string;
  email: string;
  date: string;
  committer: string;
  committerDate: string;
  bookmarks: string[];
  remotes: string[];
  description: string;
  files: FileEntry[];
  stats: { added: number; removed: number } | null;
}

export interface IdentityEntry {
  value: string;
  source: string;
  overridden: boolean;
}

export interface IdentityScope {
  'user.name'?: IdentityEntry;
  'user.email'?: IdentityEntry;
}

export interface RemoteConfig {
  name: string;
  fetch: string[];
  push: string[];
  explicit: boolean;
}

export interface SettingsData {
  repo: IdentityScope;
  global: IdentityScope;
  effective: IdentityScope;
  remotes: RemoteConfig[];
}

export interface BigGraphRowData {
  id: string;
  change: string;
  parents: string[];
  description: string;
  author: string;
  date: string;
  bookmarks: string;
  remotes: string;
  current: string;
  conflict: boolean;
  resolvedConflict: boolean;
}

export type BigGraphRow = LaneRow<BigGraphRowData>;

export interface MiniGraphRowData {
  id: string;
  parents: string[];
  current: boolean;
  conflict: boolean;
  resolvedConflict: boolean;
  bookmarks: string[];
  remotes: string[];
  description: string;
  historyHit?: boolean;
}

export type MiniGraphRow = LaneRow<MiniGraphRowData>;

export interface HistoryModeView {
  kind: 'file' | 'evolution';
  path: string;
  id?: string;
  shown: number;
  total: number;
  capped?: boolean;
  limit?: number;
  canBack?: boolean;
  error?: string;
}

export type TargetAction = 'squash' | 'rebase' | 'rebaseTree';

export interface TargetConfirmPayload {
  action?: TargetAction;
  source: string;
  sources?: string[];
  descendants?: string[];
  target: string;
  sourceLabel: string;
  targetLabel: string;
  sourceDescription: string;
  targetDescription: string;
  relation: string;
}

export type BigToHostMessage =
  | { type: 'refresh'; revset?: string }
  | { type: 'loadMore' }
  | { type: 'fetch' }
  | { type: 'history'; action: 'undo' | 'redo' }
  | { type: 'openDiff'; id: string }
  | { type: 'commitDetails'; id: string; token: number }
  | { type: 'detailFile'; id: string; index: number }
  | { type: 'action'; id: string; action: string }
  | { type: 'batch'; ids: string[]; action: string }
  | { type: 'merge'; ids: string[] }
  | { type: 'dragRebase'; ids: string[]; target: string }
  | { type: 'copyChanges'; ids: string[] }
  | { type: 'bookmarkAction'; id: string; name: string; remote: string | null; action: string }
  | { type: 'abandonConfirm'; confirm: boolean }
  | { type: 'squashTarget'; id: string }
  | { type: 'squashCancel' }
  | { type: 'squashConfirm'; confirm: boolean }
  | { type: 'settingsRead' }
  | { type: 'settingsIdentity'; scope: 'repo' | 'global'; action: 'edit' | 'copy' | 'remove' }
  | { type: 'settingsRemote'; action: string; name?: string }
  | { type: 'config' };

export type HostToBigMessage =
  | { type: 'rows'; rows: BigGraphRow[]; truncated: boolean; limit: number }
  | { type: 'refreshUnchanged' }
  | { type: 'error'; message: string }
  | { type: 'fetchBusy'; busy: boolean }
  | { type: 'commitDetails'; id: string; token: number; details?: CommitDetails; error?: string }
  | { type: 'abandonPreview'; ids: string[]; count: number }
  | { type: 'abandonClear' }
  | { type: 'squashStart'; id: string; ids: string[]; action: TargetAction }
  | ({ type: 'squashConfirmShow' } & TargetConfirmPayload)
  | { type: 'squashClear' }
  | { type: 'squashRetry' }
  | { type: 'mergeClear' }
  | { type: 'settingsData'; data: SettingsData }
  | { type: 'settingsError'; message: string }
  | { type: 'settingsDone' };

export type MiniToHostMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'loadMore' }
  | { type: 'cancel' }
  | { type: 'target'; id: string }
  | { type: 'fetch'; action: null; ids: string[]; folder: string | null }
  | { type: 'history'; action: 'undo' | 'redo'; ids: string[]; folder: string | null }
  | { type: 'openDiff'; action: null; ids: string[]; folder: string | null }
  | { type: 'action'; action: string; ids: string[]; folder: string | null }
  | { type: 'batch'; action: string; ids: string[]; folder: string | null }
  | { type: 'dragRebase'; action: null; ids: string[]; target: string; folder: string | null }
  | { type: 'historyExit' }
  | { type: 'historyMore' }
  | { type: 'historyDiff'; action?: null; ids: string[]; folder?: string | null }
  | { type: 'historyEvolution'; ids: string[]; folder?: string | null }
  | { type: 'historyCompare'; ids: string[]; folder?: string | null }
  | { type: 'historySplit'; ids: string[]; folder?: string | null };

export type HostToMiniMessage =
  | { type: 'rows'; folder: string; rows: MiniGraphRow[]; history?: HistoryModeView; truncated?: boolean; limit?: number }
  | { type: 'empty'; message: string }
  | { type: 'titleAction'; action: 'undo' | 'redo' | 'merge' | 'fetch' | 'refresh' }
  | { type: 'nativeStart'; ids: string[] }
  | { type: 'pickTarget'; ids: string[]; action: TargetAction }
  | { type: 'highlight'; ids: string[]; target?: string; abandon?: boolean }
  | { type: 'done' };
