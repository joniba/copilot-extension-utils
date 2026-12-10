function oneLine(text) {
  return text.trim().replace(/\s+/g, ' ');
}

export function formatCommandHelp(name, operations) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(name) || !Array.isArray(operations)) {
    throw new TypeError('Provide a command name and help operations.');
  }
  return operations.map(operation => {
    if (typeof operation?.syntax !== 'string' || typeof operation.description !== 'string'
      || !operation.description.trim()) throw new TypeError('Each help operation needs syntax and a description.');
    const syntax = oneLine(operation.syntax);
    return `/${name}${syntax ? ` ${syntax}` : ''} - ${oneLine(operation.description)}`;
  }).join('\n');
}

export async function selectCommandOption(session, prompt, options) {
  if (!Array.isArray(options)) throw new TypeError('Provide a list of command options.');
  if (options.length === 0) return null;
  const choices = new Map(Array.from(options, (option, index) => {
    if (typeof option?.label !== 'string' || !option.label.trim()
      || option.value === undefined || option.value === null) {
      throw new TypeError('Each command option needs a visible label and a value.');
    }
    return [`${index + 1}. ${oneLine(option.label)}`, option.value];
  }));
  const selected = await session.ui.select(prompt, [...choices.keys()]);
  if (selected === null) return null;
  if (!choices.has(selected)) throw new Error('The host returned a choice that was not offered.');
  return choices.get(selected);
}
