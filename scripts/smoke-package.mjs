import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const repo = fileURLToPath(new URL('../', import.meta.url));
const name = 'agent-communication-mcp';
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

function artifact(spec) {
  if (/^agent-communication-mcp@(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(spec)) return spec;
  if (spec.endsWith('.tgz') && !spec.includes(':') && statSync(spec).isFile()) return resolve(spec);
  throw new Error('Expected a local .tgz or ' + name + '@X.Y.Z');
}

async function until(ready, timeout, message) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    if (ready()) return;
    await sleep(10);
  }
  throw new Error(message);
}

// The build may start a shell and tsc. Keep the whole group until the pipes close.
async function run(command, args, cwd, env, exercise) {
  const child = spawn(command, args, { cwd, env, detached: true });
  const pid = child.pid;
  let closed = false;
  let failure;
  let stdout = '';
  let stderr = '';
  child.once('error', error => { failure = error; });
  child.stdin.on('error', error => { failure = error; });
  child.once('close', () => { closed = true; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  if (!exercise) child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  try {
    if (exercise) await exercise(child, () => stderr, () => closed);
    else child.stdin.end();
    await until(() => closed, exercise ? 10_000 : 120_000,
      exercise ? 'server did not exit within 10000ms' : command + ' timed out');
    if (failure) throw failure;
    if (child.exitCode !== 0) throw new Error(command + ' failed\n' + stderr);
    assert(!stderr.includes('LOOPBACK_ONLY_BLOCKED'), 'Unexpected network access');
    return stdout.trim();
  } finally {
    if (!closed && pid) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      await until(() => closed, 5000, 'Child cleanup failed');
    }
  }
}

function response(line, id) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    throw new Error('stdout line is not JSON: ' + line);
  }
  assert.equal(message.jsonrpc, '2.0');
  assert.equal(message.id, id);
  const field = 'error' in message ? 'error' : 'result';
  assert.deepEqual(Object.keys(message).sort(), ['jsonrpc', 'id', field].sort());
  if (field === 'error') {
    assert(Number.isInteger(message.error.code));
    assert.equal(typeof message.error.message, 'string');
  }
  return message;
}

async function exercise(mode, terminate, context) {
  const { bin, env, cwd, version, basic, url, requests, problems } = context;
  const serverEnv = mode === 'cloud'
    ? { ...env, AGENT_COMM_TOKEN: 'fake-smoke', AGENT_COMM_API_URL: url }
    : { ...env, AGENT_COMM_DATA_DIR: join(cwd, 'data') };
  const handshake = readJson(join(repo, 'tests/fixtures/handshake-0.12.1.json'));
  const major = Number(process.versions.node.split('.')[0]);
  const expected = handshake.cases[(major < 20 ? 'node18-' : 'node22-') + mode];
  expected.initialize.serverInfo.version = version;
  const compare = (label, actual, baseline) => {
    if (basic) return;
    try {
      assert.deepEqual(actual, baseline);
    } catch (error) {
      problems.push(label + ': ' + error.message);
    }
  };

  const lines = [];
  await run(bin, [], cwd, serverEnv, async (child, stderr, closed) => {
    createInterface({ input: child.stdout }).on('line', line => lines.push(line));
    const wait = async ready => {
      await until(() => closed() || ready(), 15_000, 'Server response timed out');
      if (closed()) throw new Error('Premature exit\n' + stderr());
    };
    await wait(() => mode === 'cloud'
      ? /^Cloud mode: .+\r?\n/m.test(stderr())
      : stderr().includes('Agent Communication MCP Server started on stdio'));
    if (mode === 'cloud') assert.equal(/^Cloud mode: (.+)$/m.exec(stderr())[1], url);
    const send = data => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
    const request = async (id, method, params) => {
      send({ id, method, params });
      await wait(() => lines.length > 0);
      return response(lines.shift(), id);
    };
    const init = await request(1, 'initialize', {
      protocolVersion: handshake.request.protocolVersion,
      capabilities: {},
      clientInfo: { name: 'package-smoke', version: '1' },
    });
    assert.equal(init.result.serverInfo.version, version);
    compare('initialize result', init.result, expected.initialize);
    send({ method: 'notifications/initialized' });
    const list = await request(2, 'tools/list', {});
    assert(list.result.tools.length > 0 && Array.isArray(list.result.tools));
    compare('tools/list ' + mode + ' tools', list.result.tools, readJson(join(repo, 'tests/fixtures/tools-0.12.0.json'))[mode]);
    const unjoined = await request(3, 'tools/call', handshake.request.unjoinedSendMessage);
    assert(unjoined.error);
    compare('unjoined send_message error', unjoined.error, expected.unjoinedSendMessage);
    if (mode === 'cloud') {
      requests.length = 0;
      const rooms = await request(4, 'tools/call', { name: 'agent_communication_list_rooms', arguments: {} });
      assert.deepEqual(JSON.parse(rooms.result.content[0].text).rooms, []);
      assert(requests.length > 0, 'Missing GET /rooms');
      for (const ua of requests) {
        if (!basic && ua !== name + '/' + version) problems.push('User-Agent mismatch: got ' + JSON.stringify(ua));
      }
    }
    if (terminate) assert(child.kill('SIGTERM'));
    else child.stdin.end();
  });
  assert.equal(lines.length, 0, 'Unexpected JSON-RPC stdout');
}

