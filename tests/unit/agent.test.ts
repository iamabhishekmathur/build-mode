import { describe, expect, it } from 'vitest';
import { claudeArgs, lineSplitter, parseClaudeLine, redact } from '@stagecraft/core';

describe('agent stream (web shell)', () => {
  it('parses Claude Code stream-json into text, tool and result events', () => {
    const a = parseClaudeLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'src/App.tsx', old_string: 'x' } }] } }));
    expect(a).toEqual([{ type: 'text', text: 'Hi' }, { type: 'tool', name: 'Edit', summary: 'src/App.tsx' }]);
    const r = parseClaudeLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's1', total_cost_usd: 0.2, duration_ms: 900 }));
    expect(r).toEqual([{ type: 'result', ok: true, text: 'ok', agentSession: 's1', costUsd: 0.2, ms: 900 }]);
    expect(parseClaudeLine(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }))[0]).toMatchObject({ ok: false });
    expect(parseClaudeLine('not json')).toEqual([]);
    expect(parseClaudeLine(JSON.stringify({ type: 'system', subtype: 'init' }))).toEqual([]);
  });

  it('splits chunks into lines', () => {
    const lines: string[] = [];
    const s = lineSplitter((l) => lines.push(l));
    s.push('{"a":');
    s.push('1}\n{"b"');
    s.push(':2}\n\n');
    s.push('{"c":3}');
    s.end();
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('local runs cannot run commands; sandboxed runs can; resume continues the conversation', () => {
    const local = claudeArgs('do it', { resume: 'abc' });
    expect(local).toEqual(expect.arrayContaining(['-p', 'do it', '--resume', 'abc', '--allowedTools', 'mcp__stagecraft']));
    expect(local[local.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    const cloud = claudeArgs('do it', { sandboxed: true });
    expect(cloud[cloud.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(cloud).not.toContain('--resume');
  });

  it('redacts secrets (6+ chars only, to avoid mangling short strings)', () => {
    expect(redact('key=sk-ant-123456 and abc', ['sk-ant-123456', 'abc'])).toBe('key=[secret] and abc');
  });
});
