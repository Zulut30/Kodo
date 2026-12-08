import test from 'node:test';
import assert from 'node:assert/strict';
import { runProcess, redact, subscriptionEnvironment, codexIsolationOverrides } from '../runtime/process.mjs';
import {
  ProviderError,
  requestJson,
  subscriptionStatus,
  sessionInvocation,
  parseSessionEvents,
  runSession,
  discoverProviders,
  analyzeGemini,
  decideJev,
  doctorProviders,
  classifyProviderFailure,
  providerSchema,
} from '../runtime/providers.mjs';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { research } from '../runtime/research.mjs';
import { planSchema, resultSchema, reviewSchema, validate } from '../runtime/contracts.mjs';
import { reviewContract } from '../runtime/engine-verification.mjs';
import { blockingFinding, settleReview } from '../runtime/engine-verification-helpers.mjs';
import { SESSION_SCHEMA, MILESTONE_SESSION_SCHEMA } from '../runtime/project-bootstrap.mjs';

const secrets = {
  GEMINI_API_KEY: 'test-gemini-secret-123',
  TYPESAFE_API_KEY: 'test-jev-secret-123',
  SCRAPEDO_TOKEN: 'test-scrape-secret-123',
  REDDIT_API_KEY: 'test-reddit-secret-123',
  GETX_API_KEY: 'test-x-secret-123',
};
const response = (value, status = 200, headers = {}) =>
  new Response(typeof value === 'string' ? value : JSON.stringify(value), { status, headers });
const schema = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false,
};
const models = [
  { id: 'codex:gpt-6.1-sol', client: 'codex', model: 'gpt-6.1-sol', available: true },
  { id: 'codex:gpt-6-astra', client: 'codex', model: 'gpt-6-astra', available: true },
];
const codexEvents = [
  { type: 'thread.started', thread_id: 'session-1' },
  { type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } },
  { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 3 } },
];

test('Worker environment strips provider secrets and API overrides while preserving ordinary variables', () => {
  const environment = subscriptionEnvironment({
    ...secrets,
    OPENAI_API_KEY: 'api-secret',
    ANTHROPIC_AUTH_TOKEN: 'oauth-secret',
    OPENAI_BASE_URL: 'https://other.example',
    ANTHROPIC_BASE_URL: 'https://other.example',
    GH_TOKEN: 'github-secret',
    KODO_HOME: '/private/state',
    CLAUDECODE: '1',
    KODO_PLAIN: 'state',
    CODEX_APP_TOOLS_PIPE_PATH: 'parent-tools-pipe',
    CODEX_SESSION_ID: 'parent-session',
    CODEX_PERMISSION_PROFILE: 'parent-profile',
    CODEX_HOME: '/subscription-home',
    ordinary: 'keep',
  });
  for (const name of [
    ...Object.keys(secrets),
    'OPENAI_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_BASE_URL',
    'ANTHROPIC_BASE_URL',
    'GH_TOKEN',
    'KODO_HOME',
    'CLAUDECODE',
    'KODO_PLAIN',
    'CODEX_APP_TOOLS_PIPE_PATH',
    'CODEX_SESSION_ID',
    'CODEX_PERMISSION_PROFILE',
  ])
    assert.equal(environment[name], undefined, name);
  assert.equal(environment.ordinary, 'keep');
  assert.equal(environment.CODEX_HOME, '/subscription-home');
});

