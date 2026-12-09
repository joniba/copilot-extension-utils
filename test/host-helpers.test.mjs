import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { defineSlashCommand } from 'copilot-extension-utils/commands/slash';
import { createCleanupScope } from 'copilot-extension-utils/lifecycle/cleanup';
import { startPollingLoop } from 'copilot-extension-utils/lifecycle/polling';
import { createSessionMcpClient } from 'copilot-extension-utils/mcp/session';
import { createSessionNotifier } from 'copilot-extension-utils/notifications/session';
import { resolveScopedSettings } from 'copilot-extension-utils/settings/scope';

const quiet = { write() {} };
const notice = { prompt: 'Trusted static request', displayPrompt: 'Request queued' };

test('settings resolve per key with explicit session precedence and no loss of false or null values', () => {
  const result = resolveScopedSettings({
    defaults: { enabled: true, limit: 5 }, global: { limit: 10, label: 'global' },
    session: { enabled: false, label: null },
  });
  assert.deepEqual({ ...result.value }, { enabled: false, limit: 10, label: null });
  assert.deepEqual({ ...result.sources }, { enabled: 'session', limit: 'global', label: 'session' });
  assert.throws(() => resolveScopedSettings({ global: JSON.parse('{"__proto__":true}') }), /Invalid/);
});

test('native slash handler enforces ownership, typed usage, menu cancellation and input validation', async () => {
  const output = [];
  const session = { sessionId: 'session-1', log: line => output.push(line), capabilities: {} };
  let selection = null;
  const command = defineSlashCommand({
    name: 'sample', getSession: () => session, usage: '/sample greet',
    menu: () => selection, parse: args => args === 'greet' ? args : null,
    execute: value => output.push(value), diagnostics: quiet,
  });
  await assert.rejects(command.handler({ sessionId: 'foreign', args: 'greet' }), { code: 'ERR_COMMAND_OWNER' });
  const invoke = args => command.handler({ sessionId: session.sessionId, args });
  await invoke('');
  await invoke('bad');
  await invoke('--help');
  await invoke('greet');
  session.capabilities = { ui: { elicitation: true } };
  session.ui = {};
  await invoke('');
  selection = 'greet';
  await invoke('');
  assert.deepEqual(output, ['/sample greet', '/sample greet', '/sample greet', 'greet', 'greet']);
});

test('cleanup runs every handler once despite failures and shares its close result', async () => {
  const order = [];
  const failure = new Error('cleanup failed');
  const scope = createCleanupScope({ diagnostics: quiet });
  scope.defer(() => order.push('first'));
  scope.defer(() => { order.push('second'); throw failure; });
  const closing = scope.close();
  assert.equal(scope.close(), closing);
  assert.throws(() => scope.defer(() => {}), TypeError);
  await assert.rejects(closing, error => error instanceof AggregateError && error.errors[0] === failure);
  assert.deepEqual(order, ['second', 'first']);
});

test('polling waits for one check at a time, reports failures and resets the retry count on success', {
  timeout: 5000,
}, async t => {
  const failure = new Error('temporarily unavailable');
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reported = [];
  const outcomes = [];
  let calls = 0;
  const loop = startPollingLoop({
    async check() {
      if (++calls === 1) {
        first.resolve();
        await release.promise;
      }
      if (calls <= 2) throw failure;
      return 'recovered';
    },
    onError: error => reported.push(error),
    nextDelayMs(outcome) {
      outcomes.push(outcome);
      if (outcome.status === 'success') loop.stop();
      return 1;
    },
  });
  t.after(() => loop.stop());
  try {
    await first.promise;
    await setImmediate();
    assert.equal(calls, 1);
    assert.deepEqual(outcomes, []);
  } finally {
    release.resolve();
  }
  await loop.done;
  assert.deepEqual(reported, [failure, failure]);
  assert.deepEqual(outcomes, [
    { status: 'failure', error: failure, consecutiveFailures: 1 },
    { status: 'failure', error: failure, consecutiveFailures: 2 },
    { status: 'success', value: 'recovered', consecutiveFailures: 0 },
  ]);
});

test('polling stop interrupts a long wait and prevents further checks', { timeout: 5000 }, async () => {
  const waiting = Promise.withResolvers();
  let calls = 0;
  const loop = startPollingLoop({
    check: () => ++calls,
    onError: assert.fail,
    nextDelayMs() {
      waiting.resolve();
      return 60_000;
    },
  });
  await waiting.promise;
  loop.stop();
  loop.stop();
  await loop.done;
  assert.equal(calls, 1);
});

