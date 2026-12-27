# Cloud runtime (`packages/cloud`)

Decision OQ-8: **build our own** sandbox layer. This package is that layer. It runs the same `stagecraft dev` process as a laptop, inside a per-session sandbox, behind a preview edge and a control-plane API.

Status:
- Built and tested: orchestration, snapshots, egress, edge and API. The tests run on a namespace driver: 13 tests in `tests/cloud`. They need root, so they skip without it.
- Not built: the microVM driver for multi-tenant production (Firecracker). The stub is in place, and the plan is below.

## Parts

| File | Role | PRD |
|---|---|---|
| `driver.ts` | `SandboxDriver` interface. `NamespaceDriver` (bubblewrap + netns + cgroups). `FirecrackerDriver` stub. | 6.7, 6.8 |
| `net.ts` | One veth pair per sandbox (`10.231.n.0/24`), no default route. nftables table `inet stagecraft`: a sandbox reaches the host on tcp/3128 only. All other traffic gets a fast reject. | NFR-101 |
| `egress.ts` | HTTP CONNECT proxy. Per-tenant allowlist (base list + `policy.egressAllow`). Ports 80/443 only, no raw IPs, every decision logged. It can chain to an upstream proxy. | NFR-101 |
| `cgroups.ts` | Memory, CPU and pids limits (cgroup v1 or v2). OOM count. Kills everything on destroy. | NFR-208 |
| `snapshots.ts` | `tenant + repo hash + lockfile hash` → tar.gz of the checkout plus `node_modules`. The second user with the same lockfile skips the install. | FR-107 |
| `orchestrator.ts` | Workspaces, sessions (start, sleep, resume, stop), warm pool, idle and wall-clock sweep, usage metering, monthly caps, strict mode, agent runs with secrets. | FR-203/204/205, NFR-201/207 |
| `edge.ts` | `https://<session>.<domain>` → sandbox. Signed login link → HttpOnly cookie → signed owner header. Wake page for sleeping sessions. `noindex`. | FR-1403, NFR-207 |
| `api.ts` | `/v1` control plane. Bearer tokens are stored as scrypt hashes. Roles are `admin` and `builder`. Cross-tenant access → 404. Audit log. | FR-1503 (metering) |
| `store.ts`, `crypto.ts` | JSON state file (mode 600, atomic writes). AES-256-GCM secrets: a per-tenant DEK, sealed by the master KEK. | NFR-102 |

## Web app and local runtime

The product is a web app, like Lovable or Claude Design. There is no desktop app; this replaces FR-201. The API serves the app at `/`. It has three panes:
- a prototypes list;
- agent chat, streamed;
- a live preview at desktop, tablet and phone widths.

One app drives two runtimes:

| | Cloud | Local (`stagecraft connect`) |
|---|---|---|
| Code, dev server, preview | Sandbox on our hosts | Builder's machine |
| Agent | Runs in the sandbox; may run commands (the sandbox is the boundary) | Runs on the machine; may edit files and use Stagecraft tools only |
| Agent key | Org secret `ANTHROPIC_API_KEY`, in the agent process env only | The builder's own Claude Code sign-in |
| Preview in the app | Edge URL; signed login link → partitioned cookie | `http://localhost:<port>` framed directly |
| Strict mode (FR-205) | Refused (403) | Allowed |
| Chat transcript | Saved with the session | Memory only; never written in the cloud |

- **The runner** opens one outbound WebSocket (`/v1/runner`) with the builder's token. The cloud can only send a prompt or a stop request. The agent command is fixed on the machine.
- **Sign-in** puts the token in an HttpOnly, SameSite=Strict cookie. Every write needs the `x-stagecraft-csrf` header. The page has a strict CSP and cannot be framed. SSO replaces tokens later (FR-1502).
- **Known gaps:**
  - local previews work only for the builder's own browser on that machine;
  - share links from a local session still need `stagecraft share` and a tunnel;
  - the runner does not use corporate HTTP proxies yet;
  - it is not tested in Safari: framing `http://localhost` from an https page there is unverified.

Run it: `STAGECRAFT_MASTER_KEY=… STAGECRAFT_ADMIN_TOKEN=… STAGECRAFT_EDGE_SECRET=… STAGECRAFT_PREVIEW_DOMAIN=preview.example.com npx stagecraft-cloud`. The entrypoint is `src/bin.ts`.

## Request flow

```
builder ──API──▶ POST /v1/workspaces   git clone (host, no hooks) → install in sandbox (tenant egress) → snapshot
        ──API──▶ POST /v1/sessions     warm slot → restore snapshot → git checkout -B proto/<id> → stagecraft dev
                                        returns previewUrl + ownerLoginUrl (signed, short-lived)
browser ──▶ edge ──▶ sandbox:4400       owner cookie → x-stagecraft-edge = ts.HMAC(session key)
                                        no cookie → remote client → only share-link viewer sessions work
idle 30 min ──▶ sleep                   GET /state/export → state.json, tear down sandbox, close usage
link opened ──▶ resume                  restore + boot + POST /state/import, wake page meanwhile
```

## Threat model

Who can attack what, and how we stop it.

