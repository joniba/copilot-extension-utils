import assert from 'node:assert/strict';
import test from 'node:test';
import { createSettingsCommand } from 'copilot-extension-utils/commands/settings';
import { defineSlashCommand, showCommandHelp } from 'copilot-extension-utils/commands/slash';
import { formatCommandHelp, selectCommandOption } from 'copilot-extension-utils/commands/ui';

test('slash wizards dispatch typed actions directly, keep explicit help, and fall back without host UI', async () => {
  const output = [];
  const session = {
    sessionId: 'sample-session', log: value => output.push(value),
    capabilities: { ui: { elicitation: true } }, ui: {},
  };
  const action = { operation: 'inspect', key: 'internal-id' };
  const selections = [action, showCommandHelp, null];
  const command = defineSlashCommand({
    name: 'sample', usage: 'Sample help', getSession: () => session, wizard: () => selections.shift(),
    parse: input => input === 'inspect' ? action : null,
    execute: input => output.push(input), diagnostics: { write() {} },
  });
  const invoke = args => command.handler({ sessionId: session.sessionId, args });
  await invoke('--help');
  await invoke('');
  await invoke('');
  await invoke('');
  await invoke('inspect');
  session.capabilities = {};
  await invoke('');
  assert.deepEqual(output, ['Sample help', action, 'Sample help', action, 'Sample help']);
  assert.equal(selections.length, 0);
});

test('choices display meaningful labels without identifiers and disambiguate equal labels', async () => {
  const items = [{ label: 'Daily report', value: 'internal-1' }, { label: 'Daily report', value: 'internal-2' }];
  const session = { ui: { select(_message, labels) {
    assert.deepEqual(labels, ['1. Daily report', '2. Daily report']);
    return labels[1];
  } } };
  assert.equal(await selectCommandOption(session, 'Pick a report.', items), 'internal-2');
  assert.equal(await selectCommandOption({ ui: { select: assert.fail } }, 'Pick a report.', []), null);
  session.ui.select = () => 'internal-2';
  await assert.rejects(selectCommandOption(session, 'Pick a report.', items), /was not offered/);
});

const exampleSettings = createSettingsCommand({
  scopes: [
    { name: 'user', label: 'All sessions', resetDescription: 'Use the built-in default.' },
    { name: 'session', label: 'This session', resetDescription: 'Use the value from all sessions.' },
  ],
  settings: [
    {
      name: 'refresh', label: 'Refresh interval', valueHint: 'Enter 1 to 60 whole minutes.',
      parse: text => /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= 60 ? Number(text) * 60_000 : undefined,
    },
    {
      name: 'log-level', label: 'Log level', valueHint: 'Choose info or warning.',
      parse: text => text, choices: [{ label: 'Information', value: 'info' }, { label: 'Warnings only', value: 'warning' }],
    },
    {
      name: 'message', label: 'Status message', valueHint: 'Enter the message text.',
      parse: text => text,
    },
  ],
});

test('settings help uses described lines and inline edits handle units, text, validation and reset', () => {
  const { parse, operations, details } = exampleSettings;
  assert.equal(formatCommandHelp('sample', [
    { syntax: '', description: 'Open the action menu.' },
    { syntax: 'status', description: 'Show status.' },
    ...operations,
  ]), [
    '/sample - Open the action menu.',
    '/sample status - Show status.',
    '/sample settings - Show settings.',
    '/sample settings show <scope> - Show settings for the selected scope.',
    '/sample settings set <scope> <setting> <value> - Save one setting at the selected scope.',
    '/sample settings reset <scope> <setting> - Remove an override and use its inherited value.',
  ].join('\n'));
  assert.match(details, /session: This session\. Use the value from all sessions\./);
  assert.deepEqual(parse('settings'), { operation: 'show' });
  assert.deepEqual(parse('settings show user'), { operation: 'show', scope: 'user' });
  assert.deepEqual(parse('settings set session refresh 15'), {
    operation: 'set', scope: 'session', setting: 'refresh', value: 900_000,
  });
  assert.equal(parse('settings set session message Two  spaces here').value, 'Two  spaces here');
  assert.deepEqual(parse('settings reset session refresh'), { operation: 'reset', scope: 'session', setting: 'refresh' });
  assert.equal(parse('settings reset session refresh null'), null);
  assert.throws(() => parse('settings set session refresh 0'), /Enter 1 to 60 whole minutes/);
  assert.throws(() => parse('settings set session refresh {"value":15}'), /Invalid value/);
  assert.throws(() => parse('settings set session log-level other'), /Choose info or warning/);
  assert.throws(() => parse('settings show other'), /Choose user, session/);
});

test('settings wizard produces the same typed operations as inline commands and cancels without an edit', async () => {
  const { wizard, parse } = exampleSettings;
  function choose(...steps) {
    return {
      ui: {
        select(_message, labels) {
          const label = steps.shift();
          if (label === null) return null;
          const selected = labels.find(option => option.endsWith(label));
          assert.ok(selected, `Missing choice ${label}`);
          return selected;
        },
        input(title, fields) {
          assert.equal(title, 'Refresh interval');
          assert.equal(fields.description, 'Enter 1 to 60 whole minutes.');
          return steps.shift();
        },
      },
    };
  }
  assert.deepEqual(await wizard(choose('View settings')), parse('settings'));
  assert.deepEqual(await wizard(choose('Change a setting', 'This session', 'Refresh interval', '15')),
    parse('settings set session refresh 15'));
  assert.deepEqual(await wizard(choose('Change a setting', 'All sessions', 'Log level', 'Warnings only')),
    parse('settings set user log-level warning'));
  assert.deepEqual(await wizard(choose('Reset a setting to its inherited value', 'Use the built-in default.', 'Refresh interval')),
    parse('settings reset user refresh'));
  assert.equal(await wizard(choose('Change a setting', 'This session', 'Refresh interval', null)), null);
  await assert.rejects(wizard(choose('Change a setting', 'This session', 'Refresh interval', ' ')), /Invalid value/);
});
