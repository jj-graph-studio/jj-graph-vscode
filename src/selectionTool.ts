// Standalone helper invoked by JJ as a custom merge-tool with temporary
// original and modified trees. It never imports VS Code and never edits the
// user's actual working-copy file.
import fs from 'node:fs/promises';
import path from 'node:path';

export interface SelectionPlan {
  path: string;
  added?: boolean;
  before: string;
  after: string;
  selected: string;
}

export async function checkedFile(root: string, p: string, absent = false): Promise<string> {
  if (
    !p ||
    p.includes('\\') ||
    p.includes('\0') ||
    p.split('/').some((s) => !s || s === '.' || s === '..') ||
    path.isAbsolute(p)
  ) {
    throw Error('Invalid file path.');
  }
  const base = await fs.realpath(root);
  const file = path.resolve(base, p);
  const rel = path.relative(base, file);
  if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) {
    throw Error('Path outside diff directory.');
  }
  if (absent) {
    // Verify missing parent-side file rather than accepting an arbitrary
    // read error as an empty file. Reject symlinks and path aliases.
    let dir = base;
    for (const part of p.split('/').slice(0, -1)) {
      dir = path.join(dir, part);
      let stat;
      try {
        stat = await fs.lstat(dir);
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return file;
        throw e;
      }
      if (!stat.isDirectory() || (await fs.realpath(dir)) !== dir) {
        throw Error('Invalid original directory.');
      }
    }
    try {
      await fs.lstat(file);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return file;
      throw e;
    }
    throw Error('Expected a newly added file, but the original exists.');
  }
  const st = await fs.lstat(file);
  const real = await fs.realpath(file);
  if (!st.isFile() || real !== file) throw Error('Only regular files are supported.');
  return file;
}

export async function runTool(planFile: string, left: string, right: string): Promise<void> {
  const plan = JSON.parse(await fs.readFile(planFile, 'utf8')) as SelectionPlan;
  const added = plan.added === true;
  const a = await checkedFile(left, plan.path, added);
  const b = await checkedFile(right, plan.path);
  if (a === b) throw Error('Diff directories must differ.');
  const [oldBytes, newBytes] = await Promise.all([
    added ? Buffer.alloc(0) : fs.readFile(a),
    fs.readFile(b),
  ]);
  if (
    !oldBytes.equals(Buffer.from(plan.before, 'base64')) ||
    !newBytes.equals(Buffer.from(plan.after, 'base64'))
  ) {
    throw Error('JJ diff changed since selection; no changes applied.');
  }
  await fs.writeFile(b, Buffer.from(plan.selected, 'base64'));
  await fs.writeFile(`${planFile}.applied`, 'ok', { mode: 0o600 });
}

if (require.main === module) {
  const [planFile, left, right] = process.argv.slice(2);
  runTool(planFile, left, right).catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
}
