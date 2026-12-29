#!/usr/bin/env node
// Deploy Stagecraft cloud (API + web app + preview edge + namespace sandboxes) into one Vercel
// Sandbox microVM, for trying it out. Not production: one VM, state lost when the VM stops,
// namespace driver (not multi-tenant safe), single-host previews.
//
// Env: VERCEL_TEAM_ID, VERCEL_PROJECT_ID, and VERCEL_TOKEN (or an HTTPS_PROXY that adds the
// Vercel credential). Options: --hours N (VM lifetime, default 5), --no-selftest.
// Prints the web app URL and a sign-in token.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Sandbox } from '@vercel/sandbox';
import { ProxyAgent, fetch as ufetch } from 'undici';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const hours = Number(args[args.indexOf("--hours") + 1] || 0.75) || 0.75;
const selftest = !args.includes('--no-selftest');
const log = (m) => console.log(`[deploy] ${m}`);

const teamId = process.env.VERCEL_TEAM_ID;
const projectId = process.env.VERCEL_PROJECT_ID;
if (!teamId || !projectId) throw new Error('Set VERCEL_TEAM_ID and VERCEL_PROJECT_ID');
let creds = { teamId, projectId, token: process.env.VERCEL_TOKEN };
if (!creds.token) {
  // Credential added by an outbound proxy: send no Authorization header, go through the proxy.
  const agent = new ProxyAgent(process.env.HTTPS_PROXY);
  const fetch = (url, init = {}) => {
    const { dispatcher: _d, ...rest } = init;
    const h = new Headers(rest.headers || {});
    h.delete('authorization');
    return ufetch(url, { ...rest, headers: h, dispatcher: agent });
  };
  creds = { teamId, projectId, token: 'proxy', fetch };
}

