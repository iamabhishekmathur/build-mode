import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = '/sys/fs/cgroup';
const V2 = existsSync(join(ROOT, 'cgroup.controllers'));

export interface Limits {
  memoryMb: number;
  /** 100 = one CPU. */
  cpuPercent: number;
  pids: number;
}

let v2Ready = false;
/** Controllers this host could not enable (cgroup v2). */
export const missingV2 = new Set<string>();
/** cgroup v2: a child gets memory/cpu/pids files only if every parent delegates them. */
/** True when the root group is threaded: then every child must be threaded too (no memory controller). */
let threaded = false;
function mkCgroup(d: string) {
  mkdirSync(d, { recursive: true });
  if (threaded && readFileSync(join(d, 'cgroup.type'), 'utf8').trim() !== 'threaded') writeFileSync(join(d, 'cgroup.type'), 'threaded');
}

function enableV2Controllers() {
  if (v2Ready) return;
  const want = ['memory', 'cpu', 'pids'];
  threaded = /threaded/.test(readFileSync(join(ROOT, 'cgroup.type'), 'utf8'));
  if (threaded) console.warn('[cloud] cgroup v2: the root group is threaded; sandboxes on this host run WITHOUT a memory limit');
  mkCgroup(join(ROOT, 'stagecraft'));
  for (const d of [ROOT, join(ROOT, 'stagecraft')]) {
    const have = readFileSync(join(d, 'cgroup.controllers'), 'utf8').split(/\s+/);
    const missing = want.filter((c) => !have.includes(c) && !missingV2.has(c));
    if (missing.includes('pids')) throw new Error(`cgroup v2: ${d} has no ${missing.join(', ')} controller`);
    const on = readFileSync(join(d, 'cgroup.subtree_control'), 'utf8').split(/\s+/);
    for (const c of missing.filter((x) => x !== 'pids')) {
      missingV2.add(c);
      console.warn(`[cloud] cgroup v2: ${d} does not offer the ${c} controller; sandboxes on this host run WITHOUT a ${c} limit`);
    }
    for (const c of want) {
      if (on.includes(c) || missingV2.has(c)) continue;
      try {
        writeFileSync(join(d, 'cgroup.subtree_control'), `+${c}`);
      } catch (e) {
        // Seen in practice: EBUSY for +cpu while real-time threads run in the root group, and
        // EOPNOTSUPP for +memory when the root group is threaded (some microVM hosts). Only the
        // process limit is required; without the others a noisy sandbox can starve its neighbours,
        // so such hosts are for single-user use only.
        if (c === 'pids') throw e;
        missingV2.add(c);
        console.warn(`[cloud] cgroup v2: cannot enable the ${c} controller (${(e as Error).message}); sandboxes on this host run WITHOUT a ${c} limit`);
      }
    }
  }
  v2Ready = true;
}

/** Per-sandbox cgroup with memory, CPU and process limits (cgroup v1 or v2). */
export class Cgroup {
  readonly name: string;
  readonly dirs: string[];
  constructor(name: string) {
    this.name = name;
    this.dirs = V2 ? [join(ROOT, 'stagecraft', name)] : ['memory', 'cpu', 'pids'].map((c) => join(ROOT, c, 'stagecraft', name));
  }

  static available(): boolean {
    return V2 || (existsSync(join(ROOT, 'memory')) && existsSync(join(ROOT, 'pids')) && existsSync(join(ROOT, 'cpu')));
  }

  create(l: Limits) {
    if (V2) enableV2Controllers();
    for (const d of this.dirs) (V2 ? mkCgroup : (x: string) => mkdirSync(x, { recursive: true }))(d);
    const bytes = String(l.memoryMb * 1024 * 1024);
    const period = 100_000;
    const quota = Math.round((l.cpuPercent / 100) * period);
    if (V2) {
      const d = this.dirs[0]!;
      if (existsSync(join(d, 'memory.max'))) writeFileSync(join(d, 'memory.max'), bytes);
      // No swap file in some VMs: then memory.swap.max does not exist and there is no swap to limit.
      if (existsSync(join(d, 'memory.swap.max'))) writeFileSync(join(d, 'memory.swap.max'), '0');
      if (existsSync(join(d, 'cpu.max'))) writeFileSync(join(d, 'cpu.max'), `${quota} ${period}`);
      writeFileSync(join(d, 'pids.max'), String(l.pids));
    } else {
      const [mem, cpu, pids] = this.dirs as [string, string, string];
      writeFileSync(join(mem, 'memory.limit_in_bytes'), bytes);
      try {
        writeFileSync(join(mem, 'memory.memsw.limit_in_bytes'), bytes);
      } catch {
        /* swap accounting off */
      }
      writeFileSync(join(cpu, 'cpu.cfs_period_us'), String(period));
      writeFileSync(join(cpu, 'cpu.cfs_quota_us'), String(quota));
      writeFileSync(join(pids, 'pids.max'), String(l.pids));
    }
  }

  /** Files a process writes its pid to, to join every controller. */
  procsFiles(): string[] {
    return this.dirs.map((d) => join(d, 'cgroup.procs'));
  }

  pids(): number[] {
    const d = this.dirs[0]!;
    if (!existsSync(d)) return [];
    if (!threaded) return readFileSync(join(d, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean).map(Number);
    // Threaded groups cannot list processes: map their threads to thread-group ids.
    const tgids = new Set<number>();
    for (const tid of readFileSync(join(d, 'cgroup.threads'), 'utf8').split('\n').filter(Boolean)) {
      try {
        tgids.add(Number(/^Tgid:\s+(\d+)/m.exec(readFileSync(`/proc/${tid}/status`, 'utf8'))![1]));
      } catch {
        /* exited */
      }
    }
    return [...tgids];
  }

  memoryBytes(): number {
    const f = V2 ? join(this.dirs[0]!, 'memory.current') : join(this.dirs[0]!, 'memory.usage_in_bytes');
    return existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0;
  }

  oomKills(): number {
    const f = V2 ? join(this.dirs[0]!, 'memory.events') : join(this.dirs[0]!, 'memory.oom_control');
    if (!existsSync(f)) return 0;
    const m = /oom_kill (\d+)/.exec(readFileSync(f, 'utf8'));
    return m ? Number(m[1]) : 0;
  }

  /** Kill every process in the group, then remove it. */
  async destroy() {
    for (let i = 0; i < 20; i++) {
      const pids = this.pids();
      if (!pids.length) break;
      for (const p of pids) {
        try {
          process.kill(p, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    for (const d of this.dirs) {
      try {
        rmdirSync(d);
      } catch {
        /* busy or gone */
      }
    }
  }
}
