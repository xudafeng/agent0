import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import dotenv from 'dotenv';
import { createFileAgentAutomationStore } from './agent-automation.js';
import { createFileArtifactStore } from './artifact.js';
import { createFileMissionStore } from './autonomy.js';
import { createFileToolExecutionLedger } from './execution-ledger.js';
import { mcpConfigKey } from './mcp-config.js';
import { createFileMemoryStore } from './memory.js';
import { createFilePersonalStateStore } from './personal-state.js';
import { getProvider } from './provider.js';
import { createFileRunStore } from './run-store.js';
import { createAgentRuntime } from './runtime.js';

dotenv.config({ path: '.env', override: true, quiet: true });
// Keep the CLI independent of personal integrations and routing services.
delete process.env[mcpConfigKey];
process.env.JEV_ENABLED = 'false';

const provider = getProvider();
const fact = 'The project codename is Juniper.';
const cases = [
  {
    name: 'simple arithmetic',
    prompt: 'What is 2 + 3? Reply with only the number. Do not use tools.',
    expected: '5',
    calls: [],
  },
  {
    name: 'dependent tool calls',
    prompt: 'Use add to sum 17 and 25. In the next turn use multiply to double the result. Reply with only the final number.',
    expected: '84',
    calls: ['add', 'multiply'],
  },
  {
    name: 'project memory',
    prompt: `Use memory_remember once to save this exact sentence in the projects scope: "${fact}" Then reply with only SAVED.`,
    expected: 'SAVED',
    calls: ['memory_remember'],
  },
];

async function evaluate(task: typeof cases[number]) {
  const root = await mkdtemp(join(tmpdir(), 'agent0-eval-'));
  const memoryStore = createFileMemoryStore(join(root, 'memory'), join(root, 'memory.md'));
  const allowed = new Set(['add', 'multiply', 'memory_remember']);
  const calls: string[] = [];
  const operands: unknown[][] = [];
  const results: unknown[] = [];
  let toolError = false;
  const start = performance.now();
  try {
    const runtime = await createAgentRuntime({
      provider: {
        generate(messages, tools, signal) {
          return provider.generate(messages, tools?.filter(tool => allowed.has(tool.name)), signal);
        },
      },
      toolPolicy: call => allowed.has(call.name) ? { action: 'allow' } : { action: 'deny', reason: 'Outside evaluation' },
      maxSteps: 5,
      skillDirectories: [],
      exaClient: null,
      memoryStore,
      runStore: createFileRunStore(join(root, 'runs')),
      executionLedger: createFileToolExecutionLedger(join(root, 'executions')),
      personalStateStore: createFilePersonalStateStore(join(root, 'personal')),
      missionStore: createFileMissionStore(join(root, 'missions')),
      artifactStore: createFileArtifactStore(join(root, 'artifacts')),
      agentAutomationStore: createFileAgentAutomationStore(join(root, 'automations')),
      tracePath: join(root, 'trace.ndjson'),
    });
    try {
      const run = await runtime.run(task.prompt, {
        signal: AbortSignal.timeout(90_000),
        onEvent(event) {
          if (event.type === 'tool_start') {
            const { a, b } = event.toolCall.arguments;
            operands.push([a, b]);
          }
          if (event.type !== 'tool_end') return;
          calls.push(event.name);
          results.push(JSON.parse(event.result).result);
          toolError ||= event.isError;
        },
      });
      const issues = [];
      if (run.text.trim() !== task.expected) issues.push('wrong final answer');
      if (toolError) issues.push('tool error');
      if (JSON.stringify(calls) !== JSON.stringify(task.calls)) issues.push('unexpected tool sequence');
      if (task.calls.includes('memory_remember')) {
        const entries = await memoryStore.list();
        if (entries.length !== 1 || entries[0]?.scope !== 'projects' || entries[0].content !== fact) {
          issues.push('incorrect stored memory');
        }
      }
      const matches = (index: number, x: number, y: number) => {
        const [a, b] = operands[index] ?? [];
        return (a === x && b === y) || (a === y && b === x);
      };
      if (task.calls.includes('multiply') && (
        !matches(0, 17, 25) || !matches(1, 42, 2) || results[0] !== 42 || results[1] !== 84 || run.steps !== 3
      )) {
        issues.push('expected separate add and multiply turns yielding 42 and 84');
      }
      return { issues, steps: run.steps, calls, ms: Math.round(performance.now() - start) };
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

let passed = 0;
for (const task of cases) {
  try {
    const report = await evaluate(task);
    const ok = report.issues.length === 0;
    if (ok) passed++;
    console.log(ok ? 'PASS' : 'FAIL', task.name, JSON.stringify(report));
  } catch (error) {
    console.error('ERROR', task.name, error instanceof Error ? error.message : String(error));
  }
}
console.log(`\n${passed}/${cases.length} passed`);
process.exitCode = passed === cases.length ? 0 : 1;
