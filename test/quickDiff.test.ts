import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { baselineKey, baselinePlan, createQuickDiff } from '../src/quickDiff';
import type { FileEntry } from '../src/shared/messages';

const parent = 'a'.repeat(40);
const next = 'b'.repeat(40);

test('quick diff plans modified, added, renamed, copied and clean paths', () => {
  const entries: FileEntry[] = [
    { status: 'M', before: 'm', after: 'm' },
    { status: 'A', before: '', after: 'a' },
    { status: 'R', before: 'old', after: 'new' },
    { status: 'C', before: 'm', after: 'copy' },
  ];
  assert.deepEqual(baselinePlan(parent, 'm', entries), { parent, p: 'm', empty: false });
  assert.deepEqual(baselinePlan(parent, 'a', entries), { parent, p: 'a', empty: true });
  assert.deepEqual(baselinePlan(parent, 'new', entries), { parent, p: 'old', empty: false });
  assert.deepEqual(baselinePlan(parent, 'copy', entries), { parent, p: 'copy', empty: true });
  assert.deepEqual(baselinePlan(parent, 'clean', entries), { parent, p: 'clean', empty: false, check: true });
});

test('unknown or conflicting base is never used as a normal diff', () => {
  assert.equal(baselinePlan('', 'f', []), null);
  for (const e of [
    { status: 'M' as const, conflict: true },
    { status: 'M' as const, conflictUnknown: true },
    { status: 'D' as const },
  ]) {
    assert.equal(baselinePlan(parent, 'f', [{ before: 'f', after: '', ...e }]), null);
  }
});

test('base invalidation tracks parents even when status list is unchanged', () => {
  const e: FileEntry[] = [{ status: 'M', before: 'f', after: 'f' }];
  assert.notEqual(baselineKey({ parents: [parent] }, e), baselineKey({ parents: [next] }, e));
  assert.equal(baselineKey({ id: 'a', parents: [parent] }, e), baselineKey({ id: 'b', parents: [parent] }, e));
  assert.notEqual(baselineKey({ parents: [parent] }, e), baselineKey({ parents: [parent] }, []));
});

test('stable quick diff URI updates after parent changes and excludes ignored files', async () => {
  const root = path.resolve('quick-diff-test');
  interface MockUri {
    fsPath: string;
    scheme: string;
    query: string;
    authority: string;
    with(o: { scheme?: string; query?: string; authority?: string; fragment?: string }): MockUri;
    toString(): string;
  }
  const makeUri = (fsPath: string, scheme = 'file', query = '', authority = ''): MockUri => ({
    fsPath,
    scheme,
    query,
    authority,
    with(o) {
      return makeUri(fsPath, o.scheme ?? scheme, o.query ?? query, o.authority ?? authority);
    },
    toString() {
      return `${scheme}:${authority}:${fsPath}?${query}`;
    },
  });

  const events: string[] = [];
  const calls: Array<readonly string[]> = [];
  let provider!: { provideTextDocumentContent(uri: MockUri): Promise<string> };

  const vscodeMock = {
    EventEmitter: class {
      event = () => {};
      fire(u: MockUri) {
        events.push(u.toString());
      }
      dispose() {}
    },
    workspace: {
      isTrusted: true,
      textDocuments: [],
      getConfiguration: () => ({ get: () => true }),
      registerTextDocumentContentProvider: (_: string, p: typeof provider) => {
        provider = p;
        return { dispose() {} };
      },
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
  };

  const q = createQuickDiff(
    vscodeMock as unknown as typeof import('vscode'),
    { subscriptions: [] },
    {
      safePath: (r, p) => {
        if (!p || p === '..' || p.startsWith('../')) throw Error('outside');
        return path.join(r, p);
      },
      jj: async (_r, args) => {
        calls.push(args);
        if (args.includes('list')) return args.at(-1) === 'file:"clean"' ? 'clean\x1e' : '';
        return args[args.indexOf('-r') + 1];
      },
    },
  );

  const scm: { quickDiffProvider?: { provideOriginalResource(uri: MockUri): Promise<MockUri | undefined> } } = {};
  const m = q.attach(
    root,
    makeUri(root) as unknown as import('vscode').Uri,
    scm as unknown as import('vscode').SourceControl,
  );
  q.update(m, { parents: [parent] }, [{ status: 'M', before: 'f', after: 'f' }]);

  const uri = makeUri(path.join(root, 'f'));
  const original = await scm.quickDiffProvider!.provideOriginalResource(uri);
  assert.ok(original);
  assert.equal(await provider.provideTextDocumentContent(original), parent);
  assert.equal(await scm.quickDiffProvider!.provideOriginalResource(makeUri(path.join(root, 'ignored'))), undefined);

  const clean = makeUri(path.join(root, 'clean'));
  assert.ok(await scm.quickDiffProvider!.provideOriginalResource(clean));
  assert.ok(await scm.quickDiffProvider!.provideOriginalResource(clean));
  assert.equal(calls.filter((args) => args.includes('list') && args.at(-1) === 'file:"clean"').length, 1);

  q.update(m, { parents: [next] }, [{ status: 'M', before: 'f', after: 'f' }]);
  assert.ok(events.includes(original.toString()));
  assert.equal((await scm.quickDiffProvider!.provideOriginalResource(uri))?.toString(), original.toString());
  assert.equal(await provider.provideTextDocumentContent(original), next);

  q.update(m, { parents: [parent, next] }, []);
  assert.equal(await scm.quickDiffProvider!.provideOriginalResource(uri), undefined);
});
