import { describe, it, expect } from 'vitest';
import { readContinuation, mentionsContinuation } from './continuation.mjs';

describe('readContinuation', () => {
  it.each([
    [['--resume', 'demo-id']],
    [['--resume=demo-id']],
    [['-r', 'demo-id']],
    [['--model', 'demo', '-p', '-r', 'demo-id']],
  ])('reads the one session %j continues', (args) => {
    expect(readContinuation(args)).toEqual({ refused: false, resumeId: 'demo-id', newId: undefined });
  });

  it('tells a new session with a chosen id from a continuation', () => {
    expect(readContinuation(['--session-id', 'demo-new'])).toEqual({ refused: false, resumeId: undefined, newId: 'demo-new' });
    expect(readContinuation(['-p', 'mach weiter'])).toEqual({ refused: false, resumeId: undefined, newId: undefined });
  });

  // cli-reference of Claude Code, read on 27.12.2026: all of these go on with
  // a session without giving the id kaprek has filed.
  it.each([
    [['--continue']], [['-c']], [['--fork-session', '--resume', 'demo-id']],
    [['--from-pr']], [['--from-pr', '123']], [['--from-pr=123']],
    [['--teleport']], [['--teleport', 'demo-id']],
    [['--cloud', 'demo task']], [['--remote', 'demo task']],
    [['attach', '7c5dcf5d']], [['--verbose', 'attach', '7c5dcf5d']],
    [['respawn', '7c5dcf5d']], [['respawn', '--all']],
  ])('refuses %j', (args) => {
    expect(readContinuation(args)).toEqual({ refused: true });
  });

  it('refuses a missing id, two ids, and a resume next to a new id', () => {
    for (const args of [['--resume'], ['--resume='], ['--resume', '--verbose'], ['--session-id'], ['--resume', 'a', '-r', 'b'], ['--resume', 'a', '--session-id', 'b']]) {
      expect(readContinuation(args)).toEqual({ refused: true });
    }
  });

  it.each([[['mcp', 'list']], [['--permission-mode', 'plan']], [['-p', 'attach the log to the ticket']], [['--print', '--remote-control']]])('leaves %j alone', (args) => {
    expect(readContinuation(args).refused).toBe(false);
  });
});

describe('mentionsContinuation', () => {
  it('finds a flag among other words, not a flag that stands alone or inside a word', () => {
    for (const arg of ['claude --resume demo', '--resume demo', 'x -c', 'claude --from-pr=12 y']) expect(mentionsContinuation(arg)).toBe(true);
    for (const arg of ['--resume', '-c', 'demo', '--continue-later now', 'a-r b']) expect(mentionsContinuation(arg)).toBe(false);
  });
});
