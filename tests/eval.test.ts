import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

function call(name: string, args: Record<string, unknown>) {
  return { tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

test('eval checks execution and persisted state even when final answers are correct', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent0-eval-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  // Resolve the built-in MCP server loader without picking up the developer's .env.
  await symlink(resolve('node_modules'), join(cwd, 'node_modules'), 'junction');
  const replies: unknown[] = [];
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'test', model: 'mock', choices: [{ message: replies.shift() }] }));
  });
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  async function run() {
    const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/eval.ts')], {
      cwd,
      env: {
        ...process.env, LLM_PROVIDER: 'kimi', MOONSHOT_MODEL: 'mock',
        MOONSHOT_API_KEY: 'test', MOONSHOT_BASE_URL: url,
        MCP_SERVERS_BASE64: 'invalid', JEV_ENABLED: 'true', TYPESAFE_API_KEY: 'test',
      },
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const code = await new Promise(resolve => child.once('close', resolve));
    assert.deepEqual(await readdir(cwd), ['node_modules']);
    return { code, output };
  }

  replies.push({ content: '5' }, call('add', { a: 17, b: 25 }), call('multiply', { a: 42, b: 2 }),
    { content: '84' }, call('memory_remember', { scope: 'projects', content: 'The project codename is Juniper.' }),
    { content: 'SAVED' });
  const good = await run();
  assert.equal(good.code, 0, good.output);
  assert.match(good.output, /3\/3 passed/);

  replies.push({ content: '5' }, { content: '84' },
    call('memory_remember', { scope: 'general', content: 'The project codename is Juniper.' }), { content: 'SAVED' });
  const bad = await run();
  assert.equal(bad.code, 1, bad.output);
  assert.match(bad.output, /unexpected tool sequence/);
  assert.match(bad.output, /incorrect stored memory/);
  assert.match(bad.output, /1\/3 passed/);
});
