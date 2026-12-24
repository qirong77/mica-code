import { IconBug, IconFolders, IconGitPullRequest, IconTestPipe } from '@tabler/icons-react'
import { ArcoAction } from '@mica-config-ui/web'
import Collapse from './Collapse'

const suggestions = [
  { label: 'Explore project', icon: IconFolders, tone: 'accent', text: 'Walk me through this project: its main modules, startup entry, and local verification. Suggest a good reading order.' },
  { label: 'Review changes', icon: IconGitPullRequest, tone: 'success', text: 'Review the current workspace changes. List potential behavior regressions, affected files, and verification ideas. Do not edit files yet.' },
  { label: 'Debug issue', icon: IconBug, tone: 'warn', text: 'Help me diagnose the issue below. Start with likely causes and the smallest reproduction steps.\n\nWhat I see:' },
  { label: 'Add tests', icon: IconTestPipe, tone: 'info', text: 'Check test coverage for the current changes. Add key edge cases in the existing style and run the relevant tests.' }
]

export function ChatStartActions({ empty, onDraft }) {
  return (
    <Collapse open={empty} className="chat-start-actions">
      <div role="group" aria-label="Draft a message" data-no-chat-focus data-tab-default="allow" inert={!empty}>
        {suggestions.map(({ label, icon: Icon, tone, text }) => (
          <ArcoAction
            key={label}
            type="button"
            className="chat-start-action mica-arco-row"
            title={`${text}\nClick to add this prompt to the composer`}
            onClick={() => onDraft(text)}
          >
            <Icon size={16} stroke={1.7} style={{ color: `var(--color-${tone})` }} aria-hidden="true" />
            <span>{label}</span>
          </ArcoAction>
        ))}
      </div>
    </Collapse>
  )
}
