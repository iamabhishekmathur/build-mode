// Stand-in for `claude -p … --output-format stream-json` in tests. Writes NOTE.md in its cwd,
// reports what it saw (resume id, whether the API key is set), and follows a few prompt switches:
// LEAK prints the API key (to test redaction), SLOW waits 60 s (to test stop), FAIL exits 1.
import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const a = process.argv.slice(2);
const arg = (n) => (a.includes(n) ? a[a.indexOf(n) + 1] : undefined);
const prompt = arg('-p') ?? '';
const resume = arg('--resume');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const session = resume ?? `fake-${randomBytes(4).toString('hex')}`;

out({ type: 'system', subtype: 'init', session_id: session, cwd: process.cwd() });
if (prompt.includes('FAIL')) {
  console.error('fake agent: failing on purpose');
  process.exit(1);
}
if (prompt.includes('SLOW')) await new Promise((r) => setTimeout(r, 60_000));
appendFileSync('NOTE.md', `${prompt}\n`);
const key = process.env.ANTHROPIC_API_KEY;
out({
  type: 'assistant',
  message: {
    content: [
      { type: 'text', text: `Got: ${prompt}\nresume=${resume ?? 'none'} key=${key ? 'present' : 'absent'} mcp=${arg('--mcp-config') ? 'yes' : 'no'} perm=${arg('--permission-mode')}${prompt.includes('LEAK') ? ` value=${key}` : ''}` },
      { type: 'tool_use', name: 'Write', input: { file_path: 'NOTE.md', content: prompt } },
    ],
  },
});
out({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: session, total_cost_usd: 0.01, duration_ms: 5 });