test('Explicit clean subscription environments never reintroduce polluted parent variables', async () => {
  const polluted = {
    DATABASE_URL: 'fixture-private-database',
    GH_HOST: 'github.fixture',
    GH_CONFIG_DIR: '/fixture-github-auth',
    GITHUB_ENTERPRISE_HOST: 'github.fixture',
    SERVICE_BASE_URL: 'https://fixture-provider',
    SUBSCRIPTION_FIXTURE_PARENT_ONLY: 'parent-value',
  };
  const before = Object.fromEntries(Object.keys(polluted).map(name => [name, process.env[name]]));
  Object.assign(process.env, polluted);
  try {
    const clean = { PATH: 'fixture-client-path', CODEX_HOME: '/fixture-codex', ordinary: 'keep' };
    assert.deepEqual(subscriptionEnvironment(clean), clean);
    const seen = [];
    const result = await runSession(
      { client: 'codex', cwd: process.cwd(), prompt: 'fixture request', schema, readOnly: true, env: clean },
      {
        resolveClientImpl: async (client, environment) => {
          seen.push(environment);
          return { command: 'fixture', args: [] };
        },
        processImpl: async invocation => {
          seen.push(invocation.env);
          if (invocation.args.includes('status')) return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
          for (const event of codexEvents) invocation.onLine(JSON.stringify(event));
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.deepEqual(result.output, { ok: true });
    assert.equal(seen.length, 3);
    for (const environment of seen) assert.deepEqual(environment, clean);
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('Default subscription startup filters parent credentials while retaining native client discovery variables', async () => {
  const polluted = {
    DATABASE_URL: 'fixture-private-database',
    GH_HOST: 'github.fixture',
    GH_CONFIG_DIR: '/fixture-github-auth',
    GITHUB_USER: 'fixture-user',
    SERVICE_BASE_URL: 'https://fixture-provider',
    OPENAI_MODEL: 'api-model',
    ANTHROPIC_MODEL: 'api-model',
    ANTHROPIC_API_KEY: 'fixture-api-key',
    CLAUDECODE: '1',
    CODEX_APP_TOOLS_PIPE_PATH: 'fixture-pipe',
    CODEX_HOME: '/fixture-codex-home',
    SUBSCRIPTION_FIXTURE_ORDINARY: 'keep',
  };
  const before = Object.fromEntries(Object.keys(polluted).map(name => [name, process.env[name]]));
  Object.assign(process.env, polluted);
  try {
    const checked = [];
    const result = await runSession(
      { client: 'codex', cwd: process.cwd(), prompt: 'fixture request', schema, readOnly: true },
      {
        resolveClientImpl: async (client, environment) => {
          checked.push(environment);
          return { command: 'fixture', args: [] };
        },
        processImpl: async invocation => {
          checked.push(invocation.env);
          if (invocation.args.includes('status')) return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
          for (const event of codexEvents) invocation.onLine(JSON.stringify(event));
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.deepEqual(result.output, { ok: true });
    assert.equal(checked.length, 3);
    for (const environment of checked) {
      for (const name of Object.keys(polluted).filter(
        name => !['CODEX_HOME', 'SUBSCRIPTION_FIXTURE_ORDINARY'].includes(name),
      ))
        assert.equal(environment[name], undefined, name);
      assert.equal(environment.CODEX_HOME, '/fixture-codex-home');
      assert.equal(environment.SUBSCRIPTION_FIXTURE_ORDINARY, 'keep');
      const pathName = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH');
      assert.ok(pathName, 'The native client needs the inherited executable search path');
      assert.equal(environment[pathName], process.env[pathName]);
    }
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('Redaction removes known credentials, bearer headers and Scrape token URLs', () => {
  const raw = `https://api.scrape.do/?token=${secrets.SCRAPEDO_TOKEN}&url=public Authorization: Bearer abcdefghijklmnop ${secrets.GEMINI_API_KEY}`;
  const safe = redact(raw, secrets);
  assert.equal(safe.includes(secrets.SCRAPEDO_TOKEN), false);
  assert.equal(safe.includes(secrets.GEMINI_API_KEY), false);
  assert.equal(safe.includes('abcdefghijklmnop'), false);
  assert.match(safe, /\?token=\[REDACTED\]&url=public/);
});

test('Process runner passes literal stdin and streams complete lines without shell interpolation', async () => {
  const lines = [];
  const input = 'literal $() `code` & | ;\nsecond';
  const result = await runProcess({
    command: process.execPath,
    args: [
      '-e',
      "process.stdin.setEncoding('utf8');let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(s));",
    ],
    input,
    onLine: line => lines.push(line),
    timeoutMs: 10000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, input);
  assert.deepEqual(lines, ['literal $() `code` & | ;', 'second']);
});

test('Process runner cancels a running child and bounds captured output', async () => {
  const controller = new AbortController();
  const pending = runProcess({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    signal: controller.signal,
    timeoutMs: 10000,
  });
  controller.abort(new Error('test cancellation'));
  await assert.rejects(pending, /test cancellation/);
  await assert.rejects(
    runProcess({
      command: process.execPath,
      args: ['-e', "process.stdout.write('a'.repeat(8192));setInterval(()=>{},1000)"],
      maxOutputBytes: 100,
      timeoutMs: 10000,
    }),
    error => error.code === 'KODO_OUTPUT_LIMIT',
  );
});

test('Subscription checks accept subscription auth and reject API auth without a model call', async () => {
  const resolveClientImpl = async () => ({ command: 'fixture', args: [] });
  const codex = await subscriptionStatus('codex', {
    resolveClientImpl,
    processImpl: async invocation => {
      assert.deepEqual(invocation.args, ['login', 'status']);
      return { exitCode: 0, stdout: '', stderr: 'Logged in using ChatGPT' };
    },
  });
  assert.equal(codex.auth, 'subscription');
  await assert.rejects(
    subscriptionStatus('codex', {
      resolveClientImpl,
      processImpl: async () => ({ exitCode: 0, stdout: 'Logged in using API key', stderr: '' }),
    }),
    error => error.code === 'auth',
  );
  const claude = await subscriptionStatus('claude-code', {
    resolveClientImpl,
    processImpl: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }),
      stderr: '',
    }),
  });
  assert.equal(claude.available, true);
  await assert.rejects(
    subscriptionStatus('claude-code', {
      resolveClientImpl,
      processImpl: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ loggedIn: true, authMethod: 'api_key' }),
        stderr: '',
      }),
    }),
    error => error.code === 'auth',
  );
});

test('Client invocation uses exact session IDs, subscription mode and genuinely read-only reviewers', () => {
  const fresh = sessionInvocation({
    client: 'codex',
    model: 'gpt-6.1-sol',
    cwd: '/project',
    readOnly: true,
    schemaPath: '/schema.json',
  });
  assert.ok(fresh.args.includes('read-only'));
  assert.ok(fresh.args.includes('--no-daemon'));
  assert.ok(fresh.args.includes('sandbox_mode="read-only"'));
  assert.ok(sessionInvocation({ client: 'codex', cwd: '/project' }).args.includes('sandbox_mode="workspace-write"'));
  assert.ok(fresh.args.includes('forced_login_method="chatgpt"'));
  assert.equal(fresh.args.at(-1), '-');
  const resumed = sessionInvocation({ client: 'codex', sessionId: 'exact-session', cwd: '/project' });
  assert.deepEqual(resumed.args.slice(resumed.args.indexOf('exec')), [
    'exec',
    'resume',
    'exact-session',
    '--json',
    '-',
  ]);
  assert.equal(fresh.args.includes('--ignore-user-config'), false);
  if (process.platform === 'win32') assert.ok(fresh.args.includes('windows.sandbox="elevated"'));
  assert.equal(resumed.args.includes('--last'), false);
  assert.throws(
    () => sessionInvocation({ client: 'codex', readOnly: true, sessionId: 'prior-write-session' }),
    error => error.code === 'invalid_output',
  );
  const claude = sessionInvocation({ client: 'claude-code', readOnly: true, schema });
  assert.equal(claude.args[claude.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(claude.args.includes('--strict-mcp-config'));
  assert.equal(claude.args.includes('--bare'), false);
  assert.match(claude.sessionId, /^[a-f0-9-]{36}$/);
  assert.throws(
    () => sessionInvocation({ client: 'unknown' }),
    error => error.code === 'unavailable',
  );
});

test('Codex isolation overrides disable configured MCPs and plugins without rewriting user files', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kodo-isolation-test-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('kodo-isolation-test-'));
    await rm(directory, { recursive: true, force: true });
  });
  const home = path.join(directory, 'home'),
    project = path.join(directory, 'project');
  await mkdir(home);
  await mkdir(path.join(project, '.codex'), { recursive: true });
  await mkdir(path.join(project, '.git'));
  const userConfig =
    '[windows]\nsandbox="elevated"\n[mcp_servers."remote-tools"]\nurl="https://example.invalid/mcp"\n[mcp_servers.local]\ncommand="some-client"\n[plugins."some-plugin@market"]\nenabled=true\n';
  const projectConfig = '[mcp_servers.project]\ncommand="project-server"\n';
  await writeFile(path.join(home, 'config.toml'), userConfig);
  await writeFile(path.join(project, '.codex/config.toml'), projectConfig);
  const args = await codexIsolationOverrides(project, { CODEX_HOME: home });
  // Codex splits the -c key path on dots literally: a quoted segment names a different, incomplete server.
  assert.ok(args.includes('mcp_servers.remote-tools.enabled=false'));
  assert.ok(args.includes('mcp_servers.local.enabled=false'));
  assert.ok(args.includes('mcp_servers.project.enabled=false'));
  assert.ok(args.includes('plugins.some-plugin@market.enabled=false'));
  assert.equal(
    args.some(value => value.includes('"') && value !== 'notify=[]'),
    false,
  );
  assert.ok(args.includes('notify=[]'));
  assert.equal(
    args.some(value => value.includes('sandbox_mode')),
    false,
  );
  assert.equal(await readFile(path.join(home, 'config.toml'), 'utf8'), userConfig);
  assert.equal(await readFile(path.join(project, '.codex/config.toml'), 'utf8'), projectConfig);
});

test('Codex isolation refuses MCP and plugin names that a -c key path cannot address', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kodo-isolation-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = path.join(directory, 'project');
  await mkdir(path.join(project, '.git'), { recursive: true });
  for (const [index, table] of [
    'mcp_servers."source.with.dot"',
    'mcp_servers."with space"',
    'plugins."a=b"',
  ].entries()) {
    const home = path.join(directory, `home-${index}`);
    await mkdir(home);
    await writeFile(path.join(home, 'config.toml'), `[${table}]\nenabled=true\n`);
    await assert.rejects(
      codexIsolationOverrides(project, { CODEX_HOME: home }),
      error => /запуск инструментов не начат/.test(error.message) && !error.message.includes(table),
    );
  }
});

test('Provider event parser requires completion, exact output contract and session identity', () => {
  const result = parseSessionEvents('codex', codexEvents, { schema, model: 'gpt-6.1-sol' });
  assert.equal(result.sessionId, 'session-1');
  assert.deepEqual(result.output, { ok: true });
  assert.equal(result.usage.input_tokens, 10);
  assert.throws(
    () => parseSessionEvents('codex', codexEvents.slice(0, 2), { schema }),
    error => error.code === 'invalid_output',
  );
  assert.throws(
    () =>
      parseSessionEvents(
        'codex',
        [
          ...codexEvents.slice(0, 1),
          { type: 'item.completed', item: { type: 'agent_message', text: '{"wrong":true}' } },
          codexEvents[2],
        ],
        { schema },
      ),
    error => error.code === 'invalid_output',
  );
  const claude = parseSessionEvents(
    'claude-code',
    [
      { type: 'system', subtype: 'init', session_id: 'claude-exact' },
      { type: 'result', subtype: 'success', structured_output: { ok: false }, usage: { output_tokens: 2 } },
    ],
    { schema },
  );
  assert.deepEqual(claude.output, { ok: false });
  assert.equal(claude.sessionId, 'claude-exact');
  assert.throws(
    () =>
      parseSessionEvents('claude-code', [{ type: 'result', is_error: true, result: 'Usage limit reached' }], {
        schema,
        sessionId: 's',
      }),
    error => error.code === 'quota',
  );
});

test('Native parser adds nullable metrics while preserving the original usage result', () => {
  const events = [
    ...codexEvents.slice(0, 2),
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20 } },
  ];
  const result = parseSessionEvents('codex', events, { schema, durationMs: 25 });
  assert.equal(result.usage.cached_input_tokens, 80);
  assert.equal(result.metrics.usage.totalTokens, 120);
  assert.equal(result.metrics.durationMs, 25);
  assert.equal(result.metrics.nativeRequestCount, null);
});

