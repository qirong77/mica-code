import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IMicaConfig } from '@packages/mica-config/index.js';
import { reloadConfig } from '@packages/mica-config/configStore.js';
import { seedLocalSettings } from '@packages/mica-config/localSettings.js';
import type { IAgent, ModelClientOptions } from '@packages/mica-agent/index.js';
import { micaSkills } from '@packages/mica-skills/index.js';
import { mcpToolNamePrefix } from '@packages/mica-tools/index.js';

const modelClient = createModelClientStub();

let configState: IMicaConfig | null = null;
let defaults = {
  version: 1 as const,
  disabledSkills: [] as string[],
  disabledTools: [] as string[],
  disabledMcpServers: [] as string[],
};
let home: string;

const testConfig: IMicaConfig = {
  provider: 'test-provider',
  model: 'test-model',
  effort: 'none',
  contextWindowSize: 1000,
  providers: [
    {
      id: 'test-provider',
      api_base: 'https://example.com/v1',
      api_key: 'test-key',
      protocol: 'openai_chat_completions',
      models: ['test-model'],
      supportsEffort: false,
    },
  ],
};

vi.mock('@packages/mica-config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@packages/mica-config/index.js')>();
  return {
    ...actual,
    micaConfig: {
      ...actual.micaConfig,
      get: () => configState,
      readCapabilityDefaults: () => defaults,
      getModelRule: () => ({ contextSize: 1000 }),
    },
  };
});

vi.mock('@packages/mica-agent/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@packages/mica-agent/index.js')>();
  return {
    ...actual,
    micaAgent: {
      ...actual.micaAgent,
      createModelClient: vi.fn(() => modelClient),
    },
  };
});

function createModelClientStub(): IAgent<ModelClientOptions> {
  return {
    messages: [],
    usageHistory: [],
    lastUsage: undefined,
    query: vi.fn(async () => ''),
    reset: vi.fn(),
    getSnapshot: () => ({
      model: 'test-model',
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
      conversationMessages: [],
    }),
    loadSnapshot: vi.fn(),
    preserveAbortedTurn: vi.fn(() => false),
    toConversationMessages: () => [],
  } as unknown as IAgent<ModelClientOptions>;
}