1. **The customer's code and its install scripts are hostile.** They run as uid 1000 in user, pid, ipc, uts and net namespaces with `--cap-drop ALL`. System dirs are read-only. `/etc/shadow`, `/etc/sudoers*` and `/etc/ssh` are masked. `/tmp` is private. They have no route out; egress goes through the proxy and its allowlist only. On the host, git runs with hooks and fsmonitor off, and tar extracts with `--no-same-owner`.
2. **One tenant attacks another.** Each tenant has its own token namespace, store records and egress allowlist. Each sandbox has its own network, and sandboxes cannot reach each other (test: `b.ip:80` refused). The API returns 404 for another tenant's IDs.
3. **A stranger with the preview URL.** They have no owner cookie, so the sandbox sees a remote client. Only share-link viewer sessions work for them (explore and comment). A client-sent `x-stagecraft-edge` header is removed. The owner header is an HMAC over a per-session key, so a spoofed one fails.
4. **Secrets.** Secrets are encrypted at rest (envelope encryption). They go into the agent's process env only, never argv (test: not visible in `/proc/*/cmdline`). Agent output is redacted.
5. **Runaway cost.** Memory, CPU and pids limits are set per sandbox. Idle and wall-clock caps apply. Each tenant has a monthly minutes cap (402) with an 80% alert. Strict mode refuses cloud sessions (403).

**The namespace driver is not a multi-tenant boundary.** It shares the host kernel, so one kernel bug escapes it. `multiTenantSafe = false` marks this. Use it for single-tenant or self-hosted installs, and for CI. Multi-tenant production needs the microVM driver.

## Firecracker driver (next)

This container has no `/dev/kvm`, so the driver is not built or tested here. It plugs in behind the same `SandboxDriver` interface. The orchestrator, edge, API, chat and tests need no change.

**What it needs: infrastructure**
- **Hosts with KVM:**
  - bare metal;
  - or, since February 2026, EC2 VMs with nested virtualization. This started on Intel 8th-generation types (C8i, M8i, R8i) and expanded in June 2026; check the live list. No Graviton.
  - Nested is cheaper per host but adds virtualization overhead. I have not measured that overhead; measure it before you choose.
- **A host image:** a recent LTS kernel, cgroups v2 (v1 slows snapshot restore), the Firecracker and jailer binaries, nftables. SMT off and the other steps in Firecracker's production host guide.
- **A guest kernel and rootfs build pipeline:**
  - a minimal `vmlinux`;
  - an ext4 base image with Node LTS, git, Chromium, the agent CLIs and `/opt/stagecraft`;
  - rebuilt and signed on each release.

**What it needs: code (my estimate: 3–5 weeks for one engineer who knows KVM)**
- **Jailer:**
  - one jailer per VM: chroot, its own uid/gid, the default seccomp filters, and a cgroup that `cgroups.ts` already manages;
  - a watchdog that kills hung VMMs.
- **Disks:**
  - the read-only base image;
  - a per-VM writable overlay;
  - the workspace as a second block device. Then tar restore goes away. This matters for real repos with 300 MB+ `node_modules`.
- **Network:**
  - a tap device per VM, which replaces the veth;
  - the same `10.231.n.0/24` plan and the same nftables rules;
  - tap devices made ahead in the warm pool, because creating them during restore is slow.
- **Guest agent on vsock:**
  - exec with env, cwd and stdout/stderr streams;
  - it implements `Sandbox.exec`, and secrets go over vsock, never into the image or the kernel command line;
  - the agent's persistent home becomes a small per-session disk.
- **Warm starts:**
  - snapshot/restore of a booted VM with `stagecraft` loaded.
  - Firecracker documents boot in about 125 ms. Third-party restore numbers range from single-digit to tens of milliseconds. I have measured none of them.
  - Clones of one snapshot share RNG state and identity. Each clone must reseed its entropy and get new IDs after restore; Firecracker warns about this.
- **Stats and limits:** read memory and CPU from the VM's cgroup, so `stats()` and the limits keep working.

**What it needs: around the code**
- **Fleet:**
  - a scheduler that bin-packs by memory;
  - one orchestrator per host plus a central store (Postgres in place of the JSON file);
  - the preview edge in front of all hosts, routing by session.
- **Security:**
  - a pen test of the whole layer before any multi-tenant beta (NFR-108);
  - the master key in a KMS.
- **Test:** the same `tests/cloud` suite, run against the Firecracker driver on a KVM CI runner.

## Measured here (namespace driver, small fixture repo)

| Metric | Result | Target |
|---|---|---|
| Snapshot build | ~0.9 s | — |
| Snapshot reuse (same lockfile) | ~17 ms | FR-107 |
| Session start, warm | p50 ~830 ms | NFR-201 ≤ 20 s |
| Resume via link | ~1.0 s | NFR-207 |

Caveat: the fixture has one dependency. A real repo has a 300 MB+ `node_modules`, so tar restore will dominate. That is why the Firecracker plan uses block-device snapshots.

## Long poles (not code)

- KVM hosts: bare metal, or EC2 VMs with nested virtualization (since 2026).
- A third-party pen test of this layer (NFR-108) before any multi-tenant beta.
- SOC 2 controls for the KEK. Move the master key to a KMS or HSM. Today it comes from env.
