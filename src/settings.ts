import * as vscode from 'vscode';
import { type GitRunner, type JjRunner, NETWORK_TIMEOUT } from './jjClient';
import type { IdentityScope, RemoteConfig, SettingsData } from './shared/messages';

const keys = ['user.name', 'user.email'] as const;
type IdentityKey = (typeof keys)[number];

const scopeFlag = (scope: 'repo' | 'global'): string => (scope === 'repo' ? '--repo' : '--user');
const clean = (s: string): string => String(s).replace(/\r?\n$/, '');

async function readIdentity(jj: JjRunner, scope?: 'repo' | 'global'): Promise<IdentityScope> {
  const args = [
    '--ignore-working-copy',
    'config',
    'list',
    scope ? scopeFlag(scope) : '--include-defaults',
    '--include-overridden',
    '-T',
    'if(name == "user.name" || name == "user.email", name ++ "\\x1f" ++ value.as_string() ++ "\\x1f" ++ source ++ "\\x1f" ++ if(overridden,"yes","no") ++ "\\x1e")',
    'user',
  ];
  const raw = await jj(args);
  const result: IdentityScope = {};
  for (const row of raw.split('\x1e').filter(Boolean)) {
    const [key, value, source, overridden] = row.split('\x1f');
    if ((key === 'user.name' || key === 'user.email') && (!result[key] || overridden === 'no')) {
      result[key] = { value, source, overridden: overridden === 'yes' };
    }
  }
  return result;
}

async function gitConfig(git: GitRunner, scope: string, key: string): Promise<string | null> {
  try {
    return clean(await git(['config', scope, '--get', key]));
  } catch (e: unknown) {
    const err = e as { code?: number; stderr?: string };
    if (err.code === 1 && !err.stderr) return null;
    throw e;
  }
}

const validName = (s: unknown): s is string =>
  typeof s === 'string' && s.length > 0 && !s.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(s);
const validValue = (s: unknown): s is string =>
  typeof s === 'string' && s.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(s);
const displayUrl = (s: string): string => s.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[credentials]@');

export interface SettingsController {
  read(): Promise<SettingsData>;
  updateIdentity(m: { scope: 'repo' | 'global'; action: string }): Promise<void>;
  updateRemote(m: { action: string; name?: string }): Promise<void>;
}

