import type http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type net from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AgentEvent } from '@stagecraft/core';
import type { ChatHub } from './chat.ts';
import type { Orchestrator } from './orchestrator.ts';

const clip = (v: unknown, n: number) => String(v ?? '').slice(0, n);

/** Only known event shapes from a runner, with size limits. */
export function cleanEvent(e: any): AgentEvent | null {
  switch (e?.type) {
    case 'text':
      return { type: 'text', text: clip(e.text, 100_000) };
    case 'tool':
      return { type: 'tool', name: clip(e.name, 100), summary: clip(e.summary, 300) };
    case 'result':
      return { type: 'result', ok: !!e.ok, text: clip(e.text, 100_000), agentSession: e.agentSession ? clip(e.agentSession, 100) : undefined, costUsd: typeof e.costUsd === 'number' ? e.costUsd : undefined, ms: typeof e.ms === 'number' ? e.ms : undefined };
    case 'error':
      return { type: 'error', message: clip(e.message, 4000) };
    case 'end':
      return { type: 'end', exitCode: typeof e.exitCode === 'number' ? e.exitCode : null };
    default:
      return null;
  }
}

/**
 * Local runtime: `stagecraft connect` on a builder's machine opens one outbound WebSocket to
 * /v1/runner with the builder's token. The cloud only sends prompts ({type:'chat'}) and stops;
 * the runner runs its fixed agent command in the local repo and streams events back.
 * Code, the dev server and the preview stay on the machine (allowed in strict mode).
 */
export function attachRunnerSocket(server: http.Server, orch: Orchestrator, chat: ChatHub, auth: (req: IncomingMessage) => { tenant: { id: string } | null; tokenId: string }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on('upgrade', (req, socket: net.Socket, head) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/v1/runner') return socket.destroy();
    let caller;
    try {
      caller = auth(req);
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    if (!caller.tenant) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    const tenant = caller.tenant.id;
    wss.handleUpgrade(req, socket, head, (ws) => serve(ws, tenant, caller.tokenId));
  });

  function serve(ws: WebSocket, tenant: string, tokenId: string) {
    let sid: string | null = null;
    const send = (m: unknown) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
    const ping = setInterval(() => ws.ping(), 20_000);
    ws.on('message', (raw) => {
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      try {
        if (m.type === 'hello' && !sid) {
          const s = orch.attachLocal(tenant, { session: m.session, name: clip(m.name, 80) || 'runner', localUrl: clip(m.localUrl, 200), branch: m.branch ? clip(m.branch, 200) : undefined, repo: m.repo ? clip(m.repo, 200) : undefined });
          // One runner per session: a new connection replaces the old one.
          const old = chat.runners.get(s.id) as { ws?: WebSocket } | undefined;
          old?.ws?.close(4000, 'replaced');
          sid = s.id;
          chat.runners.set(s.id, Object.assign({ send }, { ws }));
          orch.store.audit(`${tenant}:${tokenId}`, 'runner.connect', s.id, { name: s.runnerName });
          send({ type: 'welcome', session: s.id });
        } else if (m.type === 'event' && sid && typeof m.run === 'string') {
          const e = cleanEvent(m.event);
          if (e) chat.emit(sid, m.run, e);
          orch.touch(sid);
        }
      } catch (err) {
        send({ type: 'error', message: (err as Error).message });
        ws.close(4400, 'bad hello');
      }
    });
    ws.on('close', () => {
      clearInterval(ping);
      if (sid && (chat.runners.get(sid) as { ws?: WebSocket } | undefined)?.ws === ws) {
        chat.runnerGone(sid);
        orch.detachLocal(sid);
      }
    });
    ws.on('error', () => ws.close());
  }
  return wss;
}