describe('AgentRuntime capability selection', () => {
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mica-runtime-capabilities-'));
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', '');
    seedLocalSettings(home, {
      config: {
        providers: testConfig.providers,
        defaultModel: { provider: 'test-provider', model: 'test-model', effort: 'none' },
        mcpServers: {},
      },
    });
    await reloadConfig();
    configState = { ...testConfig, providers: [...testConfig.providers] };
    defaults = { version: 1, disabledSkills: [], disabledTools: [], disabledMcpServers: [] };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('starts from the configured defaults', async () => {
    defaults = { version: 1, disabledSkills: ['review'], disabledTools: ['run_shell'], disabledMcpServers: [] };
    const { AgentRuntime } = await import('./AgentRuntime.js');
    const agent = new AgentRuntime();
    expect(agent.capabilitySelection.disabledSkills).toEqual(['review']);
    expect(agent.capabilitySelection.disabledTools).toEqual(['run_shell']);
  });

  it('filters tools and MCP servers for this agent only', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    const agent = new AgentRuntime();
    const mcpToolName = `${mcpToolNamePrefix('docs')}search_abc`;
    agent.setCapabilities({
      version: 1,
      disabledSkills: [],
      disabledTools: ['run_shell'],
      disabledMcpServers: ['docs'],
    });

    const options = agent.createClientOptions();
    expect(options.toolFilter?.('run_shell')).toBe(false);
    expect(options.toolFilter?.(mcpToolName)).toBe(false);
    expect(options.toolFilter?.('read_file')).toBe(true);

    // 另一个 agent（另一条会话）不受影响。
    const other = new AgentRuntime();
    expect(other.createClientOptions().toolFilter?.('run_shell')).toBe(true);
  });

  it('keeps the caller filter in the intersection', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    const agent = new AgentRuntime();
    const options = agent.createClientOptions({
      toolFilter: (name) => name !== 'skill',
    });
    expect(options.toolFilter?.('skill')).toBe(false);
    expect(options.toolFilter?.('read_file')).toBe(true);
  });

  it('keeps skill-gated tools out of the request until the skill is loaded', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    const { micaTools } = await import('@packages/mica-tools/index.js');
    class GatedTool extends micaTools.MicaTool {
      constructor() {
        super('gated_tool', 'gated', { type: 'object', properties: {} });
      }
      async execute() {
        return 'ok';
      }
      onToolUseDisplayText() {
        return 'gated';
      }
    }
    micaTools.registerRuntime(new GatedTool(), { skill: 'gated-skill' });
    try {
      const agent = new AgentRuntime();
      // 没读过 skill：工具定义不进请求，另一条会话也拿不到（注册表是进程级的，
      // 判定必须在会话这一侧）。
      expect(agent.createClientOptions().toolFilter?.('gated_tool')).toBe(false);
      // 读过之后的下一次迭代才出现。
      agent.markSkillLoaded('gated-skill');
      expect(agent.createClientOptions().toolFilter?.('gated_tool')).toBe(true);
      expect(new AgentRuntime().createClientOptions().toolFilter?.('gated_tool')).toBe(false);
      agent.clearSession();
      expect(agent.createClientOptions().toolFilter?.('gated_tool')).toBe(false);
    } finally {
      micaTools.unregisterAllRuntime();
    }
  });

  it('keeps session-conditional tools out of the request until this session meets the condition', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    const { micaTools } = await import('@packages/mica-tools/index.js');
    class ConditionalTool extends micaTools.MicaTool {
      constructor() {
        super('conditional_tool', 'conditional', { type: 'object', properties: {} });
      }
      async execute() {
        return 'ok';
      }
      onToolUseDisplayText() {
        return 'conditional';
      }
    }
    // 条件按会话求值：owner 是发起过滤的那条会话（AgentRuntime）。
    const activeSessions = new WeakSet<object>();
    micaTools.registerRuntime(new ConditionalTool(), {
      available: (owner) => Boolean(owner) && activeSessions.has(owner as object),
    });
    try {
      const bound = new AgentRuntime();
      const plain = new AgentRuntime();
      // 未满足条件的会话拿不到工具定义，另一条会话满足条件也不会带进来。
      expect(bound.createClientOptions().toolFilter?.('conditional_tool')).toBe(false);
      expect(plain.createClientOptions().toolFilter?.('conditional_tool')).toBe(false);
      activeSessions.add(bound);
      expect(bound.createClientOptions().toolFilter?.('conditional_tool')).toBe(true);
      expect(plain.createClientOptions().toolFilter?.('conditional_tool')).toBe(false);
      // 条件撤掉后下一次请求就不再带上它。
      activeSessions.delete(bound);
      expect(bound.createClientOptions().toolFilter?.('conditional_tool')).toBe(false);
    } finally {
      micaTools.unregisterAllRuntime();
    }
  });

  it('hides disabled skills from the prompt but keeps the rest', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    const getLoaded = vi.spyOn(micaSkills, 'getLoaded').mockReturnValue([
      { name: 'review', description: 'review code', content: '', baseDir: '/tmp/review' },
      { name: 'pdf', description: 'read pdf', content: '', baseDir: '/tmp/pdf' },
    ]);
    try {
      const agent = new AgentRuntime();
      agent.setCapabilities({ version: 1, disabledSkills: ['review'], disabledTools: [], disabledMcpServers: [] });
      expect(agent.availableSkills().map((skill) => skill.name)).toEqual(['pdf']);
      const prompt = agent.buildSystemPrompt();
      expect(prompt).toContain('pdf');
      expect(prompt).not.toContain('review code');
    } finally {
      getLoaded.mockRestore();
    }
  });

  it('keeps newly registered on-demand skills out of existing sessions until explicitly enabled', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    const agent = new AgentRuntime();
    agent.setCapabilities({ ...agent.capabilitySelection, disabledTools: ['run_shell'] });
    const registration = micaSkills.registerRuntime('test.on-demand', [
      { name: 'manual-skill', description: 'Manual skill', content: 'Use it', baseDir: home, defaultInject: false },
    ]);
    try {
      expect(agent.capabilitySelection.disabledSkills).toContain('manual-skill');
      expect(agent.buildSystemPrompt()).not.toContain('manual-skill');
      const callbacks = { context: { agent } };
      const { micaTools } = await import('@packages/mica-tools/index.js');
      expect(await micaTools.execute('skill', { skill: 'manual-skill' }, callbacks)).toContain('Use it');
      expect(agent.buildSystemPrompt()).not.toContain('manual-skill');

      agent.setCapabilities({ ...agent.capabilitySelection, disabledSkills: [] });
      const restored = new AgentRuntime();
      restored.loadSnapshot(agent.getSnapshot());
      expect(restored.buildSystemPrompt()).toContain('manual-skill');
      expect(restored.capabilitySelection.disabledTools).toEqual(['run_shell']);
      restored.resetCapabilitiesToDefaults();
      expect(restored.buildSystemPrompt()).not.toContain('manual-skill');
    } finally {
      registration.dispose();
    }
  });

  it('follows the config defaults until the session customizes them', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    const agent = new AgentRuntime();
    expect(agent.capabilitySelection.disabledTools).toEqual([]);

    // 配置页改了默认值：没定制过的会话应该跟着变（默认值有 1s 短缓存，用假时钟跳过）。
    defaults = { version: 1, disabledSkills: [], disabledTools: ['run_shell'], disabledMcpServers: [] };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 5_000);
      expect(agent.capabilitySelection.disabledTools).toEqual(['run_shell']);
      expect(agent.createClientOptions().toolFilter?.('run_shell')).toBe(false);
      expect(agent.getSnapshot()).toMatchObject({ capabilitiesCustomized: false });

      // 用户在会话里点过之后就不再跟随默认值了。
      agent.setCapabilities({ version: 1, disabledSkills: [], disabledTools: ['read_file'], disabledMcpServers: [] });
      defaults = { version: 1, disabledSkills: [], disabledTools: ['run_shell', 'todo_write'], disabledMcpServers: [] };
      vi.setSystemTime(Date.now() + 5_000);
      expect(agent.capabilitySelection.disabledTools).toEqual(['read_file']);
      expect(agent.getSnapshot()).toMatchObject({
        capabilitiesCustomized: true,
        capabilitySelection: { disabledTools: ['read_file'] },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a snapshot without the customized flag as following the defaults', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    defaults = { version: 1, disabledSkills: [], disabledTools: ['run_shell'], disabledMcpServers: [] };
    const agent = new AgentRuntime();

    // 旧快照：没有 capabilitiesCustomized，里面那份副本是「创建时的默认值」。
    agent.loadSnapshot({
      messageFormat: 'pi-ai-v1',
      providerId: 'test-provider',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      capabilitySelection: { version: 1, disabledSkills: [], disabledTools: ['todo_write'], disabledMcpServers: [] },
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
    });
    expect(agent.capabilitySelection.disabledTools).toEqual(['run_shell']);
    expect(agent.getSnapshot().capabilitiesCustomized).toBe(false);

    // 新快照：标志为 true 时用会话自己的选择。
    agent.loadSnapshot({
      messageFormat: 'pi-ai-v1',
      providerId: 'test-provider',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      capabilitySelection: { version: 1, disabledSkills: [], disabledTools: ['todo_write'], disabledMcpServers: [] },
      capabilitiesCustomized: true,
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
    });
    expect(agent.capabilitySelection.disabledTools).toEqual(['todo_write']);
    expect(agent.getSnapshot()).toMatchObject({
      capabilitiesCustomized: true,
      capabilitySelection: { disabledTools: ['todo_write'] },
    });
  });

  it('returns to the defaults for a new session', async () => {
    const { AgentRuntime } = await import('./AgentRuntime.js');
    defaults = { version: 1, disabledSkills: [], disabledTools: ['run_shell'], disabledMcpServers: [] };
    const agent = new AgentRuntime();
    agent.setCapabilities({ version: 1, disabledSkills: [], disabledTools: ['read_file'], disabledMcpServers: [] });
    expect(agent.capabilitySelection.disabledTools).toEqual(['read_file']);

    agent.resetCapabilitiesToDefaults();
    expect(agent.capabilitySelection.disabledTools).toEqual(['run_shell']);
    expect(agent.getSnapshot().capabilitiesCustomized).toBe(false);
  });
});
