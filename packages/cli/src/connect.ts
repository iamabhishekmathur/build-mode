import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { claudeArgs, lineSplitter, parseClaudeLine, type AgentEvent } from '@stagecraft/core';

export interface ConnectOptions {
  api: string;
  token: string;
  port: number;
  /** Do not start `stagecraft dev`; use the one already running on port. */
  noDev?: boolean;
  name?: string;
  /** Agent command; default ['claude'] (Claude Code). From STAGECRAFT_AGENT_CMD (JSON array). */
  agentCommand?: string[];
  log?: (m: string) => void;
}

const BIN = fileURLToPath(new URL('./bin.ts', import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function git(cwd: string, ...args: string[]): string | undefined {
  try {
    return String(execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function waitHealthy(port: number, child: ChildProcess | null, tail: () => string, ms = 120_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child && child.exitCode !== null) throw new Error(`stagecraft dev exited before it was ready:\n${tail()}`);
    const r = await fetch(`http://127.0.0.1:${port}/__stagecraft/health`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (r?.ok) return;
    await sleep(300);
  }
  throw new Error(`Nothing answered on http://127.0.0.1:${port}/__stagecraft/health`);
}

/**
 * Local runtime for the web app (`stagecraft connect`). Starts the Stagecraft proxy here, then
 * keeps one outbound WebSocket to the cloud. The cloud can only send prompts and stop requests;
 * this process runs a fixed agent command in this repo and streams the agent's events back.
 * Code, the dev server and the preview never leave this machine; the web app frames
 * http://localhost:<port> directly.
 */
export async function connect(cwd: string, o: ConnectOptions): Promise<{ close: () => Promise<void>; session: () => string | null }> {
  const log = o.log ?? ((m: string) => console.log(m));
  const api = o.api.replace(/\/$/, '');
  if (!/^https?:\/\//.test(api)) throw new Error('--api must be an http(s) URL');
  if (api.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(api)) throw new Error('Use https for a remote API (the token goes over this connection).');
  const stateFile = join(cwd, '.stagecraft-cache', 'runner.json');
  let state: { session?: string; api?: string } = {};
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    state = {};
  }
  if (state.api !== api) state = { api };

  let dev: ChildProcess | null = null;
  let devOut = '';
  if (!o.noDev) {
    dev = spawn(process.execPath, [BIN, 'dev', '--port', String(o.port), '--no-link'], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    for (const [s, w] of [[dev.stdout, process.stdout], [dev.stderr, process.stderr]] as const)
      s?.on('data', (d) => {
        devOut = (devOut + d).slice(-4000);
        if (!process.env.STAGECRAFT_CONNECT_QUIET) w.write(`[dev] ${d}`);
      });
  }
  await waitHealthy(o.port, dev, () => devOut.slice(-2000));
  const localUrl = `http://localhost:${o.port}`;

  const mcpFile = join(tmpdir(), `stagecraft-mcp-${process.pid}.json`);
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { stagecraft: { command: process.execPath, args: [BIN, 'mcp'], env: { STAGECRAFT_URL: `http://127.0.0.1:${o.port}` } } } }));

  let ws: WebSocket | null = null;
  let closed = false;
  let session: string | null = state.session ?? null;
  let agent: { run: string; child: ChildProcess; stopped?: boolean } | null = null;

  const runAgent = (run: string, prompt: string, resume: string | undefined, send: (e: AgentEvent) => void) => {
    if (agent) return send({ type: 'error', message: 'The agent is busy.' }), send({ type: 'end', exitCode: null });
    const cmd = o.agentCommand ?? ['claude'];
    const child = spawn(cmd[0]!, [...cmd.slice(1), ...claudeArgs(prompt, { resume, mcpConfig: mcpFile })], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, STAGECRAFT_URL: `http://127.0.0.1:${o.port}` }, detached: process.platform !== 'win32' });
    agent = { run, child };
    log(`agent: ${prompt.length > 80 ? prompt.slice(0, 77) + '…' : prompt}`);
    let tail = '';
    let sawResult = false;
    const lines = lineSplitter((l) => {
      for (const e of parseClaudeLine(l)) {
        if (e.type === 'result') sawResult = true;
        send(e);
      }
    });
    child.stdout?.on('data', (d) => lines.push(d));
    child.stderr?.on('data', (d) => (tail = (tail + d).slice(-2000)));
    child.on('error', (e) => (tail += `\n${e.message}`));
    child.on('close', (code) => {
      lines.end();
      if (code !== 0 && !sawResult && !agent?.stopped) send({ type: 'error', message: tail.trim() || `The agent exited with code ${code}.` });
      send({ type: 'end', exitCode: code });
      agent = null;
    });
  };

  const stopAgent = (run: string) => {
    if (!agent || agent.run !== run) return;
    agent.stopped = true;
    try {
      process.kill(-agent.child.pid!, 'SIGTERM');
    } catch {
      agent.child.kill('SIGTERM');
    }
  };

  const open = () =>
    new Promise<void>((resolve, reject) => {
      const url = api.replace(/^http/, 'ws') + '/v1/runner';
      const sock = new WebSocket(url, { headers: { authorization: `Bearer ${o.token}` } });
      ws = sock;
      let welcomed = false;
      sock.on('open', () => {
        sock.send(JSON.stringify({ type: 'hello', session, name: o.name ?? hostname(), localUrl, branch: git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), repo: git(cwd, 'config', '--get', 'remote.origin.url') ?? cwd.split(/[\\/]/).pop() }));
      });
      sock.on('message', (raw) => {
        let m: any;
        try {
          m = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (m.type === 'welcome') {
          welcomed = true;
          session = m.session;
          mkdirSync(join(cwd, '.stagecraft-cache'), { recursive: true });
          writeFileSync(stateFile, JSON.stringify({ api, session }));
          log(`Connected. Open ${api}/#s=${session}`);
          resolve();
        } else if (m.type === 'chat' && typeof m.run === 'string' && typeof m.prompt === 'string') {
          runAgent(m.run, m.prompt, typeof m.resume === 'string' ? m.resume : undefined, (event) => sock.readyState === sock.OPEN && sock.send(JSON.stringify({ type: 'event', run: m.run, event })));
        } else if (m.type === 'stop' && typeof m.run === 'string') {
          stopAgent(m.run);
        } else if (m.type === 'error') {
          log(`cloud: ${m.message}`);
        }
      });
      sock.on('unexpected-response', (_req, res) => reject(new Error(`The API refused the runner (HTTP ${res.statusCode}). Check --token.`)));
      sock.on('error', (e) => !welcomed && reject(e));
      sock.on('close', () => {
        if (welcomed && !closed) {
          log('Disconnected. Reconnecting…');
          void reconnect();
        }
      });
    });

  const reconnect = async () => {
    for (let wait = 1000; !closed; wait = Math.min(wait * 2, 30_000)) {
      await sleep(wait);
      if (closed) return;
      try {
        await open();
        return;
      } catch (e) {
        if (/refused the runner/.test((e as Error).message)) {
          log((e as Error).message);
          return;
        }
      }
    }
  };

  try {
    await open();
  } catch (e) {
    dev?.kill('SIGTERM');
    throw e;
  }

  return {
    session: () => session,
    close: async () => {
      closed = true;
      if (agent) stopAgent(agent.run);
      (ws as WebSocket | null)?.close();
      if (dev && dev.exitCode === null) {
        dev.kill('SIGTERM');
        await new Promise((r) => dev!.once('exit', r));
      }
    },
  };
}

