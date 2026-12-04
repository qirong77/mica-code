import { useId, useState } from 'react'
import { Button, Input, SettingRow, SettingsGroup, Switch } from '@mica-config-ui/web'
import { IconFolderOpen, IconFolderPlus, IconFolders, IconX } from '@tabler/icons-react'
import { ModalShell } from './chat-modal'
import { DirectoryPicker } from './CwdPicker'
import { normalizeCwd } from './cwd-recents'
import { workspaceDraftError, workspaceDraftFrom, workspacePayload } from './workspace-model'

/**
 * 新建 / 编辑工作区。
 *
 * 只做「一组目录 + 一段默认 prompt」这件事：
 * - 第一个目录是主目录，会话的 cwd 就是它，工作区靠它与会话绑定；
 * - 默认 prompt 是**插入输入框**的文本（选了工作区时填进去，不自动发送），不是系统提示词；
 * - AGENT.md 默认不读，开关打开才按目录去读。
 *
 * 校验规则在宿主（`packages/mica-config/workspaces.ts`），这里只挡空名字 / 空目录，
 * 其余错误原样显示宿主回的那句话。
 */
export function WorkspaceEditor({ workspace = null, fallbackPath = '', onClose, onSave }) {
  const [draft, setDraft] = useState(() => workspaceDraftFrom(workspace, { fallbackPath }))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [picking, setPicking] = useState(null)
  const nameId = useId()
  const promptId = useId()
  const agentId = useId()
  const editing = Boolean(workspace?.id)

  const patch = (next) => {
    setError('')
    setDraft((current) => ({ ...current, ...next }))
  }
  const setPath = (index, value) =>
    patch({ paths: draft.paths.map((path, i) => (i === index ? value : path)) })
  const addPath = (value = '') => patch({ paths: [...draft.paths, value] })
  const removePath = (index) => patch({ paths: draft.paths.filter((_, i) => i !== index) })

  const submit = async () => {
    const message = workspaceDraftError(draft)
    if (message) {
      setError(message)
      return
    }
    setSaving(true)
    setError('')
    try {
      const result = await onSave(workspacePayload(draft))
      if (result?.ok === false) setError(result.error || '保存失败')
      else onClose()
    } catch (err) {
      setError(err?.message || String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalShell
      title={editing ? '编辑工作区' : '新建工作区'}
      icon={<IconFolders size={15} />}
      subtitle="一个工作区可以挂多个目录；会话从主目录开始"
      className="workspace-editor-modal"
      onClose={onClose}
      footer={
        <>
          <span className="workspace-editor-foot-spacer" />
          <Button size="compact" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button variant="accent" size="compact" loading={saving} onClick={submit}>
            {saving ? '保存中…' : '保存'}
          </Button>
        </>
      }
    >
      <div className="mica-config-ui is-embed workspace-editor">
        <SettingsGroup title="名称">
          <SettingRow label="工作区名字" htmlFor={nameId}>
            <Input
              id={nameId}
              value={draft.name}
              placeholder="比如：两个仓库"
              autoFocus
              onChange={(value) => patch({ name: value })}
            />
          </SettingRow>
        </SettingsGroup>

        <SettingsGroup
          title="目录"
          description="第一个是主目录：会话的工作目录就是它，工作区按它与会话绑定。"
        >
          <div className="workspace-path-list">
            {draft.paths.map((path, index) => (
              <div className="workspace-path-row" key={index}>
                <span className="workspace-path-index" title={index === 0 ? '主目录' : '附加目录'}>
                  {index === 0 ? '主' : index + 1}
                </span>
                <Input
                  value={path}
                  spellCheck={false}
                  aria-label={index === 0 ? '主目录' : `附加目录 ${index}`}
                  placeholder="/Users/name/project"
                  onChange={(value) => setPath(index, value)}
                />
                <Button
                  size="compact"
                  variant="ghost"
                  title="选择文件夹"
                  ariaLabel="选择文件夹"
                  icon={<IconFolderOpen size={14} />}
                  onClick={() => setPicking(index)}
                />
                <Button
                  size="compact"
                  variant="ghost"
                  title="移除这个目录"
                  ariaLabel="移除这个目录"
                  disabled={draft.paths.length <= 1}
                  icon={<IconX size={14} />}
                  onClick={() => removePath(index)}
                />
              </div>
            ))}
          </div>
          <div className="workspace-path-add">
            <Button
              size="compact"
              variant="ghost"
              icon={<IconFolderPlus size={14} />}
              onClick={() => addPath()}
            >
              添加目录
            </Button>
          </div>
        </SettingsGroup>

        <SettingsGroup
          title="默认 prompt"
          description="选这个工作区（或在这个工作区里新建会话）时，把它插进输入框；不会自动发送。"
        >
          <Input.TextArea
            id={promptId}
            value={draft.prompt}
            autoSize={{ minRows: 3, maxRows: 8 }}
            placeholder="比如：这次要同时改 mica-code 与 qirong-application，先各自看一遍改动范围"
            aria-label="默认 prompt"
            onChange={(value) => patch({ prompt: value })}
          />
          <p className="workspace-editor-hint">
            工作区自己的角色说明也写在这里：默认不读目录里的 AGENT.md。
          </p>
        </SettingsGroup>

        <SettingsGroup title="项目规则">
          <SettingRow
            wide
            label="读取 AGENT.md"
            htmlFor={agentId}
            hint="打开后按目录读取 AGENT.md / AGENTS.md 并拼进系统提示词；默认关闭，工作区只按上面的默认 prompt 和你的输入工作。"
          >
            <Switch
              id={agentId}
              checked={draft.readProjectInstructions}
              label="读取 AGENT.md"
              onChange={(checked) => patch({ readProjectInstructions: checked })}
            />
          </SettingRow>
        </SettingsGroup>

        {error ? (
          <p role="alert" className="workspace-editor-error">
            {error}
          </p>
        ) : null}
      </div>
      {picking !== null && (
        <DirectoryPicker
          initialPath={normalizeCwd(draft.paths[picking]) || fallbackPath}
          onClose={() => setPicking(null)}
          onPick={(dir) => {
            setPath(picking, dir)
            setPicking(null)
          }}
        />
      )}
    </ModalShell>
  )
}