test('Native session returns monotonic metrics and sanitized completed tool counts', async () => {
  let now = 100;
  const result = await runSession(
    { client: 'codex', cwd: process.cwd(), prompt: 'fixture task', schema },
    {
      nowImpl: () => now,
      resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
      processImpl: async invocation => {
        if (invocation.args.includes('status')) return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
        const item = { id: 'cmd-1', type: 'command_execution', command: secrets.GEMINI_API_KEY };
        for (const event of [
          { type: 'item.started', item },
          { type: 'item.completed', item },
          { type: 'item.completed', item },
          ...codexEvents,
        ])
          invocation.onLine(JSON.stringify(event));
        now = 137.5;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  assert.equal(result.metrics.durationMs, 37.5);
  assert.equal(result.metrics.toolSteps, 1);
  assert.equal(result.metrics.usage.totalTokens, 13);
  assert.equal(JSON.stringify(result.metrics).includes(secrets.GEMINI_API_KEY), false);
});

test('Native failures retain safe attempt metrics and observed usage on the error', async () => {
  await assert.rejects(
    runSession(
      { client: 'codex', cwd: process.cwd(), prompt: 'fixture task', schema },
      {
        resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
        processImpl: async invocation => {
          if (invocation.args.includes('status')) return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
          for (const event of [
            { type: 'item.completed', item: { id: 'failed-command', type: 'command_execution' } },
            ...codexEvents,
            { type: 'turn.failed', error: { message: 'Usage limit reached' } },
          ])
            invocation.onLine(JSON.stringify(event));
          return { exitCode: 1, stdout: '', stderr: 'Usage limit reached' };
        },
      },
    ),
    error =>
      error.code === 'quota' &&
      error.metrics.toolSteps === 1 &&
      error.metrics.usage.totalTokens === 13 &&
      error.metrics.durationMs >= 0,
  );
});

test('Claude native metrics retain separate cache semantics without retaining tool payloads', async () => {
  const result = await runSession(
    { client: 'claude-code', cwd: process.cwd(), prompt: 'fixture task', schema, env: {} },
    {
      resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
      processImpl: async invocation => {
        if (invocation.args.includes('status'))
          return { exitCode: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' };
        const assistant = {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 'claude-tool-1', name: 'Read', input: secrets }] },
        };
        for (const event of [
          assistant,
          assistant,
          {
            type: 'result',
            subtype: 'success',
            structured_output: { ok: true },
            usage: { input_tokens: 2, cache_read_input_tokens: 10, cache_creation_input_tokens: 3, output_tokens: 4 },
          },
        ])
          invocation.onLine(JSON.stringify(event));
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  assert.equal(result.usage.input_tokens, 2);
  assert.equal(result.metrics.usage.totalTokens, 19);
  assert.equal(result.metrics.toolSteps, 1);
  assert.equal(JSON.stringify(result.metrics).includes(secrets.GEMINI_API_KEY), false);
});

test('Invalid native output and interrupted processes retain unknown usage and preserve abort identity', async () => {
  const controller = new AbortController(),
    reason = new Error('fixture cancelled');
  const dependencies = {
    resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
    processImpl: async invocation => {
      if (invocation.args.includes('status')) return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
      invocation.onLine(JSON.stringify({ type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution' } }));
      if (invocation.signal) {
        controller.abort(reason);
        throw reason;
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  await assert.rejects(
    runSession({ client: 'codex', cwd: process.cwd(), prompt: 'fixture task', schema }, dependencies),
    error =>
      error.code === 'invalid_output' && error.metrics.usage.totalTokens === null && error.metrics.toolSteps === 1,
  );
  await assert.rejects(
    runSession(
      { client: 'codex', cwd: process.cwd(), prompt: 'fixture task', signal: controller.signal },
      dependencies,
    ),
    error => error === reason && error.metrics.toolSteps === 1 && error.metrics.nativeRequestCount === null,
  );
});

test('Session adapter emits identity before completion and never streams tool payloads', async () => {
  const streamed = [],
    invocations = [];
  const result = await runSession(
    {
      client: 'codex',
      model: 'gpt-6.1-sol',
      cwd: process.cwd(),
      prompt: 'literal prompt with $() &',
      schema,
      readOnly: true,
      env: secrets,
      onEvent: event => streamed.push(event),
    },
    {
      resolveClientImpl: async () => ({ command: 'fixture', args: ['launcher.js'] }),
      processImpl: async invocation => {
        invocations.push(invocation);
        if (invocation.args.includes('status')) return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
        for (const event of [
          ...codexEvents.slice(0, 1),
          { type: 'item.completed', item: { type: 'command_execution', aggregated_output: secrets.GEMINI_API_KEY } },
          ...codexEvents.slice(1),
        ])
          invocation.onLine(JSON.stringify(event));
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  assert.deepEqual(result.output, { ok: true });
  assert.equal(streamed[0].sessionId, 'session-1');
  assert.equal(JSON.stringify(streamed).includes(secrets.GEMINI_API_KEY), false);
  assert.equal(invocations[1].input, 'literal prompt with $() &');
  assert.equal(invocations[1].env.GEMINI_API_KEY, undefined);
});

test('Provider schema normalization removes unsupported uniqueness only from wire schemas', async () => {
  const original = {
    type: 'object',
    properties: {
      dependsOn: { type: 'array', items: { type: 'string' }, uniqueItems: true },
      uniqueItems: { type: 'string' },
      literal: { const: { uniqueItems: true } },
    },
    required: ['dependsOn', 'uniqueItems', 'literal'],
    additionalProperties: false,
  };
  const normalized = providerSchema(original);
  assert.equal(normalized.properties.dependsOn.uniqueItems, undefined);
  assert.deepEqual(normalized.properties.uniqueItems, { type: 'string' });
  assert.deepEqual(normalized.properties.literal.const, { uniqueItems: true });
  assert.equal(original.properties.dependsOn.uniqueItems, true);
  let observedWireSchema;
  await assert.rejects(
    runSession(
      {
        client: 'codex',
        model: 'gpt-6.1-sol',
        cwd: process.cwd(),
        prompt: 'Return a dependency list',
        schema: original,
        readOnly: true,
      },
      {
        resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
        processImpl: async invocation => {
          if (invocation.args.includes('status')) return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
          observedWireSchema = JSON.parse(
            await readFile(invocation.args[invocation.args.indexOf('--output-schema') + 1], 'utf8'),
          );
          for (const event of [
            { type: 'thread.started', thread_id: 'schema-session' },
            {
              type: 'item.completed',
              item: {
                type: 'agent_message',
                text: JSON.stringify({
                  dependsOn: ['task-a', 'task-a'],
                  uniqueItems: 'ordinary property',
                  literal: { uniqueItems: true },
                }),
              },
            },
            { type: 'turn.completed' },
          ])
            invocation.onLine(JSON.stringify(event));
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    ),
    error => error.code === 'invalid_output' && /duplicate/.test(error.message),
  );
  assert.equal(observedWireSchema.properties.dependsOn.uniqueItems, undefined);
});

test('Discovery keeps providers isolated by default and excludes unavailable models after live checks', async () => {
  const options = {
    statusImpl: async () => ({ available: true }),
    cacheImpl: async () => [{ slug: 'gpt-6.1-sol' }, { slug: 'gpt-6-astra' }],
  };
  const local = await discoverProviders({ client: 'codex' }, options);
  assert.ok(local.every(item => item.client === 'codex'));
  assert.equal(local.find(item => item.model === 'gpt-6.1-terra').available, false);
  let codexSchema;
  const mixed = await discoverProviders(
    { client: 'claude-code', providers: 'both', primaryModel: 'sonnet' },
    {
      ...options,
      live: true,
      sessionImpl: async invocation => {
        if (invocation.client === 'codex') codexSchema = invocation.schema;
        if (invocation.model === 'opus') throw new ProviderError('model unavailable');
        return { output: { ok: true } };
      },
    },
  );
  assert.equal(mixed[0].model, 'sonnet');
  assert.deepEqual(codexSchema.properties.ok, { type: 'boolean', const: true });
  assert.ok(mixed.some(item => item.client === 'codex'));
  assert.equal(mixed.find(item => item.model === 'opus').available, false);
  assert.equal(mixed.find(item => item.model === 'sonnet').verified, true);
});

test('Discovery respects configured model allowlists and never adds an unapproved primary', async () => {
  const options = {
    config: { models: { codex: ['gpt-6.1-sol'], 'claude-code': ['sonnet'] } },
    statusImpl: async () => ({ available: true }),
    cacheImpl: async () => [{ slug: 'gpt-6.1-sol' }, { slug: 'gpt-6-astra' }],
  };
  const result = await discoverProviders({ client: 'codex', providers: 'both', primaryModel: 'gpt-6-astra' }, options);
  assert.deepEqual(
    result.map(item => item.id),
    ['codex:gpt-6.1-sol', 'claude-code:sonnet'],
  );
  assert.ok(result.every(item => item.available));
  const unavailable = await discoverProviders(
    { client: 'codex' },
    { ...options, config: { models: { codex: ['not-in-catalog'] } } },
  );
  assert.deepEqual(
    unavailable.map(item => [item.model, item.available]),
    [['not-in-catalog', false]],
  );
  const empty = await discoverProviders({ client: 'codex' }, { ...options, config: { models: { codex: [] } } });
  assert.deepEqual(empty, []);
  await assert.rejects(
    discoverProviders({ client: 'codex' }, { ...options, config: { models: { codex: 'gpt-6.1-sol' } } }),
    error => error.code === 'invalid_output',
  );
});

test('HTTP requests retry transient service failures but surface auth and quota with redaction', async () => {
  let calls = 0;
  const result = await requestJson('https://api.example.test/data', {
    fetchImpl: async () => (++calls === 1 ? response({ error: 'retry' }, 503) : response({ ok: true })),
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(
    requestJson('https://api.example.test/data', {
      secrets,
      fetchImpl: async () => {
        calls++;
        return response({ error: secrets.GEMINI_API_KEY }, 401);
      },
    }),
    error => error.code === 'auth' && !error.message.includes(secrets.GEMINI_API_KEY),
  );
  assert.equal(calls, 1);
  await assert.rejects(
    requestJson('https://api.example.test/data', {
      fetchImpl: async () => response({ error: 'quota' }, 429, { 'Retry-After': '120' }),
    }),
    error => error.code === 'quota' && Date.parse(error.retryAt) > Date.now(),
  );
  await assert.rejects(
    requestJson('https://api.example.test/data', { fetchImpl: async () => response('not-json') }),
    error => error.code === 'invalid_output',
  );
  assert.equal(classifyProviderFailure('Model unavailable').code, 'unavailable');
  assert.equal(
    classifyProviderFailure('Failed to authenticate: OAuth session expired and could not be refreshed').code,
    'auth',
  );
});

test('Gemini analysis uses the configured model and rejects invented file evidence', async () => {
  let invocation;
  const fetchImpl = async (url, options) => {
    invocation = { url, options };
    return response({
      modelVersion: 'gemini-4-argon',
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  summary: 'Project inspected',
                  files: ['src/app.mjs'],
                  limitations: ['Runtime not checked'],
                }),
              },
            ],
          },
        },
      ],
    });
  };
  const result = await analyzeGemini(
    { task: 'Add export', files: [{ path: 'src/app.mjs', content: 'export const value=1;' }] },
    { secrets, fetchImpl },
  );
  assert.deepEqual(result.files, ['src/app.mjs']);
  assert.match(invocation.url, /models\/gemini-4-argon:generateContent$/);
  assert.equal(invocation.options.headers['x-goog-api-key'], secrets.GEMINI_API_KEY);
  assert.equal(invocation.url.includes(secrets.GEMINI_API_KEY), false);
  assert.equal(JSON.parse(invocation.options.body).generationConfig.responseMimeType, 'application/json');
  await assert.rejects(
    analyzeGemini({ task: 'test', files: [] }, { secrets, fetchImpl }),
    error => error.code === 'invalid_output',
  );
  await assert.rejects(analyzeGemini({ task: 'test' }), error => error.code === 'auth');
});

test('Gemini research query remains optional and enforces a nonempty 250 character boundary', async () => {
  const analyze = researchQuery =>
    analyzeGemini(
      { task: 'Добавь поиск в каталоге проекта', files: [] },
      {
        secrets,
        fetchImpl: async (_url, options) => {
          assert.match(
            JSON.parse(options.body).contents[0].parts[0].text,
            /concise English search query of 4-12 technical keywords/,
          );
          const output = {
            summary: 'Relevant architecture',
            files: [],
            limitations: [],
            ...(researchQuery === undefined ? {} : { researchQuery }),
          };
          return response({ candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }] });
        },
      },
    );
  assert.equal((await analyze(undefined)).researchQuery, undefined);
  assert.equal((await analyze('  Node.js CLI  SQLite search APIs  ')).researchQuery, 'Node.js CLI SQLite search APIs');
  assert.equal((await analyze('a'.repeat(250))).researchQuery.length, 250);
  for (const value of ['a'.repeat(251), '', '   ', null, { query: 'sqlite' }])
    await assert.rejects(analyze(value), error => error.code === 'invalid_output');
});

function jevOutput({
  model = models[0].id,
  modelConfidence = 0.95,
  parallel = 'parallel',
  parallelConfidence = 0.95,
  session = 'fresh',
} = {}) {
  return {
    model: 'jev-1.14.0',
    answers: {
      model: { type: 'choice', choice: model, confidence: modelConfidence },
      execution: { type: 'choice', choice: parallel, confidence: parallelConfidence },
      session: { type: 'choice', choice: session, confidence: 0.95 },
    },
  };
}

test('Jev scheduling question distinguishes active work from completed ancestors and blocked descendants', async () => {
  let request;
  const node = {
    id: 'context',
    parallelismFacts: { taskReady: true, compatibleReadyPeers: [{ id: 'qa' }], conflictingActivePeers: [] },
    coordination: [
      { id: 'ancestor', status: 'integrated' },
      { id: 'future', status: 'pending' },
    ],
  };
  const result = await decideJev(
    { task: 'Prepared worktree task', models, node },
    {
      secrets,
      fetchImpl: async (url, options) => {
        request = JSON.parse(options.body);
        return response(jevOutput({ parallelConfidence: 0.74 }));
      },
    },
  );
  assert.deepEqual(request.state.node, node);
  assert.match(request.questions.execution.instructions, /parallelismFacts/);
  assert.match(request.questions.execution.instructions, /completed ancestors.*blocked descendants/i);
  assert.match(request.questions.execution.instructions, /snapshot/i);
  assert.match(request.questions.execution.criteria.serial, /active|ready/i);
  assert.equal(result.parallel, false, 'richer evidence does not override conservative typed confidence');
  assert.equal(result.parallelConfidence, 0.74);
});

test('Jev exposes independent confidence for model execution and session decisions', async () => {
  const models = [
    { id: 'sol', client: 'codex', model: 'gpt-6.1-sol' },
    { id: 'astra', client: 'codex', model: 'gpt-6-astra' },
  ];
  const value = {
    model: 'fixture-jev',
    answers: {
      model: { type: 'choice', choice: 'sol', confidence: 0.2 },
      execution: { type: 'choice', choice: 'parallel', confidence: 0.95 },
      session: { type: 'choice', choice: 'fresh', confidence: 0.1 },
    },
  };
  const result = await decideJev(
    { task: 'Independent prepared module', models, node: { id: 'module', parallel: true } },
    {
      secrets,
      fetchImpl: async () =>
        new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
  );
  assert.equal(result.model, 'astra');
  assert.equal(result.parallel, true);
  assert.equal(result.modelConfidence, 0.2);
  assert.equal(result.parallelConfidence, 0.95);
  assert.equal(result.sessionConfidence, 0.1);
  assert.equal(result.confidence, 0.1);
});

test('Jev selects only allowed models and falls back conservatively for uncertainty or service failure', async () => {
  let request;
  const result = await decideJev(
    { task: 'Implement export', models, node: { id: 'export' } },
    {
      secrets,
      fetchImpl: async (url, options) => {
        request = JSON.parse(options.body);
        return response(jevOutput());
      },
    },
  );
  assert.equal(result.model, models[0].id);
  assert.equal(result.parallel, true);
  assert.deepEqual(
    Object.keys(request.questions.model.criteria),
    models.map(item => item.id),
  );
  const uncertain = await decideJev(
    { task: 'Hard change', models, node: { id: 'x' } },
    {
      secrets,
      fetchImpl: async () =>
        response(jevOutput({ modelConfidence: 0.2, parallelConfidence: 0.3, session: 'continue' })),
    },
  );
  assert.equal(uncertain.model, models[1].id);
  assert.equal(uncertain.parallel, false);
  assert.equal(uncertain.sessionMode, 'fresh');
  const invalid = await decideJev(
    { task: 'test', models },
    { secrets, fetchImpl: async () => response(jevOutput({ model: 'unapproved-api' })) },
  );
  assert.equal(invalid.fallback, true);
  assert.equal(invalid.model, models[0].id);
  const failed = await decideJev(
    { task: 'test', models },
    { secrets, fetchImpl: async () => response({ error: 'unauthorized' }, 401) },
  );
  assert.equal(failed.fallback, true);
  assert.equal(failed.parallel, false);
  await assert.rejects(decideJev({ task: 'test', models: [] }, { secrets }), error => error.code === 'unavailable');
});

test('Research attempts all sources, caches successful lookups and never uses write endpoints', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('redditapis'))
      return response({
        data: {
          children: [
            {
              data: {
                title: 'Library discussion',
                permalink: '/r/node/comments/123/library',
                selftext: 'Useful library',
              },
            },
          ],
        },
      });
    if (url.includes('getxapi')) return response({ tweets: [{ id: '456', text: 'A useful sqlite library' }] });
    const target = new URL(url).searchParams.get('q');
    if (target.includes('github.com'))
      return response('<a href="https://github.com/example/library">Library repository</a>');
    if (target.includes('ycombinator'))
      return response('<a href="https://news.ycombinator.com/item?id=789">Discussion</a>');
    return response('<a href="https://nodejs.org/api/sqlite.html">SQLite documentation</a>');
  };
  const result = await research({ task: 'nodejs sqlite', budget: 5 }, { secrets, fetchImpl });
  assert.equal(result.requests, 5);
  assert.deepEqual([...new Set(result.items.map(item => item.source))].sort(), [
    'docs',
    'github',
    'hackernews',
    'reddit',
    'x',
  ]);
  assert.equal(result.errors.length, 0);
  assert.ok(calls.every(call => call.options.method === 'GET'));
  assert.equal(
    result.items.find(item => item.source === 'reddit').url,
    'https://www.reddit.com/r/node/comments/123/library',
  );
  assert.ok(result.items.every(item => item.verification.startsWith('discovery only')));
  const again = await research({ task: 'nodejs sqlite', cache: result.cache, budget: 0 }, { secrets, fetchImpl });
  assert.equal(again.requests, 0);
  assert.equal(calls.length, 5);
  assert.deepEqual(again.items, result.items);
});

test('Research obeys its request ceiling and a failed source does not stop remaining sources', async () => {
  let calls = 0;
  const limited = await research(
    { task: 'sqlite', budget: 2 },
    {
      secrets,
      fetchImpl: async () => {
        calls++;
        return response({ results: [] });
      },
    },
  );
  assert.equal(calls, 2);
  assert.equal(limited.requests, 2);
  assert.equal(limited.errors.filter(item => item.code === 'budget').length, 3);
  const mixed = await research(
    { task: 'sqlite', budget: 5 },
    {
      secrets,
      fetchImpl: async url =>
        url.includes('redditapis') ? response({ error: secrets.REDDIT_API_KEY }, 403) : response({ results: [] }),
    },
  );
  assert.equal(mixed.requests, 5);
  assert.equal(mixed.errors[0].source, 'reddit');
  assert.equal(mixed.errors[0].code, 'auth');
  assert.equal(JSON.stringify(mixed.errors).includes(secrets.REDDIT_API_KEY), false);
  const serviceErrors = await research(
    { task: 'sqlite', budget: 5 },
    { secrets, fetchImpl: async () => response({ status: 'error', message: 'authentication required' }) },
  );
  assert.equal(serviceErrors.errors.length, 5);
  assert.ok(serviceErrors.errors.every(error => error.code === 'auth'));
});

test('Research isolates JSON sources and retains only relevant documentation candidates', async () => {
  const result = await research(
    { task: 'Node.js sqlite search APIs', budget: 5 },
    {
      secrets,
      fetchImpl: async url => {
        if (url.includes('redditapis') || url.includes('getxapi')) return response({ results: [] });
        const query = new URL(url).searchParams.get('q');
        if (query.includes('site:github.com'))
          return response({
            organic_results: [
              { link: 'https://unrelated.test/sqlite', title: 'SQLite repository mirror' },
              { link: 'https://github.com/topics/sqlite', title: 'SQLite topics' },
              { link: 'https://github.com/example/sqlite-library', title: 'SQLite library' },
              { link: 'https://github.com.evil.test/example/sqlite-library', title: 'SQLite misleading host' },
            ],
          });
        if (query.includes('site:news.ycombinator.com'))
          return response({
            organic_results: [
              { link: 'https://ycombinator.com/companies', title: 'SQLite startup' },
              { link: 'https://news.ycombinator.com/', title: 'Hacker News sqlite' },
              { link: 'https://news.ycombinator.com/item?id=12345', title: 'SQLite discussion' },
              { link: 'https://news.ycombinator.com/item?id=invalid', title: 'Invalid item' },
            ],
          });
        return response({
          organic_results: [
            { link: 'https://keetools.io/explorer/blocks', title: 'Latest blocks' },
            { link: 'https://docs.unrelated.test/coins', title: 'Digital currencies' },
            { link: 'https://blog.example.test/sqlite', title: 'SQLite comparison' },
            { link: 'https://nodejs.org/api/sqlite.html', title: 'Node.js SQLite documentation' },
            { link: 'https://docs.github.com/en/rest/search', title: 'Search API documentation' },
          ],
        });
      },
    },
  );
  assert.deepEqual(
    result.items.map(item => [item.source, item.url]),
    [
      ['github', 'https://github.com/example/sqlite-library'],
      ['hackernews', 'https://news.ycombinator.com/item?id=12345'],
      ['docs', 'https://nodejs.org/api/sqlite.html'],
      ['docs', 'https://docs.github.com/en/rest/search'],
    ],
  );
  assert.ok(result.items.every(item => item.verification.startsWith('discovery only')));
});

test('Research bounds the outgoing query and filters off-source HTML links', async () => {
  const queries = [];
  const result = await research(
    { task: 'sqlite '.repeat(100), budget: 5 },
    {
      secrets,
      fetchImpl: async url => {
        const parsed = new URL(url);
        queries.push(parsed.searchParams.get('q'));
        if (!url.includes('scrape.do')) return response({ results: [] });
        return response(
          '<a href="https://unrelated.test/sqlite">Unrelated SQLite</a><a href="https://github.com/example/sqlite">SQLite repository</a><a href="https://news.ycombinator.com/item?id=99">SQLite discussion</a><a href="https://nodejs.org/api/sqlite.html">SQLite docs</a>',
        );
      },
    },
  );
  assert.equal(queries[0].length, 250);
  assert.equal(queries[1].length, 250);
  assert.ok(queries.slice(2).every(query => query.length < 280));
  assert.deepEqual(
    result.items.map(item => item.source),
    ['github', 'hackernews', 'docs'],
  );
});

test('doctorProviders checks only the selected client and warns on missing optional keys', async () => {
  const checkedClients = [];
  const checks = await doctorProviders(
    {
      client: 'claude-code',
      secrets: { GEMINI_API_KEY: secrets.GEMINI_API_KEY },
      config: { client: 'claude-code' },
    },
    {
      subscriptionStatusImpl: async selected => {
        checkedClients.push(selected);
        if (selected !== 'claude-code') throw new ProviderError('codex not logged in', 'auth');
        return { client: selected, available: true, auth: 'subscription' };
      },
    },
  );
  assert.deepEqual(checkedClients, ['claude-code']);
  assert.equal(
    checks.some(item => item.provider === 'codex'),
    false,
  );
  const byProvider = Object.fromEntries(checks.map(item => [item.provider, item]));
  assert.equal(byProvider['claude-code'].ok, true);
  assert.equal(byProvider['claude-code'].status, 'ok');
  assert.equal(byProvider['claude-code'].required, true);
  assert.equal(byProvider.gemini.ok, true);
  assert.equal(byProvider.gemini.status, 'ok');
  assert.equal(byProvider.gemini.required, false);
  for (const optional of ['jev', 'scrape', 'reddit', 'x']) {
    assert.equal(byProvider[optional].ok, true, optional);
    assert.equal(byProvider[optional].status, 'warning', optional);
    assert.equal(byProvider[optional].required, false, optional);
    assert.equal(byProvider[optional].configured, false, optional);
    assert.equal(typeof byProvider[optional].warning, 'string', optional);
  }
});

test('doctorProviders requires Gemini only for explicit standard/deep or model UI gates, warning in auto and quick', async () => {
  const subscriptionStatusImpl = async selected => ({ client: selected, available: true, auth: 'subscription' });
  const autoMissing = await doctorProviders(
    { client: 'codex', secrets: {}, config: { client: 'codex' } },
    { subscriptionStatusImpl },
  );
  for (const provider of ['gemini', 'jev', 'scrape', 'reddit', 'x']) {
    const check = autoMissing.find(item => item.provider === provider);
    assert.equal(check.ok, true, `auto:${provider}`);
    assert.equal(check.status, 'warning', `auto:${provider}`);
    assert.equal(check.required, false, `auto:${provider}`);
  }

  for (const mode of ['standard', 'deep']) {
    const explicitMissing = await doctorProviders(
      { client: 'codex', secrets: {}, config: { client: 'codex', executionMode: mode } },
      { subscriptionStatusImpl },
    );
    const gemini = explicitMissing.find(item => item.provider === 'gemini');
    assert.equal(gemini.ok, false, mode);
    assert.equal(gemini.status, 'error', mode);
    assert.equal(gemini.required, true, mode);
    assert.equal(gemini.code, 'auth', mode);
  }

  const quickMissing = await doctorProviders(
    { client: 'codex', secrets: {}, config: { client: 'codex', executionMode: 'quick' } },
    { subscriptionStatusImpl },
  );
  for (const provider of ['gemini', 'jev', 'scrape', 'reddit', 'x']) {
    const check = quickMissing.find(item => item.provider === provider);
    assert.equal(check.ok, true, provider);
    assert.equal(check.status, 'warning', provider);
    assert.equal(check.required, false, provider);
  }

  const uiJev = await doctorProviders(
    {
      client: 'codex',
      secrets: {},
      config: {
        client: 'codex',
        executionMode: 'quick',
        uiVerification: { enabled: true, cases: [{ id: 'ui', tool: 'jev-ultrafast' }] },
      },
    },
    { subscriptionStatusImpl },
  );
  for (const provider of ['gemini', 'jev']) {
    const check = uiJev.find(item => item.provider === provider);
    assert.equal(check.ok, false, provider);
    assert.equal(check.status, 'error', provider);
    assert.equal(check.required, true, provider);
  }
  const uiBrowser = await doctorProviders(
    {
      client: 'codex',
      secrets: {},
      config: {
        client: 'codex',
        uiVerification: { enabled: true, cases: [{ id: 'ui', tool: 'browser-use' }] },
      },
    },
    { subscriptionStatusImpl },
  );
  assert.equal(uiBrowser.find(item => item.provider === 'gemini').required, true);
  assert.equal(uiBrowser.find(item => item.provider === 'gemini').status, 'error');
  assert.equal(uiBrowser.find(item => item.provider === 'jev').required, false);
  assert.equal(uiBrowser.find(item => item.provider === 'jev').status, 'warning');
});

test('doctorProviders live mode skips unconfigured optional keys and unselected clients', async () => {
  const called = [];
  let probeSchema;
  const checks = await doctorProviders(
    {
      client: 'claude-code',
      live: true,
      secrets: { GEMINI_API_KEY: secrets.GEMINI_API_KEY },
      config: { client: 'claude-code' },
    },
    {
      subscriptionStatusImpl: async selected => {
        called.push(`status:${selected}`);
        return { client: selected, available: true, auth: 'subscription' };
      },
      runSessionImpl: async request => {
        called.push(`session:${request.client}`);
        probeSchema = request.schema;
        return { model: request.model, sessionId: 'live-session-1', output: { ok: true } };
      },
      analyzeGeminiImpl: async () => {
        called.push('gemini');
        return { model: 'gemini-fixture' };
      },
      decideJevImpl: async () => {
        called.push('jev');
        return { fallback: false, jevModel: 'jev-fixture' };
      },
      researchImpl: async () => {
        called.push('research');
        return { items: [], errors: [] };
      },
    },
  );
  assert.deepEqual(called, ['status:claude-code', 'session:claude-code', 'gemini']);
  assert.deepEqual(probeSchema.properties.ok, { type: 'boolean', const: true });
  assert.equal(checks.find(item => item.provider === 'claude-code').live, true);
  assert.equal(checks.find(item => item.provider === 'gemini').live, true);
  assert.equal(checks.find(item => item.provider === 'jev').live, false);
  assert.equal(checks.find(item => item.provider === 'jev').status, 'warning');
});
test('live doctor propagates cancellation to the Jev probe before it sends a request', async () => {
  const controller = new AbortController();
  const reason = new Error('doctor stopped');
  let requests = 0;
  await assert.rejects(
    doctorProviders(
      { client: 'codex', live: true, signal: controller.signal, secrets: { TYPESAFE_API_KEY: 'fixture' } },
      {
        subscriptionStatusImpl: async () => {
          controller.abort(reason);
          throw new Error('fixture client offline');
        },
        decideJevImpl: (input, options) =>
          decideJev(input, {
            ...options,
            fetchImpl: async () => {
              requests++;
              return new Response(null, { status: 400 });
            },
          }),
      },
    ),
    error => error === reason,
  );
  assert.equal(requests, 0);
});
const claudeLoggedIn = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' });
const claudeResult = id =>
  JSON.stringify({ type: 'result', subtype: 'success', structured_output: { ok: true }, session_id: id });

const jsonObjectLine = line => {
  try {
    const value = JSON.parse(line);
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
};

test('Process runner stops a client without a first JSON line at the startup limit', async () => {
  const started = performance.now();
  await assert.rejects(
    runProcess({
      command: process.execPath,
      // A banner that is not an event does not count as a start.
      args: ['-e', "process.stdout.write('warming up\\n');setInterval(()=>{},1000)"],
      timeoutMs: 60000,
      startupTimeoutMs: 300,
      startedBy: jsonObjectLine,
    }),
    error => error.code === 'KODO_STARTUP_TIMEOUT',
  );
  assert.ok(performance.now() - started < 30000, 'the startup limit, not the session limit, stopped it');
});

test('The first JSON line clears the startup limit, whatever the cold start costs', async () => {
  // The client outlives the limit counted from its own first line, so the run proves the limit
  // was cleared. A cold start slower than the limit prints nothing before it fires: that attempt
  // is inconclusive and repeats with a doubled limit. A timeout after the first line is a failure.
  for (let limit = 1500; ; limit *= 2) {
    let firstLine = null;
    const spawned = performance.now();
    try {
      const result = await runProcess({
        command: process.execPath,
        args: ['-e', `process.stdout.write('{"type":"init"}\\n');setTimeout(()=>{},${limit + 500})`],
        timeoutMs: 120000,
        startupTimeoutMs: limit,
        startedBy: jsonObjectLine,
        onLine: () => {
          firstLine ??= performance.now();
        },
      });
      assert.equal(result.exitCode, 0);
      assert.ok(performance.now() - spawned > limit, 'the client outlived the startup limit');
      return;
    } catch (error) {
      if (error.code !== 'KODO_STARTUP_TIMEOUT' || firstLine !== null || limit >= 12000) throw error;
    }
  }
});

/** Waits until `pid` is gone; false if it is still alive after `ms`. */
async function gone(pid, ms = 5000) {
  for (const until = performance.now() + ms; performance.now() < until;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

/** Stops a run as soon as `ready` sees its line: no fixed wait for the descendant to start. */
function stopWhenReady(ready) {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    onLine: line => {
      if (ready(line)) controller.abort(Object.assign(new Error('descendant ready'), { code: 'TEST_STOP' }));
    },
  };
}

test('A stopped client takes the descendant that inherited its stdout with it', { timeout: 60000 }, async t => {
  let descendant;
  t.after(() => {
    try {
      if (descendant) process.kill(descendant, 'SIGKILL');
    } catch {}
  });
  const launcher = `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
process.stdout.write('descendant ' + child.pid + '\\n');
setInterval(()=>{},1000);`;
  const started = performance.now();
  await assert.rejects(
    runProcess({
      command: process.execPath,
      args: ['-e', launcher],
      timeoutMs: 120000,
      ...stopWhenReady(line => (descendant ??= Number(/^descendant (\d+)$/.exec(line)?.[1]) || undefined)),
    }),
    error => error.code === 'TEST_STOP',
  );
  assert.ok(performance.now() - started < 30000, 'the runner did not wait for the inherited pipe');
  assert.ok(descendant, 'the descendant reported itself');
  assert.equal(await gone(descendant), true, 'the whole process tree or group was stopped');
});

test('A descendant that escaped the tree cannot hold a stopped session open', { timeout: 60000 }, async t => {
  let escaped;
  t.after(() => {
    try {
      if (escaped) process.kill(escaped, 'SIGKILL');
    } catch {}
  });
  // The middle process starts a detached grandchild that inherits stdout and exits at once: the
  // grandchild is outside the client's tree (Windows) and process group (POSIX).
  const middle = `const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true });
process.stdout.write('escaped ' + g.pid + '\\n');
g.unref();`;
  const launcher = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(middle)}], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
setInterval(()=>{},1000);`;
  const started = performance.now();
  await assert.rejects(
    runProcess({
      command: process.execPath,
      args: ['-e', launcher],
      timeoutMs: 120000,
      ...stopWhenReady(line => (escaped ??= Number(/^escaped (\d+)$/.exec(line)?.[1]) || undefined)),
    }),
    error => error.code === 'TEST_STOP',
  );
  assert.ok(performance.now() - started < 30000, 'a bounded wait, not the pipe, ended the session');
  assert.ok(escaped, 'the escaped descendant reported itself');
});

test('A stopped attempt ends only after its processes are confirmed stopped', { timeout: 60000 }, async () => {
  let confirmed = false;
  await assert.rejects(
    runProcess({
      command: process.execPath,
      args: ['-e', "process.stdout.write('up\\n');setInterval(()=>{},1000)"],
      timeoutMs: 120000,
      ...stopWhenReady(line => line === 'up'),
      stopImpl: async child => {
        await new Promise(resolve => setTimeout(resolve, 300));
        child.kill('SIGKILL');
        confirmed = true;
      },
    }),
    error => {
      assert.equal(error.code, 'TEST_STOP');
      assert.equal(confirmed, true, 'the attempt did not end before the stop was confirmed');
      return true;
    },
  );
});

test(
  'The first stop reason stays: the startup limit does not replace an output limit',
  { timeout: 60000 },
  async () => {
    // The stop is held past the startup limit, so a startup timer still armed would fire during it.
    // A cold start slower than the limit reaches no output first: inconclusive, the limit doubles.
    for (let limit = 1500; ; limit *= 2) {
      let stoppedAt = null;
      const spawned = performance.now();
      const failure = await runProcess({
        command: process.execPath,
        args: ['-e', "process.stdout.write('x'.repeat(4096));setInterval(()=>{},1000)"],
        timeoutMs: 120000,
        maxOutputBytes: 100,
        startupTimeoutMs: limit,
        startedBy: jsonObjectLine,
        stopImpl: async child => {
          stoppedAt = performance.now() - spawned;
          await new Promise(resolve => setTimeout(resolve, Math.max(0, limit - stoppedAt) + 300));
          child.kill('SIGKILL');
        },
      }).then(
        () => null,
        error => error,
      );
      if (stoppedAt !== null && stoppedAt < limit) {
        assert.equal(failure?.code, 'KODO_OUTPUT_LIMIT', 'the first reason is kept, no restart is allowed');
        return;
      }
      assert.ok(limit < 12000, 'the client never started within the limit');
    }
  },
);

test('An unconfirmed stop is reported as such and never followed by a restart', { timeout: 60000 }, async t => {
  let client;
  t.after(() => {
    try {
      if (client?.pid) process.kill(client.pid, 'SIGKILL');
    } catch {}
  });
  await assert.rejects(
    runProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      timeoutMs: 120000,
      startupTimeoutMs: 300,
      startedBy: jsonObjectLine,
      stopImpl: async child => {
        client = child;
        throw new Error('access denied');
      },
    }),
    error => error.code === 'process_teardown' && /не подтверждена/.test(error.message),
  );
  let starts = 0,
    restarts = 0;
  await assert.rejects(
    runSession(
      {
        client: 'claude-code',
        cwd: process.cwd(),
        prompt: 'fixture task',
        schema,
        startupTimeoutMs: 50,
        onStartupRetry: () => {
          restarts++;
        },
      },
      {
        resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
        processImpl: async invocation => {
          if (invocation.args.includes('status')) return { exitCode: 0, stdout: claudeLoggedIn, stderr: '' };
          starts++;
          throw Object.assign(new Error('Остановка процессов клиента не подтверждена'), { code: 'process_teardown' });
        },
      },
    ),
    error => error.code === 'process_teardown',
  );
  assert.deepEqual([starts, restarts], [1, 0], 'no restart after an unconfirmed stop');
});

test('A session without any event is started again exactly once with a fresh native session', async () => {
  const exec = [];
  let status = 0,
    now = 0;
  const deps = timeouts => ({
    nowImpl: () => now,
    resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
    processImpl: async invocation => {
      if (invocation.args.includes('status')) {
        status++;
        return { exitCode: 0, stdout: claudeLoggedIn, stderr: '' };
      }
      exec.push(invocation.args);
      assert.equal(invocation.startupTimeoutMs, 50);
      assert.equal(invocation.startedBy('{"type":"system"}'), true);
      assert.equal(invocation.startedBy('Loading'), false);
      // Only a JSON object is an event; other JSON values are not a start.
      for (const value of ['null', '42', '"text"', '[1]']) assert.equal(invocation.startedBy(value), false, value);
      if (exec.length <= timeouts) {
        now += 50;
        throw Object.assign(new Error('no first event'), { code: 'KODO_STARTUP_TIMEOUT' });
      }
      now += 7;
      invocation.onLine(claudeResult(invocation.args[invocation.args.indexOf('--session-id') + 1]));
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  const request = { client: 'claude-code', cwd: process.cwd(), prompt: 'fixture task', schema, startupTimeoutMs: 50 };
  const result = await runSession(request, deps(1));
  assert.deepEqual(result.output, { ok: true });
  assert.equal(exec.length, 2, 'one automatic restart');
  assert.equal(status, 1, 'the restart does not check the login again');
  const ids = exec.map(args => args[args.indexOf('--session-id') + 1]);
  assert.notEqual(ids[0], ids[1], 'the restart is a fresh native session');
  assert.equal(result.sessionId, ids[1]);
  assert.equal(result.metrics.startupRetries, 1);
  assert.equal(result.metrics.firstEventMs, 57, 'measured from the start of the session');

  exec.length = 0;
  now = 0;
  await assert.rejects(runSession(request, deps(5)), error => {
    assert.equal(exec.length, 2, 'exactly one restart, never a second');
    assert.deepEqual([error.code, error.startupTimeout], ['unavailable', true]);
    assert.equal(error.metrics.firstEventMs, null, 'no event was observed');
    assert.equal(error.metrics.startupRetries, 1);
    return true;
  });
});

test('A session that already produced events is never restarted', async () => {
  let exec = 0;
  const deps = {
    resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
    processImpl: async invocation => {
      if (invocation.args.includes('status')) return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
      exec++;
      invocation.onLine(JSON.stringify(codexEvents[0]));
      throw Object.assign(new Error('late'), { code: 'KODO_STARTUP_TIMEOUT' });
    },
  };
  await assert.rejects(
    runSession({ client: 'codex', cwd: process.cwd(), prompt: 'fixture task', schema, startupTimeoutMs: 50 }, deps),
    error => error.code === 'unavailable' && error.startupTimeout === true && error.metrics.firstEventMs !== null,
  );
  assert.equal(exec, 1);
});

test('A shared run cache checks the subscription login once per client and forgets a failed check', async () => {
  let status = 0,
    loggedIn = false;
  const deps = {
    resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
    processImpl: async invocation => {
      if (invocation.args.includes('status')) {
        status++;
        return loggedIn
          ? { exitCode: 0, stdout: claudeLoggedIn, stderr: '' }
          : { exitCode: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: '' };
      }
      invocation.onLine(claudeResult(invocation.args[invocation.args.indexOf('--session-id') + 1]));
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const subscriptionChecks = new Map();
  const request = { client: 'claude-code', cwd: process.cwd(), prompt: 'fixture task', schema, subscriptionChecks };
  await assert.rejects(runSession(request, deps), error => error.code === 'auth');
  loggedIn = true;
  await runSession(request, deps);
  await runSession(request, deps);
  assert.equal(status, 2, 'a failed check is not remembered; a passed one is reused');
  await runSession({ ...request, subscriptionChecks: undefined }, deps);
  assert.equal(status, 3, 'without a run cache every session checks');

  // Model discovery of the same run fills the cache that its sessions use.
  const shared = new Map();
  let discovered = 0;
  const statusImpl = async client => {
    discovered++;
    return subscriptionStatus(client, deps);
  };
  const pool = await discoverProviders(
    { client: 'claude-code' },
    { statusImpl, cacheImpl: async () => [], subscriptionChecks: shared },
  );
  assert.ok(pool.every(entry => entry.available));
  await runSession({ ...request, subscriptionChecks: shared }, deps);
  await runSession({ ...request, subscriptionChecks: shared }, deps);
  assert.deepEqual([discovered, status], [1, 4], 'one login check for discovery and every session');

  // Only a passed check is remembered: an unavailable answer without an exception is not.
  const unavailable = new Map();
  await discoverProviders(
    { client: 'claude-code' },
    { statusImpl: async () => ({ available: false }), cacheImpl: async () => [], subscriptionChecks: unavailable },
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unavailable.has('claude-code'), false);
  await runSession({ ...request, subscriptionChecks: unavailable }, deps);
  assert.equal(status, 5, 'the session checks the login itself');
  // A passed check without an executable cannot start a client: the session checks itself.
  const incomplete = new Map([['claude-code', Promise.resolve({ available: true })]]);
  await runSession({ ...request, subscriptionChecks: incomplete }, deps);
  assert.equal(status, 6);
});

test('Each restart is admitted by the caller, and a refused restart starts nothing', async () => {
  const order = [];
  const deps = {
    resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
    processImpl: async invocation => {
      if (invocation.args.includes('status')) return { exitCode: 0, stdout: claudeLoggedIn, stderr: '' };
      order.push('start');
      if (order.filter(item => item === 'start').length === 1)
        throw Object.assign(new Error('no first event'), { code: 'KODO_STARTUP_TIMEOUT' });
      invocation.onLine(claudeResult(invocation.args[invocation.args.indexOf('--session-id') + 1]));
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const request = { client: 'claude-code', cwd: process.cwd(), prompt: 'fixture task', schema, startupTimeoutMs: 50 };
  const result = await runSession(
    {
      ...request,
      onStartupRetry: async details => {
        order.push(details.reason);
      },
    },
    deps,
  );
  assert.deepEqual(result.output, { ok: true });
  assert.deepEqual(order, ['start', 'startup_timeout', 'start'], 'admission comes before the restart');

  order.length = 0;
  await assert.rejects(
    runSession(
      {
        ...request,
        onStartupRetry: async () => {
          throw Object.assign(new Error('Исчерпан лимит сессий запуска: 2'), { code: 'budget' });
        },
      },
      deps,
    ),
    error => error.code === 'budget' && error.startupTimeout === undefined,
  );
  assert.deepEqual(order, ['start'], 'no second start after a refusal');
});

test('JSON values that are not objects are not client events', async () => {
  let now = 0;
  const result = await runSession(
    { client: 'claude-code', cwd: process.cwd(), prompt: 'fixture task', schema },
    {
      nowImpl: () => now,
      resolveClientImpl: async () => ({ command: 'fixture', args: [] }),
      processImpl: async invocation => {
        if (invocation.args.includes('status')) return { exitCode: 0, stdout: claudeLoggedIn, stderr: '' };
        for (const line of ['null', '42', '"text"', '[1]']) {
          now += 10;
          invocation.onLine(line);
        }
        now += 10;
        invocation.onLine(claudeResult(invocation.args[invocation.args.indexOf('--session-id') + 1]));
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  assert.deepEqual(result.output, { ok: true });
  assert.equal(result.metrics.firstEventMs, 50, 'the first object is the first event');
});

function assertStrictProviderSchema(node, label) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
    assert.ok(Array.isArray(node.required), `${label}: required must be an array`);
    assert.equal(node.additionalProperties, false, `${label}: additionalProperties must be false`);
    for (const key of Object.keys(node.properties)) {
      assert.ok(node.required.includes(key), `${label}: property "${key}" must be listed in required`);
      assertStrictProviderSchema(node.properties[key], `${label}.properties.${key}`);
    }
  }
  for (const listKey of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    if (Array.isArray(node[listKey])) {
      node[listKey].forEach((child, i) => assertStrictProviderSchema(child, `${label}.${listKey}[${i}]`));
    }
  }
  for (const childKey of ['items', 'additionalProperties', 'contains', 'if', 'then', 'else', 'not']) {
    if (node[childKey] && typeof node[childKey] === 'object') {
      if (Array.isArray(node[childKey])) {
        node[childKey].forEach((child, i) => assertStrictProviderSchema(child, `${label}.${childKey}[${i}]`));
      } else {
        assertStrictProviderSchema(node[childKey], `${label}.${childKey}`);
      }
    }
  }
}

test('Every native providerSchema output lists all properties in required recursively', () => {
  const gateWithCriteria = reviewContract({
    directorBinding: { kind: 'gate' },
    gateCriteria: [{ id: 'epic:e1:works', text: 'Works' }],
  }).schema;
  const gateWithoutCriteria = reviewContract({
    directorBinding: { kind: 'gate' },
    gateCriteria: [],
  }).schema;
  const probeSchema = {
    type: 'object',
    properties: { ok: { const: true } },
    required: ['ok'],
    additionalProperties: false,
  };
  const schemas = [
    ['planSchema', planSchema],
    ['resultSchema', resultSchema],
    ['reviewSchema', reviewSchema],
    ['gateReviewSchema(with criteria)', gateWithCriteria],
    ['gateReviewSchema(empty criteria)', gateWithoutCriteria],
    ['bootstrap SESSION_SCHEMA', SESSION_SCHEMA],
    ['bootstrap MILESTONE_SESSION_SCHEMA', MILESTONE_SESSION_SCHEMA],
    ['provider probeSchema', probeSchema],
  ];
  for (const [name, raw] of schemas) {
    assertStrictProviderSchema(providerSchema(raw), name);
  }
  // Gate review accepts lesson: null and non-empty string, rejects missing lesson.
  assert.doesNotThrow(() =>
    validate(gateWithCriteria, {
      passed: true,
      findings: [],
      criteria: [{ id: 'epic:e1:works', met: true, evidence: 'checked' }],
      lesson: null,
    }),
  );
  assert.doesNotThrow(() =>
    validate(gateWithCriteria, {
      passed: true,
      findings: [],
      criteria: [{ id: 'epic:e1:works', met: true, evidence: 'checked' }],
      lesson: 'Always keep error codes deterministic',
    }),
  );
  assert.throws(
    () =>
      validate(gateWithCriteria, {
        passed: true,
        findings: [],
        criteria: [{ id: 'epic:e1:works', met: true, evidence: 'checked' }],
      }),
    error => error.code === 'invalid_output',
  );
});

test(
  'A cancelled run aborts the Jev routing request instead of falling back to a model',
  { timeout: 10000 },
  async () => {
    const models = [{ id: 'sol', client: 'codex', model: 'gpt-6.1-sol' }];
    const controller = new AbortController();
    let seen;
    const pending = decideJev(
      { task: 'Cancelled routing', models, node: { id: 'n1' }, signal: controller.signal },
      {
        secrets: { TYPESAFE_API_KEY: 'fixture-key' },
        fetchImpl: (url, options) =>
          new Promise((resolve, reject) => {
            seen = options.signal;
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
          }),
      },
    );
    await new Promise(resolve => setImmediate(resolve));
    controller.abort(Object.assign(new Error('cancelled'), { code: 'cancelled' }));
    await assert.rejects(pending, error => error.code === 'cancelled');
    assert.equal(seen.aborted, true, 'the routing request itself observed the cancellation');
    // An already-aborted signal must reject even when TYPESAFE_API_KEY is absent.
    await assert.rejects(
      decideJev({
        task: 'Already cancelled',
        models,
        node: { id: 'n1' },
        signal: AbortSignal.abort(Object.assign(new Error('cancelled'), { code: 'cancelled' })),
      }),
      error => error.code === 'cancelled',
    );
    // Without cancellation a failed request still degrades to the documented fallback.
    const failed = await decideJev(
      { task: 'Failed routing', models, node: { id: 'n1' }, signal: new AbortController().signal },
      { secrets: { TYPESAFE_API_KEY: 'fixture-key' }, fetchImpl: async () => Promise.reject(new Error('offline')) },
    );
    assert.equal(failed.fallback, true);
  },
);

test('Session effort maps to each native client flag and rejects unknown levels', () => {
  const codex = sessionInvocation({ client: 'codex', model: 'm', cwd: process.cwd(), effort: 'low' }).args;
  assert.ok(codex.indexOf('model_reasoning_effort="low"') < codex.indexOf('exec'), 'a global Codex override');
  assert.equal(codex[codex.indexOf('model_reasoning_effort="low"') - 1], '-c');
  const claude = sessionInvocation({
    client: 'claude-code',
    model: 'sonnet',
    cwd: process.cwd(),
    effort: 'medium',
  }).args;
  assert.equal(claude[claude.indexOf('--effort') + 1], 'medium');
  for (const client of ['codex', 'claude-code']) {
    const plain = sessionInvocation({ client, model: 'm', cwd: process.cwd() }).args.join(' ');
    assert.doesNotMatch(plain, /effort/, 'no effort keeps the client setting');
    assert.throws(() => sessionInvocation({ client, model: 'm', cwd: process.cwd(), effort: 'max' }), /усилий/);
  }
});

test('Review verdicts block only on blocking major findings; legacy findings stay blocking', () => {
  const finding = (severity, blocking) => ({ file: 'a', severity, blocking, requirement: '', problem: 'p', fix: 'f' });
  assert.equal(blockingFinding(finding('major', true)), true);
  assert.equal(blockingFinding(finding('blocker', true)), true);
  assert.equal(blockingFinding(finding('minor', true)), false);
  assert.equal(blockingFinding(finding('major', false)), false);
  assert.equal(blockingFinding({ severity: 'major' }), true, 'receipts saved before the field keep blocking');
  assert.equal(settleReview({ passed: true, findings: [finding('major', true)] }).passed, false);
  assert.equal(settleReview({ passed: false, findings: [finding('major', false)] }).passed, true);
  assert.equal(settleReview({ passed: false, findings: [] }).passed, false);
  assert.equal(settleReview({ passed: true, findings: [finding('minor', true)] }).passed, true);
  assert.equal(
    settleReview({ passed: false, findings: [finding('minor', true)] }).passed,
    false,
    'a finding still marked blocking keeps a failed review failed',
  );
  assert.equal(
    settleReview({ passed: false, findings: [finding('major', false), finding('minor', true)] }).passed,
    false,
  );
  assert.throws(
    () =>
      validate(reviewSchema, { passed: true, findings: [{ file: 'a', severity: 'major', problem: 'p', fix: 'f' }] }),
    /blocking|requirement|Некоррект/i,
  );
});
