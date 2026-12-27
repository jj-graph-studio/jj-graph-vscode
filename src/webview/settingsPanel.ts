import type { BigToHostMessage, HostToBigMessage, SettingsData } from '../shared/messages';

export interface VsCodeApi<M> {
  postMessage(message: M): void;
}

const ICONS = {
  edit: 'M3 15l1-4L13 2l3 3-9 9z M11 4l3 3',
  remove: 'M4 4l8 8M12 4l-8 8',
  copy: 'M6 5h8v9H6z M3 11V2h8',
  fetch: 'M8 2v9M4 7l4 4 4-4M3 13h10',
  add: 'M8 3v10M3 8h10',
  rename: 'M3 5h10M8 2v12',
  reset: 'M3 7a5 5 0 1 1 1 5M3 3v4h4',
} as const;

type IconName = keyof typeof ICONS;

export function initSettingsPanel(
  api: VsCodeApi<BigToHostMessage>,
  canOpen: () => boolean,
): { isOpen(): boolean; handleMessage(m: HostToBigMessage): boolean } {
  const panel = document.getElementById('settingsPanel') as HTMLElement;
  const content = document.getElementById('settingsContent') as HTMLElement;
  let busy = false;
  let data: SettingsData | null = null;

  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    cls = '',
    text?: string,
  ): HTMLElementTagNameMap[K] => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  function button(title: string, icon: IconName, fn: () => void, withText = true): HTMLButtonElement {
    const b = el('button', 'setting-action');
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.disabled = busy;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'setting-icon');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', ICONS[icon]);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.4');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('stroke-linecap', 'round');
    svg.append(path);
    b.append(svg);
    if (withText) b.append(document.createTextNode(title));
    b.onclick = fn;
    return b;
  }

  function send(msg: BigToHostMessage) {
    if (busy) return;
    busy = true;
    render();
    api.postMessage(msg);
  }

  function render() {
    content.replaceChildren();
    if (!data) {
      content.append(el('p', 'muted', busy ? 'Loading settings…' : 'Settings unavailable'));
      return;
    }

    const users = el('section', 'settings-section');
    users.append(el('h3', '', 'User Details'));
    for (const [scope, title] of [
      ['repo', 'Repository'],
      ['global', 'Global'],
    ] as const) {
      const values = data[scope];
      const head = el('div', 'identity-head');
      head.append(el('strong', '', title));
      const states = (['user.name', 'user.email'] as const).map((k) => values[k]).filter(Boolean);
      head.append(
        el(
          'span',
          states.some((v) => !v!.overridden) ? 'active' : 'muted',
          !states.length
            ? 'Not set'
            : states.every((v) => v!.overridden)
              ? 'Overridden'
              : states.some((v) => v!.overridden)
                ? 'Partly active'
                : 'Active',
        ),
      );
      users.append(head);

      const grid = el('div', 'identity-grid');
      for (const [key, label] of [
        ['user.name', 'User Name:'],
        ['user.email', 'User Email:'],
      ] as const) {
        grid.append(el('span', 'muted', label), el('span', values[key] ? '' : 'muted', values[key]?.value ?? 'Not set'));
      }
      users.append(grid);

      const actions = el('div', 'settings-actions');
      actions.append(
        button('Edit', 'edit', () => send({ type: 'settingsIdentity', scope, action: 'edit' })),
        button(`Use Git ${scope === 'repo' ? 'Local' : 'Global'}`, 'copy', () =>
          send({ type: 'settingsIdentity', scope, action: 'copy' }),
        ),
      );
      if (states.length) {
        actions.append(button('Remove', 'remove', () => send({ type: 'settingsIdentity', scope, action: 'remove' })));
      }
      users.append(actions);
    }

    const effective = el('div', 'muted');
    effective.append(el('strong', '', 'Effective JJ identity'));
    for (const k of ['user.name', 'user.email'] as const) {
      const v = data.effective[k];
      effective.append(el('div', '', v ? `${v.value || 'Not set'} · ${v.source}` : 'Not set'));
    }
    users.append(effective);
    content.append(users);

    const section = el('section', 'settings-section');
    section.append(
      el('h3', '', 'Remote Configuration'),
      el('div', 'muted remote-note', 'Git backend · shared with Git when colocated'),
    );
    const header = el('div', 'remote-grid');
    for (const t of ['Remote', 'URL', 'Type', 'Action']) header.append(el('strong', '', t));
    section.append(header);

    for (const r of data.remotes) {
      for (const [type, urls] of [
        ['Fetch', r.fetch],
        ['Push', r.push],
      ] as const) {
        const row = el('div', 'remote-grid');
        const name = el('span', 'remote-name-cell', type === 'Fetch' ? r.name : '');
        name.title = r.name;
        row.append(name);
        const url = el('span', 'remote-url', urls.join(', '));
        url.title = urls.join('\n');
        row.append(url, el('span', 'muted', type));
        const acts = el('div', 'remote-actions');
        const doIt = (action: string) => send({ type: 'settingsRemote', name: r.name, action });
        if (type === 'Fetch') {
          acts.append(
            button('Fetch', 'fetch', () => doIt('fetch'), false),
            button('Edit Fetch URL', 'edit', () => doIt('fetchUrl'), false),
            button('Rename Remote', 'rename', () => doIt('rename'), false),
          );
        } else {
          acts.append(button('Edit Push URL', 'edit', () => doIt('pushUrl'), false));
          if (r.explicit) acts.append(button('Use Fetch URL', 'reset', () => doIt('resetPush'), false));
          acts.append(button('Remove Remote', 'remove', () => doIt('remove'), false));
        }
        row.append(acts);
        section.append(row);
      }
    }

    const actions = el('div', 'settings-actions');
    actions.append(button('Add Remote', 'add', () => send({ type: 'settingsRemote', action: 'add' })));
    section.append(actions);
    content.append(section);

    const advanced = el('div', 'settings-actions');
    advanced.append(button('Advanced Config', 'edit', () => send({ type: 'config' }), true));
    content.append(advanced);
  }

  document.getElementById('settings')!.onclick = () => {
    if (!canOpen()) return;
    if (!panel.hidden) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    busy = false;
    send({ type: 'settingsRead' });
  };
  document.getElementById('closeSettings')!.onclick = () => {
    panel.hidden = true;
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.hidden) {
      panel.hidden = true;
      e.preventDefault();
    }
  });

  return {
    isOpen: () => !panel.hidden,
    handleMessage(m: HostToBigMessage): boolean {
      if (m.type === 'settingsData') {
        data = m.data;
        busy = false;
        render();
        return true;
      }
      if (m.type === 'settingsError') {
        busy = false;
        render();
        content.prepend(el('p', 'settings-error', m.message));
        return true;
      }
      if (m.type === 'settingsDone') {
        busy = false;
        render();
        return true;
      }
      return false;
    },
  };
}
