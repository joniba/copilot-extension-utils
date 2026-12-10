import { selectCommandOption } from './ui.mjs';

function isText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function indexDefinitions(definitions, validate) {
  if (!Array.isArray(definitions) || definitions.length === 0) {
    throw new TypeError('Provide settings scopes and definitions.');
  }
  const byName = new Map();
  for (const definition of definitions) {
    if (!isText(definition?.name) || !/^[a-z][a-z0-9-]*$/.test(definition.name) || !isText(definition.label)
      || byName.has(definition.name) || !validate(definition)) {
      throw new TypeError('Settings definitions must have unique names, labels and valid options.');
    }
    byName.set(definition.name, { ...definition });
  }
  return byName;
}

export function createSettingsCommand({ scopes, settings } = {}) {
  const scopeNames = indexDefinitions(scopes, scope => isText(scope.resetDescription));
  const settingNames = indexDefinitions(settings, setting =>
    isText(setting.valueHint) && typeof setting.parse === 'function'
    && (setting.choices === undefined || (Array.isArray(setting.choices) && setting.choices.length > 0
      && Array.from(setting.choices).every(choice => isText(choice?.label) && isText(choice.value)
        && choice.value.trim() === choice.value))));
  for (const setting of settingNames.values()) {
    if (setting.choices) setting.choices = Array.from(setting.choices, choice => ({ ...choice }));
  }
  const operations = [
    { syntax: 'settings', description: 'Show settings.' },
    { syntax: 'settings show <scope>', description: 'Show settings for the selected scope.' },
    { syntax: 'settings set <scope> <setting> <value>', description: 'Save one setting at the selected scope.' },
    { syntax: 'settings reset <scope> <setting>', description: 'Remove an override and use its inherited value.' },
  ];
  const details = [
    'Scopes:',
    ...Array.from(scopeNames.values(), scope => `  ${scope.name}: ${scope.label}. ${scope.resetDescription}`),
    'Settings:',
    ...Array.from(settingNames.values(), setting => `  ${setting.name}: ${setting.label}. ${setting.valueHint}`),
  ].join('\n');

  function getDefinition(map, name, kind) {
    const definition = map.get(name);
    if (!definition) throw new TypeError(`Unknown ${kind}. Choose ${[...map.keys()].join(', ')}.`);
    return definition;
  }

  function change(operation, scope, setting, text) {
    const input = { operation, scope: scope.name, setting: setting.name };
    if (operation === 'reset') return input;
    const value = text && (!setting.choices || setting.choices.some(choice => choice.value === text))
      ? setting.parse(text) : undefined;
    if (value === undefined) throw new TypeError(`Invalid value for ${setting.label}. ${setting.valueHint}`);
    return { ...input, value };
  }

  return {
    operations,
    details,
    parse(raw) {
      if (typeof raw !== 'string') throw new TypeError('Settings arguments must be text.');
      const input = raw.trim();
      if (input === 'settings') return { operation: 'show' };
      const show = /^settings\s+show\s+(\S+)$/.exec(input);
      if (show) return { operation: 'show', scope: getDefinition(scopeNames, show[1], 'scope').name };
      const edit = /^settings\s+(set)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(input)
        ?? /^settings\s+(reset)\s+(\S+)\s+(\S+)$/.exec(input);
      if (!edit) return null;
      const [, operation, scope, setting, text] = edit;
      return change(operation, getDefinition(scopeNames, scope, 'scope'),
        getDefinition(settingNames, setting, 'setting'), text);
    },
    async wizard(session) {
      const operation = await selectCommandOption(session, 'Settings: choose an action.', [
        { label: 'View settings', value: 'show' },
        { label: 'Change a setting', value: 'set' },
        { label: 'Reset a setting to its inherited value', value: 'reset' },
      ]);
      if (operation === null) return null;
      if (operation === 'show') return { operation };
      const scope = await selectCommandOption(session, 'Which settings should this affect?',
        Array.from(scopeNames.values(), value => ({
          label: operation === 'reset' ? `${value.label} - ${value.resetDescription}` : value.label, value,
        })));
      if (scope === null) return null;
      const setting = await selectCommandOption(session, 'Which setting?',
        Array.from(settingNames.values(), value => ({ label: value.label, value })));
      if (setting === null) return null;
      if (operation === 'reset') return change(operation, scope, setting);
      const text = setting.choices
        ? await selectCommandOption(session, `${setting.label}: ${setting.valueHint}`, setting.choices)
        : await session.ui.input(setting.label, { description: setting.valueHint, minLength: 1 });
      if (text === null) return null;
      if (typeof text !== 'string') throw new TypeError('The host returned an invalid setting value.');
      return change(operation, scope, setting, text.trim());
    },
  };
}