// Only the approved tag workflow supplies expectedVersion, after confirming latest.
export async function smoke(spec, basic, expectedVersion) {
  const root = mkdtempSync(join(tmpdir(), 'agent-communication-mcp-smoke-'));
  console.error('smoke root ' + root);
  const requests = [];
  const server = createServer((req, res) => {
    if (req.method === 'GET' && new URL(req.url, 'http://127.0.0.1').pathname === '/rooms') {
      requests.push(req.headers['user-agent']);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"rooms":[]}');
    } else res.writeHead(404).end();
  });
  try {
    const cwd = join(root, 'install');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'package.json'), '{}');
    const paths = { PATH: dirname(process.execPath) + ':' + process.env.PATH, HOME: root, TMPDIR: root };
    const npmEnv = {
      ...paths,
      npm_config_userconfig: join(root, 'npmrc'),
      npm_config_globalconfig: join(root, 'global-npmrc'),
      npm_config_registry: 'https://registry.npmjs.org/',
      npm_config_update_notifier: 'false',
    };
    if (spec === undefined) {
      await run('npm', ['run', 'build'], repo, npmEnv);
      const packed = await run('npm', ['pack', '--json', '--pack-destination', root], repo, npmEnv);
      spec = join(root, JSON.parse(packed)[0].filename);
    }
    const source = expectedVersion ? name + '@latest' : artifact(spec);
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', source], cwd, npmEnv);
    const bin = join(cwd, 'node_modules/.bin', name);
    assert(existsSync(bin), 'Installed package has no node_modules/.bin/' + name);
    const manifest = readJson(join(cwd, 'node_modules', name, 'package.json'));
    const { version } = manifest;
    assert.equal(manifest.name, name);
    if (expectedVersion) assert.equal(version, expectedVersion);
    if (source.startsWith(name + '@') && !expectedVersion) assert.equal(source, name + '@' + version);
    const env = { ...paths, NODE_OPTIONS: '--require="' + join(repo, 'scripts/loopback-only.cjs') + '"' };
    assert.equal(await run(bin, ['--version'], cwd, env), version);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const problems = [];
    const context = { cwd, bin, version, env, basic, url, requests, problems };
    await exercise('file', false, context);
    await exercise('file', true, context);
    await exercise('cloud', false, context);
    await exercise('cloud', true, context);
    if (problems.length) throw new Error(problems.join('\n'));
  } finally {
    try {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      console.error('removed ' + root);
    }
  }
  console.log('package smoke passed (' + (basic ? 'basic' : 'strict') + '; Node ' + process.version + ')');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { values } = parseArgs({ options: { spec: { type: 'string' }, basic: { type: 'boolean' } } });
  await smoke(values.spec, values.basic);
}