// ---------- bundle: the monorepo at HEAD + a demo customer repo ----------
const work = mkdtempSync(join(tmpdir(), 'sc-deploy-'));
log('packing the repo at HEAD');
execFileSync('git', ['archive', '--format=tar.gz', '-o', join(work, 'stagecraft.tgz'), 'HEAD'], { cwd: REPO });
const demo = join(work, 'demo');
cpSync(join(REPO, 'examples/ref-react-vite'), demo, { recursive: true, filter: (s) => !s.includes('node_modules') });
const pkg = JSON.parse(readFileSync(join(demo, 'package.json'), 'utf8'));
// The demo links the Stagecraft packages from the platform mount (customers install them from npm).
delete pkg.dependencies['@stagecraft/react'];
delete pkg.devDependencies['@stagecraft/core'];
delete pkg.scripts.stagecraft;
pkg.name = 'ledgerly-demo';
pkg.scripts.postinstall = 'node scripts/link-stagecraft.mjs';
writeFileSync(join(demo, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
execFileSync('mkdir', ['-p', join(demo, 'scripts')]);
writeFileSync(
  join(demo, 'scripts/link-stagecraft.mjs'),
  `import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
for (const p of ['core', 'react']) {
  const src = '/opt/stagecraft/packages/' + p;
  if (!existsSync(src)) continue;
  mkdirSync('node_modules/@stagecraft', { recursive: true });
  rmSync('node_modules/@stagecraft/' + p, { force: true, recursive: true });
  symlinkSync(src, 'node_modules/@stagecraft/' + p);
}
`,
);
writeFileSync(
  join(demo, 'vite.config.ts'),
  `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // @stagecraft/react is linked from outside the repo: keep one copy of React.
  resolve: { dedupe: ['react', 'react-dom', 'react-router-dom'] },
  server: { port: 5174, strictPort: true },
});
`,
);
execFileSync('tar', ['-czf', join(work, 'demo.tgz'), '-C', demo, '.']);

// ---------- VM ----------
log(`creating the VM (${hours} h)`);
let sb;
for (const h of [hours, 0.75]) {
  try {
    sb = await Sandbox.create({ ...creds, ports: [8080, 8443], timeout: Math.round(h * 3600_000), resources: { vcpus: 4 } });
    break;
  } catch (e) {
    log(`create failed with ${h} h: ${e.message}`);
  }
}
if (!sb) throw new Error('Could not create the sandbox');
const appUrl = sb.domain(8080);
const previewUrl = sb.domain(8443);
log(`VM ${sb.name}: app ${appUrl}, previews ${previewUrl}`);

const sh = async (cmd, { env, detached } = {}) => {
  const r = await sb.runCommand({ cmd: 'bash', args: ['-lc', cmd], sudo: true, env, detached });
  if (detached) return r;
  const out = (await r.stdout()) + (await r.stderr());
  if (r.exitCode !== 0) throw new Error(`failed (${r.exitCode}): ${cmd}\n${out.slice(-3000)}`);
  return out;
};

await sb.writeFiles([
  { path: '/tmp/stagecraft.tgz', content: readFileSync(join(work, 'stagecraft.tgz')) },
  { path: '/tmp/demo.tgz', content: readFileSync(join(work, 'demo.tgz')) },
]);
rmSync(work, { recursive: true, force: true });

log('installing system packages and the agent CLI');
await sh('export DEBIAN_FRONTEND=noninteractive; (apt-get install -y -q bubblewrap nftables git >/tmp/apt.log 2>&1 || (apt-get update -q >/dev/null && apt-get install -y -q bubblewrap nftables git >>/tmp/apt.log 2>&1))');
// The VM masks files under /proc; the kernel then refuses a fresh /proc in a user namespace
// (bwrap --proc). The VM is the outer boundary, so remove the masks.
await sh("for m in $(awk '$2 ~ /^\\/proc\\// {print $2}' /proc/mounts | sort -r); do umount \"$m\"; done; true");
await sh('npm i -g --no-audit --no-fund @anthropic-ai/claude-code >/tmp/claude-install.log 2>&1; which claude');

log('installing Stagecraft');
await sh('mkdir -p /opt/stagecraft && tar -xzf /tmp/stagecraft.tgz -C /opt/stagecraft && cd /opt/stagecraft && (npm ci --no-audit --no-fund && npm run build) >/tmp/npm-ci.log 2>&1 || (tail -40 /tmp/npm-ci.log; exit 1)');

log('making the demo repository');
await sh(`set -e
mkdir -p /opt/demo-src && tar -xzf /tmp/demo.tgz -C /opt/demo-src && cd /opt/demo-src
npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null 2>&1
git init -q -b main && git add -A && git -c user.email=demo@stagecraft.dev -c user.name=Demo commit -qm "Ledgerly demo app"
rm -rf /opt/demo.git && git clone -q --bare /opt/demo-src /opt/demo.git`);

if (selftest) {
  log('self-test: the cloud test suite in this VM');
  const out = await sh('cd /opt/stagecraft && npx vitest run tests/cloud/cloud.test.ts 2>&1 | tail -25').catch((e) => e.message);
  console.log(out.split('\n').filter((l) => /✓|×|Tests|FAIL|Error/.test(l)).join('\n'));
}

log('starting the control plane');
const secrets = {
  STAGECRAFT_MASTER_KEY: randomBytes(32).toString('base64'),
  STAGECRAFT_ADMIN_TOKEN: 'plat_' + randomBytes(24).toString('base64url'),
  STAGECRAFT_EDGE_SECRET: randomBytes(32).toString('base64url'),
};
await sh('mkdir -p /var/lib/stagecraft && nohup node /opt/stagecraft/packages/cloud/src/bin.ts > /var/log/stagecraft.log 2>&1 &', {
  env: {
    ...secrets,
    STAGECRAFT_PREVIEW_DOMAIN: new URL(previewUrl).host,
    STAGECRAFT_PREVIEW_ORIGIN: previewUrl,
    STAGECRAFT_APP_ORIGIN: appUrl,
    STAGECRAFT_PREVIEW_SCHEME: 'https',
    STAGECRAFT_API_PORT: '8080',
    STAGECRAFT_API_HOST: '0.0.0.0',
    STAGECRAFT_EDGE_PORT: '8443',
    STAGECRAFT_WARM_POOL: '1',
  },
});

const api = async (path, token, body) => {
  for (let i = 0; i < 60; i++) {
    const r = await sh(`curl -sS -m 600 -X ${body ? 'POST' : 'GET'} http://127.0.0.1:8080${path} -H 'authorization: Bearer ${token}' -H 'content-type: application/json' ${body ? `--data-binary @- <<'JSON'\n${JSON.stringify(body)}\nJSON` : ''}`).catch((e) => e.message);
    if (!/Connection refused|failed \(7\)/.test(r)) return JSON.parse(r);
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error('The control plane did not start; see /var/log/stagecraft.log');
};
const t = await api('/v1/tenants', secrets.STAGECRAFT_ADMIN_TOKEN, { id: 'demo', name: 'Demo org' });
if (!t.adminToken) throw new Error(`tenant: ${JSON.stringify(t)}`);
log('building the demo workspace (installs dependencies in a sandbox)');
const ws = await api('/v1/workspaces', t.adminToken, { repoUrl: '/opt/demo.git' });
if (ws.status !== 'ready') throw new Error(`workspace: ${JSON.stringify(ws).slice(0, 2000)}`);
log(`workspace ready in ${Math.round(ws.buildMs / 1000)} s`);

console.log(`
Stagecraft is running (VM ${sb.name}, stops in about ${hours} h).

  Web app:  ${appUrl}
  Token:    ${t.adminToken}

Sign in with the token, then: New → Start (Ledgerly demo). Add an Anthropic API key when the
chat asks for it. Logs: sudo tail -f /var/log/stagecraft.log in the VM.
`);