test('polling signals an in-flight check without reporting its cancelled outcome', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const loop = startPollingLoop({
    check({ signal }) {
      started.resolve(signal);
      return reply.promise;
    },
    onError: assert.fail,
    nextDelayMs: assert.fail,
  });
  const signal = await started.promise;
  loop.stop();
  assert.ok(signal.aborted);
  reply.reject(new Error('late cancellation'));
  await loop.done;
});

test('a polling reporter failure preserves the original failure and stops', async () => {
  const checkFailure = new Error('check failed');
  const reportFailure = new Error('report failed');
  const loop = startPollingLoop({
    check() { throw checkFailure; },
    onError() { throw reportFailure; },
    nextDelayMs: assert.fail,
  });
  await assert.rejects(loop.done, error =>
    error instanceof AggregateError && error.errors[0] === checkFailure && error.errors[1] === reportFailure);
});

test('a polling delay outside the timer range stops rather than falling back to a short delay', async () => {
  const loop = startPollingLoop({
    check() {},
    onError: assert.fail,
    nextDelayMs: () => 2_147_483_648,
  });
  await assert.rejects(loop.done, RangeError);
});

test('session MCP readiness distinguishes configuration from live tools and can recover', async () => {
  const servers = [{ name: 'another', enabled: true }];
  const tools = [{ name: 'read' }];
  const listed = [];
  const client = createSessionMcpClient({
    serverName: 'example', requiredTools: ['read', 'find'],
    rpc: {
      listConfigured: () => ({ servers }),
      listTools(params) { listed.push(params); return { tools }; },
      callTool: assert.fail,
    },
  });
  assert.deepEqual(await client.checkAvailability(), { status: 'not-configured' });
  const server = { name: 'example', enabled: false };
  servers.push(server);
  assert.deepEqual(await client.checkAvailability(), { status: 'disabled' });
  server.enabled = true;
  assert.deepEqual(await client.checkAvailability(), { status: 'unavailable', connectionStatus: 'unknown' });
  server.live = { status: 'needs-auth' };
  assert.deepEqual(await client.checkAvailability(), { status: 'unavailable', connectionStatus: 'needs-auth' });
  server.live = { status: 'connected', toolsLoaded: false };
  assert.deepEqual(await client.checkAvailability(), { status: 'unavailable', connectionStatus: 'connected' });
  server.live.toolsLoaded = true;
  assert.deepEqual(await client.checkAvailability(), { status: 'ready' });
  assert.deepEqual(listed, []);
  const verify = () => client.checkAvailability({ verifyTools: true });
  assert.deepEqual(await verify(), { status: 'missing-tools', missingTools: ['find'] });
  tools.push({ name: 'find' });
  assert.deepEqual(await verify(), { status: 'ready' });
  assert.deepEqual(listed, [{ serverName: 'example' }, { serverName: 'example' }]);
});

function configuredMcp(status = 'connected') {
  return { servers: [{ name: 'example', enabled: true, live: { status, toolsLoaded: true } }] };
}

test('session MCP calls preserve authorized results and transport failures and reject tool-reported errors', async () => {
  const failure = new Error('disconnected');
  const payload = { structuredContent: { values: [7] }, content: [] };
  const toolError = { isError: true, content: [{ type: 'text', text: 'Provider detail' }] };
  const results = [() => payload, () => toolError, () => { throw failure; }, () => null];
  const calls = [];
  const client = createSessionMcpClient({
    serverName: 'example',
    rpc: {
      listConfigured: () => configuredMcp(), listTools: assert.fail,
      callTool(params) { calls.push(params); return results.shift()(); },
    },
  });
  assert.equal(await client.callTool('read', { limit: 7 }), payload);
  await assert.rejects(client.callTool('read'), error =>
    error.code === 'ERR_MCP_TOOL_RESULT' && error.cause === toolError && !error.message.includes('Provider detail'));
  await assert.rejects(client.callTool('read'), error => error === failure);
  await assert.rejects(client.callTool('read'), { code: 'ERR_MCP_NO_RESULT' });
  assert.deepEqual(calls[0], { serverName: 'example', toolName: 'read', arguments: { limit: 7 } });
});