export function connectArgs(args: string[], env = process.env): ConnectOptions {
  const flag = (n: string) => {
    const i = args.indexOf(n);
    return i === -1 ? undefined : args[i + 1];
  };
  const api = flag('--api') ?? env.STAGECRAFT_CLOUD_URL;
  const token = env.STAGECRAFT_TOKEN ?? flag('--token');
  if (!api || !token) throw new Error('Usage: STAGECRAFT_TOKEN=sct_… stagecraft connect --api https://app.example.com [--port 4400] [--no-dev] [--name laptop]');
  let agentCommand: string[] | undefined;
  if (env.STAGECRAFT_AGENT_CMD) {
    agentCommand = JSON.parse(env.STAGECRAFT_AGENT_CMD);
    if (!Array.isArray(agentCommand) || !agentCommand.length || !agentCommand.every((x) => typeof x === 'string')) throw new Error('STAGECRAFT_AGENT_CMD must be a JSON array of strings');
  }
  return { api, token, port: Number(flag('--port') ?? 4400), noDev: args.includes('--no-dev'), name: flag('--name'), agentCommand };
}

export const CONNECT_HELP = `  STAGECRAFT_TOKEN=sct_… stagecraft connect --api <url> [--port 4400] [--no-dev] [--name n]
                                  Local runtime for the web app: code and preview stay on this machine
`;
