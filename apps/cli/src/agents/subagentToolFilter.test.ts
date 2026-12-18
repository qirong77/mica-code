import { expect, it } from 'vitest';
import { buildSubagentToolFilter } from './subagentToolFilter.js';

it('allows strict independent readers to opt out of inherited skills and MCP', () => {
  const options = { allowedTools: ['read_file'] };
  const shared = buildSubagentToolFilter(options);
  const strict = buildSubagentToolFilter({ ...options, strictTools: true });
  for (const tool of ['skill', 'mcp__sample__send']) {
    expect(shared(tool)).toBe(true);
    expect(strict(tool)).toBe(false);
  }
  expect(strict('read_file')).toBe(true);
  expect(strict('run_shell')).toBe(false);
  expect(strict('write_file')).toBe(false);
});
