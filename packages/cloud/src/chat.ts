import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lineSplitter, parseClaudeLine, redact, type AgentEvent } from '@stagecraft/core';
import { randomId } from './crypto.ts';
import { CloudError, type Orchestrator } from './orchestrator.ts';

export interface Turn {
  run: string;
  prompt: string;
  by: string;
  at: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  events: AgentEvent[];
}

/** What the hub needs from a connected local runner (see runner.ts). */
export interface RunnerLink {
  send(msg: unknown): void;
}

type Listener = (run: string, e: AgentEvent) => void;

/**
 * Web-shell chat: one agent run at a time per session, streamed to listeners.
 * Cloud sessions run the agent in the sandbox; local sessions forward the prompt to the runner on
 * the builder's machine, which runs the agent there. Cloud transcripts are saved with the session;
 * local transcripts stay in memory only (strict mode: no code or agent output stored in the cloud).
 */
export class ChatHub {
  private orch: Orchestrator;
  private turns = new Map<string, Turn[]>();
  private listeners = new Map<string, Set<Listener>>();
  private active = new Map<string, { run: string; stop: () => void }>();
  runners = new Map<string, RunnerLink>();

  constructor(orch: Orchestrator) {
    this.orch = orch;
  }

  history(sid: string): Turn[] {
    if (!this.turns.has(sid)) {
      const s = this.orch.store.sessions[sid];
      const f = s && s.runtime !== 'local' ? join(s.dir, 'chat.json') : '';
      let saved: Turn[] = [];
      try {
        if (f && existsSync(f)) saved = JSON.parse(readFileSync(f, 'utf8'));
      } catch {
        saved = [];
      }
      // A run that was going when the control plane stopped did not finish.
      for (const t of saved) if (t.status === 'running') t.status = 'failed';
      this.turns.set(sid, saved);
    }
    return this.turns.get(sid)!;
  }

  busy(sid: string) {
    return this.active.get(sid)?.run ?? null;
  }

  subscribe(sid: string, fn: Listener) {
    if (!this.listeners.has(sid)) this.listeners.set(sid, new Set());
    this.listeners.get(sid)!.add(fn);
    return () => this.listeners.get(sid)?.delete(fn);
  }

  private save(sid: string) {
    const s = this.orch.store.sessions[sid];
    if (!s || s.runtime === 'local' || !existsSync(s.dir)) return;
    writeFileSync(join(s.dir, 'chat.json'), JSON.stringify(this.history(sid).slice(-200)), { mode: 0o600 });
  }

  /** Called for every event of a run (also by the runner socket for local sessions). */
  emit(sid: string, run: string, e: AgentEvent) {
    const turn = this.history(sid).find((t) => t.run === run);
    if (!turn) return;
    if (e.type === 'start') return;
    turn.events.push(e);
    if (e.type === 'result' && e.agentSession) {
      const s = this.orch.store.sessions[sid];
      if (s) {
        s.agentSession = e.agentSession;
        this.orch.store.save();
      }
    }
    if (e.type === 'end') {
      if (turn.status === 'running') turn.status = turn.events.some((x) => x.type === 'result' && x.ok) ? 'done' : 'failed';
      if (this.active.get(sid)?.run === run) this.active.delete(sid);
      this.save(sid);
    }
    for (const fn of this.listeners.get(sid) ?? []) fn(run, e);
  }

  start(sid: string, prompt: string, by: string): string {
    const s = this.orch.store.sessions[sid];
    if (!s) throw new CloudError('Not found', 404);
    if (typeof prompt !== 'string' || !prompt.trim()) throw new CloudError('prompt required');
    if (prompt.length > 20000) throw new CloudError('prompt is too long (20,000 characters max)');
    if (this.active.has(sid)) throw new CloudError('The agent is still working on the last message. Wait, or stop it.', 409);
    const run = randomId('run', 8);
    const turn: Turn = { run, prompt, by, at: new Date().toISOString(), status: 'running', events: [] };

    if (s.runtime === 'local') {
      const link = this.runners.get(sid);
      if (!link || s.status !== 'running') throw new CloudError('The runner on the builder machine is offline. Start `stagecraft connect` there.', 409);
      this.history(sid).push(turn);
      this.active.set(sid, { run, stop: () => link.send({ type: 'stop', run }) });
      link.send({ type: 'chat', run, prompt, resume: s.agentSession });
    } else {
      const { child, secrets } = this.orch.spawnAgent(sid, prompt);
      this.history(sid).push(turn);
      const kill = () => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      this.active.set(sid, { run, stop: kill });
      const timer = setTimeout(kill, 30 * 60_000);
      let tail = '';
      const out = lineSplitter((line) => {
        const evs = parseClaudeLine(redact(line, secrets));
        for (const e of evs) this.emit(sid, run, e);
      });
      child.stdout?.on('data', (d) => {
        this.orch.touch(sid);
        out.push(d);
      });
      child.stderr?.on('data', (d) => (tail = (tail + d).slice(-2000)));
      child.on('exit', (code) => {
        clearTimeout(timer);
        out.end();
        if (code !== 0 && turn.status !== 'stopped' && !turn.events.some((e) => e.type === 'result')) this.emit(sid, run, { type: 'error', message: redact(tail.trim() || `The agent exited with code ${code}.`, secrets) });
        this.emit(sid, run, { type: 'end', exitCode: code });
      });
    }
    this.orch.store.audit(`${s.tenant}:${by}`, 'agent.chat', sid, { run, runtime: s.runtime ?? 'cloud', chars: prompt.length });
    for (const fn of this.listeners.get(sid) ?? []) fn(run, { type: 'start', run });
    return run;
  }

  stop(sid: string) {
    const a = this.active.get(sid);
    if (!a) return false;
    const turn = this.history(sid).find((t) => t.run === a.run);
    if (turn) turn.status = 'stopped';
    a.stop();
    return true;
  }

  /** A local runner went away: its running turn cannot finish. */
  runnerGone(sid: string) {
    this.runners.delete(sid);
    const a = this.active.get(sid);
    if (a) {
      this.emit(sid, a.run, { type: 'error', message: 'The runner disconnected.' });
      this.emit(sid, a.run, { type: 'end', exitCode: null });
    }
  }
}