export function createSettings(jj: JjRunner, git: GitRunner): SettingsController {
  async function backend(): Promise<GitRunner> {
    const root = (await jj(['--ignore-working-copy', 'git', 'root'])).trim();
    return (args, opts) => git(['--git-dir', root, ...args], opts);
  }

  async function remotes(g: GitRunner): Promise<RemoteConfig[]> {
    const names = (await g(['remote'])).split(/\r?\n/).filter(Boolean);
    return Promise.all(
      names.map(async (name) => {
        const fetch = (await g(['remote', 'get-url', '--all', name])).split(/\r?\n/).filter(Boolean);
        const push = (await g(['remote', 'get-url', '--push', '--all', name])).split(/\r?\n/).filter(Boolean);
        const explicit = await gitConfig(g, '--local', `remote.${name}.pushurl`);
        return { name, fetch, push, explicit: explicit !== null };
      }),
    );
  }

  async function read(): Promise<SettingsData> {
    const [repo, global, effective] = await Promise.all([
      readIdentity(jj, 'repo'),
      readIdentity(jj, 'global'),
      readIdentity(jj),
    ]);
    for (const values of [repo, global]) {
      for (const k of keys) {
        if (values[k]) {
          values[k]!.overridden = !(
            effective[k] &&
            effective[k]!.source === values[k]!.source &&
            effective[k]!.value === values[k]!.value
          );
        }
      }
    }
    const g = await backend();
    const list = await remotes(g);
    return {
      repo,
      global,
      effective,
      remotes: list.map((r) => ({
        ...r,
        fetch: r.fetch.map(displayUrl),
        push: r.push.map(displayUrl),
      })),
    };
  }

  async function updateIdentity(m: { scope: 'repo' | 'global'; action: string }): Promise<void> {
    if (m.scope !== 'repo' && m.scope !== 'global') throw Error('Invalid config scope');
    const scope = m.scope;
    const f = scopeFlag(scope);
    const old = await readIdentity(jj, scope);

    if (m.action === 'remove') {
      if (!keys.some((k) => old[k])) return;
      if (
        (await vscode.window.showWarningMessage(
          `Remove JJ ${scope === 'repo' ? 'repository' : 'global'} identity?`,
          { modal: true, detail: 'Removes only user.name and user.email at this scope.' },
          'Remove',
        )) !== 'Remove'
      ) {
        return;
      }
      for (const k of keys) if (old[k]) await jj(['config', 'unset', f, k]);
      return;
    }

    let values: string[] = [];
    if (m.action === 'copy') {
      const g = await backend();
      const raw = await Promise.all(keys.map((k) => gitConfig(g, scope === 'repo' ? '--local' : '--global', k)));
      if (!raw.every(validValue)) {
        throw Error(`Git ${scope === 'repo' ? 'local' : 'global'} name and email must both be configured first.`);
      }
      values = raw;
      if (
        (await vscode.window.showInformationMessage(
          'Copy Git identity to JJ?',
          {
            modal: true,
            detail: `${values.join('\n')}\n\nOne-time copy. Future Git config changes are not synchronized.`,
          },
          'Copy',
        )) !== 'Copy'
      ) {
        return;
      }
    } else if (m.action === 'edit') {
      const effective = await readIdentity(jj);
      for (const k of keys) {
        const value = await vscode.window.showInputBox({
          title: `JJ ${scope === 'repo' ? 'Repository' : 'Global'} Identity`,
          prompt: k === 'user.name' ? 'User Name' : 'User Email',
          value: old[k]?.value ?? effective[k]?.value ?? '',
          validateInput: (v) => (validValue(v) ? undefined : 'Enter a non-empty value'),
        });
        if (value === undefined) return;
        values.push(value);
      }
    } else {
      throw Error('Invalid identity action');
    }

    // Explicit TOML string prevents names that look like booleans or numbers being stored as non-strings.
    for (let i = 0; i < keys.length; i++) {
      await jj(['config', 'set', f, keys[i] as IdentityKey, JSON.stringify(values[i])]);
    }
  }

  async function updateRemote(m: { action: string; name?: string }): Promise<void> {
    const g = await backend();
    const list = await remotes(g);
    const ask = (title: string, value = '', validate: (v: string) => boolean = validValue) =>
      vscode.window.showInputBox({
        title,
        value,
        validateInput: (v) => (validate(v) ? undefined : 'Enter a valid value'),
      });

    if (m.action === 'add') {
      const name = await ask('Remote Name', '', (s) => validName(s) && s !== 'git' && !list.some((r) => r.name === s));
      if (name === undefined) return;
      const url = await ask('Fetch URL');
      if (url === undefined) return;
      await jj(['git', 'remote', 'add', '--', name, url]);
      return;
    }

    const r = list.find((item) => item.name === m.name);
    if (!r || !validName(r.name) || r.name === 'git') throw Error('Remote not found');

    if (m.action === 'fetch') {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Fetching ${r.name}` },
        () => jj(['git', 'fetch', '--remote', `exact:${r.name}`], { timeout: NETWORK_TIMEOUT }),
      );
      return;
    }
    if (m.action === 'remove') {
      if (
        (await vscode.window.showWarningMessage(
          `Remove remote ${r.name}?`,
          {
            modal: true,
            detail:
              'Removes the local remote configuration and its remote bookmarks. Does not delete branches on the server.',
          },
          'Remove',
        )) === 'Remove'
      ) {
        await jj(['git', 'remote', 'remove', '--', r.name]);
      }
      return;
    }
    if (m.action === 'rename') {
      const name = await ask(
        'Rename Remote',
        r.name,
        (s) => validName(s) && s !== 'git' && (s === r.name || !list.some((item) => item.name === s)),
      );
      if (name && name !== r.name) await jj(['git', 'remote', 'rename', '--', r.name, name]);
      return;
    }
    if (m.action === 'fetchUrl' || m.action === 'pushUrl') {
      const push = m.action === 'pushUrl';
      if ((push ? r.push : r.fetch).length !== 1) {
        throw Error('Multiple URLs configured. Edit them using Git config directly.');
      }
      const url = await ask(push ? 'Push URL' : 'Fetch URL', (push ? r.push : r.fetch)[0]);
      if (url === undefined) return;
      await jj(['git', 'remote', 'set-url', ...(push ? ['--push', url, '--', r.name] : ['--', r.name, url])]);
      return;
    }
    if (m.action === 'resetPush') {
      if (!r.explicit) return;
      if ((await vscode.window.showInformationMessage('Use Fetch URL for push?', { modal: true }, 'Reset')) !== 'Reset') {
        return;
      }
      await g(['config', '--local', '--unset-all', `remote.${r.name}.pushurl`]);
      return;
    }
    throw Error('Unknown remote action');
  }

  return { read, updateIdentity, updateRemote };
}
