import { observeOperation } from '../diagnostics/operation.mjs';

export const showCommandHelp = Symbol('show command help');

export function defineSlashCommand({
  name, description, getSession, usage, parse, execute, menu, wizard, diagnostics,
}) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(name)
    || typeof usage !== 'string' || !usage.trim()
    || [getSession, parse, execute].some(value => typeof value !== 'function')
    || (menu !== undefined && typeof menu !== 'function')
    || (wizard !== undefined && (typeof wizard !== 'function' || menu !== undefined))) {
    throw new TypeError('Invalid slash command definition.');
  }

  return {
    name, description,
    async handler(context) {
      return observeOperation('command.invoke', diagnostics, async trace => {
        const session = getSession();
        if (typeof session?.sessionId !== 'string' || !session.sessionId) {
          throw Object.assign(new Error('The extension is not attached yet.'), { code: 'ERR_COMMAND_NOT_READY' });
        }
        if (context?.sessionId !== session.sessionId) {
          throw Object.assign(new Error('The command belongs to another session.'), { code: 'ERR_COMMAND_OWNER' });
        }
        if (typeof context.args !== 'string') throw new TypeError('Expected raw command arguments.');
        let args = context.args.trim();
        const showUsage = () => session.log(usage, { level: 'info' });
        if (['help', '--help', '-h'].includes(args)) {
          await showUsage();
          return;
        }
        if (!args) {
          if ((!menu && !wizard) || session.capabilities?.ui?.elicitation !== true || !session.ui) {
            await showUsage();
            return;
          }
          if (wizard) {
            const input = await wizard(session);
            if (input === showCommandHelp) await showUsage();
            else if (input === null) trace('cancelled');
            else if (input === undefined) throw new TypeError('Wizard must return an action, help symbol or null.');
            else await execute(input, { session, context });
            return;
          }
          args = await menu(session);
          if (args === null) {
            trace('cancelled');
            return;
          }
          if (typeof args !== 'string' || !args.trim()) throw new TypeError('Menu must return arguments or null.');
        }
        const input = await parse(args);
        if (input === null) {
          await showUsage();
          return;
        }
        await execute(input, { session, context });
      });
    },
  };
}
