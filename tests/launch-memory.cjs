// Run: node --test tests/launch-memory.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Runs agent/launch with stand-ins for uname, systemd and the program it starts.
function launch(t, { system = 'Linux', systemdRun = 0, cgroup = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr launch '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), group = path.join(root, 'cg/agent.service');
  fs.mkdirSync(bin);
  if (cgroup) fs.mkdirSync(group, { recursive: true });
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('uname', `echo ${system}`);
  stub('node', 'exit 0');
  stub('systemd-run', `printf '%s\\n' "$@" > "${root}/run"; exit ${systemdRun}`);
  stub('systemctl', 'echo /agent.service');
  stub('agent', 'echo "pid $$ args $*"');
  const r = spawnSync(path.join(__dirname, '../agent/launch'), ['agent', 'one', 'two words'], {
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HC_TERMINAL_ID: 't9', HERDR_CGROUP_ROOT: path.join(root, 'cg') } });
  const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };
  assert.equal(r.status, 0, r.stderr);
  const pid = r.stdout.match(/^pid (\d+) args one two words$/m)?.[1];
  assert.ok(pid, r.stdout);
  return { pid, stderr: r.stderr, args: read(path.join(root, 'run'))?.split('\n'), procs: read(path.join(group, 'cgroup.procs')) };
}

test('on Linux the agent itself moves into a limited service that outlives a killed process', t => {
  const r = launch(t);
  assert.equal(r.procs, r.pid);
  for (const a of [`--unit=herdr-agent-t9-${r.pid}`, 'OOMPolicy=continue', 'KillMode=process', 'MemoryMax=50%', 'MemorySwapMax=15%', `--pid=${r.pid}`])
    assert.ok(r.args.includes(a), a);
});

test('the agent still starts without a systemd user manager, or when it cannot move', t => {
  assert.equal(launch(t, { systemdRun: 1 }).procs, null);
  assert.match(launch(t, { cgroup: false }).stderr, /no memory limit of its own/);
});

test('macOS is left alone', t => {
  assert.equal(launch(t, { system: 'Darwin' }).args, undefined);
});