test('session MCP skips unavailable and auth-blocked calls until a live change or explicit reset', async () => {
  const authError = new Error('credentials unavailable');
  let status = 'pending';
  let calls = 0;
  const client = createSessionMcpClient({
    serverName: 'example', isAuthenticationError: error => error === authError,
    rpc: {
      listConfigured: () => status === null
        ? { servers: [{ name: 'example', enabled: true }] } : configuredMcp(status),
      listTools: assert.fail,
      callTool() {
        if (++calls <= 2) throw authError;
        return { content: [] };
      },
    },
  });
  const invoke = () => client.callTool('read');
  const unavailable = { code: 'ERR_MCP_UNAVAILABLE' };
  await assert.rejects(invoke(), unavailable);
  assert.equal(calls, 0);
  status = 'connected';
  await assert.rejects(invoke(), error => error === authError);
  assert.deepEqual(await client.checkAvailability(), { status: 'unavailable', connectionStatus: 'needs-auth' });
  status = null;
  assert.deepEqual(await client.checkAvailability(), { status: 'unavailable', connectionStatus: 'unknown' });
  status = 'connected';
  await assert.rejects(invoke(), unavailable);
  assert.equal(calls, 1);
  status = 'needs-auth';
  assert.equal((await client.checkAvailability()).status, 'unavailable');
  status = 'connected';
  await assert.rejects(invoke(), error => error === authError);
  await assert.rejects(invoke(), unavailable);
  assert.equal(calls, 2);
  client.resetAuthenticationBlock();
  assert.deepEqual(await invoke(), { content: [] });
  assert.equal(calls, 3);
});

test('session MCP does not start an aborted call or deliver an in-flight result after abort', async () => {
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let calls = 0;
  const client = createSessionMcpClient({
    serverName: 'example',
    rpc: {
      listConfigured: () => configuredMcp(), listTools: assert.fail,
      callTool() { calls++; started.resolve(); return reply.promise; },
    },
  });
  const controller = new AbortController();
  const { signal } = controller;
  const pending = client.callTool('read', {}, { signal });
  await started.promise;
  controller.abort();
  await assert.rejects(client.callTool('read', {}, { signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
  reply.resolve({ content: [] });
  await assert.rejects(pending, { name: 'AbortError' });
});

test('a notification shares the pending send, verifies acceptance and drains on disposal', async () => {
  const sent = [];
  const { promise, resolve } = Promise.withResolvers();
  const notifier = createSessionNotifier({ session: { send: input => { sent.push(input); return promise; } } });
  const first = notifier.notify('one', notice);
  assert.equal(notifier.notify('one', notice), first);
  const disposing = notifier.dispose();
  assert.equal(notifier.dispose(), disposing);
  assert.deepEqual(await notifier.notify('two', notice), { status: 'disposed' });
  resolve('message-1');
  assert.deepEqual(await first, { status: 'accepted', messageId: 'message-1' });
  await disposing;
  assert.deepEqual(sent, [{ ...notice, source: 'system', mode: 'enqueue' }]);
});

test('host callbacks see an already tracked send and disposal waits for its acceptance', async () => {
  const acceptance = Promise.withResolvers();
  let reentrant;
  let disposing;
  let drained = false;
  let sends = 0;
  const notifier = createSessionNotifier({ session: { send() {
    if (++sends === 1) {
      reentrant = notifier.notify('one', notice);
      disposing = notifier.dispose().then(() => { drained = true; });
    }
    return acceptance.promise;
  } } });
  const first = notifier.notify('one', notice);
  try {
    await setImmediate();
    assert.equal(reentrant, first);
    assert.equal(sends, 1);
    assert.equal(drained, false);
  } finally {
    acceptance.resolve('message-1');
  }
  await disposing;
  assert.equal(drained, true);
  assert.equal((await first).messageId, 'message-1');
});

test('an unacknowledged send is explicit, never automatically retried, and accepted keys are deduplicated', async () => {
  let sends = 0;
  const notifier = createSessionNotifier({
    session: { send: () => ++sends === 1 ? undefined : 'message-2' },
    diagnostics: quiet,
  });

  await assert.rejects(notifier.notify('one', notice), { code: 'ERR_NOTICE_UNCERTAIN' });
  await setImmediate();
  assert.equal(sends, 1);
  assert.deepEqual(await notifier.notify('one', notice), { status: 'accepted', messageId: 'message-2' });
  assert.deepEqual(await notifier.notify('one', notice), { status: 'already-accepted', messageId: 'message-2' });
  assert.equal(sends, 2);
});

test('a diagnostic writer can await notifier disposal after host acceptance', { timeout: 5000 }, async () => {
  let drained = false;
  const notifier = createSessionNotifier({
    session: { send: () => 'message-1' },
    diagnostics: {
      debug: true,
      async write(record) {
        if (record.event === 'notification.enqueue.accepted') {
          await notifier.dispose();
          drained = true;
        }
      },
    },
  });
  assert.deepEqual(await notifier.notify('one', notice), { status: 'accepted', messageId: 'message-1' });
  assert.equal(drained, true);
  assert.deepEqual(await notifier.notify('two', notice), { status: 'disposed' });
});
