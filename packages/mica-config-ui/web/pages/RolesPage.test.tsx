import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { ConfigWebRolesDetails } from '../../src/shared/types.js';
import { writeDefaultRole } from '../api.js';
import { ROLE_LABELS } from '../labels.js';
import { RolesPage } from './RolesPage.js';

const state = vi.hoisted(() => ({ values: [] as unknown[], schedule: vi.fn(), setState: vi.fn() }));

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: () => [state.values.shift(), state.setState],
  useMemo: (factory: () => unknown) => factory(),
  useEffect: () => undefined,
  useRef: (value: unknown) => ({ current: value }),
}));
vi.mock('../useAutoSave.js', () => ({
  useAutoSave: () => ({ schedule: state.schedule, flush: vi.fn(), clearError: vi.fn() }),
}));
vi.mock('../components/DialogHost.js', () => ({ confirmDialog: vi.fn(), promptDialog: vi.fn() }));
vi.mock('../api.js', () => ({
  createRole: vi.fn(),
  deleteRole: vi.fn(),
  readRolesDetails: vi.fn(),
  writeDefaultRole: vi.fn(),
  writeRole: vi.fn(),
}));
vi.mock('../components/PageFrame.js', () => ({
  PageFrame: ({ description, actions, children }: { description: string; actions: ReactNode; children: ReactNode }) => (
    <main>
      <p>{description}</p>
      {actions}
      {children}
    </main>
  ),
}));
vi.mock('../components/Ui.js', () => ({
  Alert: ({ message }: { message: string }) => <p>{message}</p>,
  Button: ({
    children,
    onClick,
    disabled,
    title,
  }: {
    children: ReactNode;
    onClick: () => void;
    disabled?: boolean;
    title?: string;
  }) => (
    <button onClick={onClick} disabled={disabled} title={title}>
      {children}
    </button>
  ),
  Empty: () => null,
  SaveStatus: () => null,
  Tag: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock('../components/TextEditor.js', () => ({
  TextEditor: ({ value, readOnly, ariaLabel }: { value: string; readOnly: boolean; ariaLabel: string }) => (
    <textarea value={value} readOnly={readOnly} aria-label={ariaLabel} onChange={() => undefined} />
  ),
}));

const details: ConfigWebRolesDetails = {
  root: '/isolated/role',
  defaultRole: 'default',
  roles: [
    { name: 'default', content: 'Common rules.', builtIn: true },
    { name: 'reviewer', content: 'Review carefully.', builtIn: false },
  ],
};

function page(name: string) {
  state.values = [details, name, details.roles.find((role) => role.name === name)!.content, false, false, null];
  return RolesPage();
}

function elements(node: ReactNode, matches: (element: ReactElement) => boolean): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap((child) => elements(child, matches));
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<{ children?: ReactNode }>;
  return [...(matches(element) ? [element] : []), ...elements(element.props.children, matches)];
}

beforeEach(() => {
  state.schedule.mockReset();
  state.setState.mockReset();
  vi.mocked(writeDefaultRole).mockReset();
  vi.mocked(writeDefaultRole).mockResolvedValue(details);
});

afterEach(() => vi.unstubAllGlobals());

function editorIn(root: ReactNode) {
  return elements(
    root,
    (node) =>
      typeof node.props === 'object' &&
      node.props !== null &&
      (node.props as { language?: string }).language === 'markdown',
  )[0]!;
}

describe('Roles page prompt layers', () => {
  it('keeps default visible and read-only, with a default marker and no copy action', () => {
    const root = page('default');
    const html = renderToStaticMarkup(root);
    expect(html).toContain('default');
    expect(html).toContain(ROLE_LABELS.defaultTag);
    expect(html).toContain(ROLE_LABELS.readOnly);
    expect(html).not.toContain('复制正文');
    expect(html).not.toContain('删除');
    const editor = editorIn(root);
    expect((editor.props as { readOnly: boolean; ariaLabel: string }).readOnly).toBe(true);
    expect((editor.props as { readOnly: boolean; ariaLabel: string }).ariaLabel).toBe(ROLE_LABELS.defaultPrompt);
    (editor.props as { onChange: (value: string) => void }).onChange('Override');
    expect(state.schedule).not.toHaveBeenCalled();
    expect(state.setState).not.toHaveBeenCalled();
  });

  it('edits only the custom role body and offers making it the default', async () => {
    const root = page('reviewer');
    const html = renderToStaticMarkup(root);
    expect(html).toContain(ROLE_LABELS.setDefault);
    expect(html).toContain('Review carefully.');
    expect(html).not.toContain('Common rules.');
    expect(html).toContain('删除');
    const editor = editorIn(root);
    expect((editor.props as { readOnly: boolean; ariaLabel: string }).readOnly).toBe(false);
    expect((editor.props as { readOnly: boolean; ariaLabel: string }).ariaLabel).toBe('Role reviewer');
    (editor.props as { onChange: (value: string) => void }).onChange('New role body.');
    expect(state.schedule).toHaveBeenCalledWith({ name: 'reviewer', content: 'New role body.' });
    const button = elements(root, (node) => (node.props as { children?: unknown }).children === ROLE_LABELS.setDefault)[0]!;
    await (button.props as { onClick: () => void }).onClick();
    await Promise.resolve();
    expect(writeDefaultRole).toHaveBeenCalledWith('reviewer');
  });
});
