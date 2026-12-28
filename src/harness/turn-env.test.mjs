import { describe, it, expect } from 'vitest';
import { turnEnv, foreignEnv, windowsPath } from './turn-env.mjs';

const base = { PATH: 'p', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_TOKEN_DEMO: 't', OTHER: 'x' };

describe('what a child process may inherit', () => {
  it('a Claude turn: everything but API credentials', () => {
    expect(turnEnv(base, 'linux')).toEqual({ PATH: 'p', CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_TOKEN_DEMO: 't', OTHER: 'x' });
  });

  it('any other CLI: no Claude credential at all', () => {
    expect(foreignEnv(base, ['CLAUDE_TOKEN_DEMO'], 'linux')).toEqual({ PATH: 'p', OTHER: 'x' });
    expect(foreignEnv({ Path: 'p', claude_code_oauth_token: 'o', Claude_Token_Demo: 't' }, ['CLAUDE_TOKEN_DEMO'], 'win32')).toEqual({ Path: 'p' });
  });
});

it('finds the Windows search path under any spelling, PATH first', () => {
  expect(windowsPath({ Path: 'p' })).toBe('p');
  expect(windowsPath({ Path: 'other', PATH: 'p' })).toBe('p');
  expect(windowsPath({ OTHER: 'x' })).toBe('');
});
