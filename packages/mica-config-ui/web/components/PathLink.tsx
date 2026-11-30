import { useRef, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { openPathInEditor, revealPath, supportsPathEditor, supportsPathReveal } from '../api.js';
import { appIcons } from '../icons.js';
import type { ConfigWebPathAction } from '../../src/shared/types.js';
import { ArcoPopover } from './ArcoSettings.js';
import { MenuItem, MenuList } from './ActionMenu.js';

type PathMenuAction = {
  key: string;
  label: string;
  Icon: LucideIcon;
  run(): Promise<ConfigWebPathAction>;
};

/**
 * 页面上一个路径（插件日志这种）：单击选择怎么打开，⌘ / Ctrl 点击直接进编辑器。
 *
 * 手感与对话区里的路径链接（`apps/desktop` 的 `PathToken`）一致——同一个应用里点两处
 * 路径不该是两种行为。但这里只在配置页跑，两个动作都由宿主提供：`revealPath` 交给
 * 系统文件管理器，`openPathInEditor` 交给宿主自己的编辑器。宿主没有哪个能力，就少哪个
 * 选项；两样都没有（浏览器宿主）时这段文字退回纯文本——点了没反应比不可点更糟。
 *
 * Arco 将菜单挂到共享主题容器，避开单行省略造成的裁切。
 */
export function PathLink({ path, text }: { path: string; text?: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const FolderIcon = appIcons.folder;
  const EditorIcon = appIcons.config;

  const actions: PathMenuAction[] = [];
  if (supportsPathReveal()) {
    actions.push({
      key: 'reveal',
      label: '在 Finder 中打开',
      Icon: FolderIcon,
      run: () => revealPath(path),
    });
  }
  if (supportsPathEditor()) {
    actions.push({
      key: 'editor',
      label: '在 Mica 中打开',
      Icon: EditorIcon,
      run: () => openPathInEditor(path),
    });
  }
  if (actions.length === 0) return <>{text ?? path}</>;
  const editorAction = actions.find((action) => action.key === 'editor');

  function changeVisibility(visible: boolean) {
    setOpen(visible);
    setError(null);
  }

  function closeAndRestoreFocus() {
    changeVisibility(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  async function run(action: PathMenuAction) {
    if (pending) return;
    setPending(true);
    try {
      const result = await action.run();
      if (result?.ok === false) {
        // 打不开就把原因留在原处（日志文件今天还没写是最常见的一种），
        // 关掉浮层只会让人以为点了没反应。
        setOpen(true);
        setError(result.error || '打不开这个路径');
        return;
      }
      changeVisibility(false);
    } catch (runError) {
      setOpen(true);
      setError(runError instanceof Error ? runError.message : String(runError));
    } finally {
      setPending(false);
    }
  }

  return (
    <ArcoPopover
      className="mica-menu-popover"
      position="bl"
      popupVisible={open}
      onVisibleChange={changeVisibility}
      // The link owns click and contextmenu so modifier-click can bypass the popup.
      trigger={[]}
      escToClose
      triggerProps={{ showArrow: false, popupAlign: { top: 4, bottom: 4 }, containerScrollToClose: true }}
      style={{ width: 'min(208px, calc(100vw - 16px))' }}
      content={
        <MenuList aria-label="选择打开方式" onClose={closeAndRestoreFocus} autoFocus>
          {error ? (
            <div className="path-menu-error" role="alert">
              {error}
            </div>
          ) : null}
          {actions.map((action) => (
            <MenuItem
              key={action.key}
              icon={<action.Icon />}
              disabled={pending}
              onClick={() => void run(action)}
            >
              <span className="mica-menu-label">{action.label}</span>
            </MenuItem>
          ))}
        </MenuList>
      }
    >
      <button
        ref={triggerRef}
        type="button"
        className="path-link"
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          editorAction ? `${path}\n单击选择打开方式，⌘ / Ctrl 点击直接在 Mica 中打开` : `${path}\n单击选择打开方式`
        }
        onClick={(event) => {
          if ((event.metaKey || event.ctrlKey) && editorAction) {
            void run(editorAction);
            return;
          }
          changeVisibility(!open);
        }}
        onContextMenu={(event) => {
          // 右键也给同一份选择，和对话区路径一致
          event.preventDefault();
          changeVisibility(true);
        }}
      >
        {text ?? path}
      </button>
    </ArcoPopover>
  );
}
