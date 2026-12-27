# JJ Graph Studio

A visual Jujutsu (JJ) workflow, integrated into VS Code.

JJ Graph Studio is an experimental, personal VS Code extension for navigating and rewriting JJ revision history, managing working-copy changes, and using VS Code's native diff and merge editors.

![Interactive revision graph, commit details, Multi Diff and drag-and-drop rebase](docs/demo/revision-graph.gif)

## Features

### Interactive Revision Graph

Explore revision history in a full-size graph or in the compact **JJ History** view in Source Control. Inspect commit details, open file changes, navigate bookmarks, and drag changes onto a new parent to rebase them.

### Visual Merge

Select parent changes directly in the graph and create a merge change without leaving the editor.

![Selecting parent changes and creating a merge](docs/demo/visual-merge.gif)

### Move Changes Before and After

Move entire files or selected lines of supported text diffs into a new change immediately before or after the working copy. The Changes list and graph refresh after the operation.

![Moving selected lines from the Working Copy Multi Diff](docs/demo/move-selected-changes.gif)

### Integrated Source Control and Native Merge Editor

See the working copy, its description, changed files, and conflicts alongside the compact revision graph. Conflicted changes are marked in the graph and unresolved files appear in a separate **Conflicts** group, from which you can open VS Code's native Merge Editor.

![Rebasing in JJ History, detecting a conflict, and opening the native Merge Editor](docs/demo/conflict-resolution.gif)

### File History and Evolution (experimental)

Right-click a file in Explorer or Changes and choose **File History**. JJ History keeps the revision graph visible, marks matching commits, and opens read-only native file diffs in a preview tab. Navigate with the arrows or load older revisions. This mode follows the exact path, not automatic rename ancestry; merge comparisons are labeled first-parent comparisons.

Right-click a commit in either graph and choose **View Evolution**. Browse predecessor versions, compare snapshots in native diff editors, or split a compatible working-copy change at a saved snapshot. The split requires identical single parents, no conflicts, and no descendants, and checks the resulting contents. Comparisons across rebases are explicitly labeled snapshot comparisons rather than interdiffs.

### More Tools

- Bookmarks and working-copy indicators in the revision graph.
- Selective Fetch from either graph: choose a remote, list its live branches, and select one or more to fetch. Requires Git CLI for branch discovery; JJ performs the actual fetch. Push remains per bookmark.
- Native single-file and multi-file diffs.
- Native editor gutter change indicators and inline Quick Diff against the JJ working-copy parent, including unsaved edits to tracked files. Multi-parent working copies and unresolved conflicts are excluded. Toggle with `jjGraphStudio.editorChangeDecorations`.
- Native Explorer file status badges and colors from JJ working-copy changes, independent of the built-in Git repository view. Toggle with `jjGraphStudio.explorerDecorations` if another provider supplies decorations.
- Edit, describe, new, rebase, squash, duplicate, merge, abandon, undo and redo.
- Immediate refresh after operations, with periodic refresh while idle.

All demonstrations use a fictional sample repository.

## Getting Started

1. Install [Jujutsu](https://jj-vcs.github.io/jj/latest/install-and-setup/) and ensure `jj` is on your PATH.
2. Open a JJ workspace in VS Code.
3. Run **JJ Graph Studio: Open Graph**, or open Source Control to use **JJ History** and **Changes**.

## 100% AI-generated code, 100% human preferences

The implementation of this extension is entirely AI-generated. The design decisions, workflow preferences, feedback, and hands-on testing come from a human who wanted a better tool for their own daily JJ workflow.

This is a personal project, not a commercial product or an official Jujutsu or VS Code extension.

### Issues and maintenance

Issues, bug reports, and suggestions are welcome. However, opening an issue does not mean it will be fixed. I work on this project when I have time, when something matters to my workflow, or simply when I feel like it.

There is no guaranteed response time, maintenance schedule, feature roadmap, or commitment to ongoing support. Please do not include private repository contents, credentials, or other sensitive information in bug reports.

### Use at your own risk

This extension is experimental and provided as-is, without warranty. It can modify and rewrite repository history, discard file changes, and interact with remote bookmarks. Bugs, unexpected behavior, and data loss are possible.

Keep backups of important work, review destructive operations carefully, and try unfamiliar operations in a disposable repository first. Do not rely on this extension as your only means of recovering important data.

## Acknowledgements

JJ Graph Studio draws inspiration from [Git Graph](https://github.com/mhutchie/vscode-git-graph) by mhutchie, particularly its visual commit history, graph navigation, and context-menu workflows. This project was developed separately for Jujutsu and is not a fork of Git Graph or an official continuation of it.

The original Git Graph repository changed its license in 2019. Its historical MIT-licensed revision ([4af8583](https://github.com/mhutchie/vscode-git-graph/tree/4af8583)) and VS Code's MIT-licensed source are acknowledged in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). This acknowledgement does not grant rights to later restrictively licensed Git Graph code.

## License

The project's own contributions are offered under the [MIT License](LICENSE), to the extent copyright or other licensable rights exist. Third-party material remains subject to its respective terms.

## Development

Run `npm install`, `npm run typecheck`, `npm test`, and press F5. Run `npm run package -- --allow-missing-repository` to build a VSIX. Install via Extensions > Install from VSIX. The GitHub Actions build uploads a VSIX artifact on success.

JJ CLI compatibility, platform-specific behavior, and graphical integration still need broader real-world verification. Automated tests do not cover every possible repository state.
