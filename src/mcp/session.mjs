function isName(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidResponse() {
  return Object.assign(new Error('Session MCP returned an invalid response.'), { code: 'ERR_MCP_INVALID_RESPONSE' });
}

function notReady(availability) {
  return Object.assign(new Error('Session MCP server is not ready.'), { code: 'ERR_MCP_UNAVAILABLE', availability });
}

function needsAuthentication() {
  return { status: 'unavailable', connectionStatus: 'needs-auth' };
}

async function invoke(signal, operation) {
  signal?.throwIfAborted();
  try {
    return await operation();
  } finally {
    signal?.throwIfAborted();
  }
}

export function createSessionMcpClient({
  rpc, serverName, requiredTools = [], isAuthenticationError = () => false,
} = {}) {
  if (!isName(serverName) || !Array.isArray(requiredTools)
    || typeof isAuthenticationError !== 'function'
    || ['listConfigured', 'callTool'].some(key => typeof rpc?.[key] !== 'function')
    || (requiredTools.length && typeof rpc.listTools !== 'function')) {
    throw new TypeError('Provide a session MCP interface, server name and required tool list.');
  }
  const required = [...new Set(requiredTools)];
  if (required.some(name => !isName(name))) throw new TypeError('Required MCP tools must have names.');

  let authentication = 'clear';
  function unavailable(result) {
    if (authentication === 'blocked') authentication = 'disconnected';
    return result;
  }
  async function observe(signal) {
    const configured = await invoke(signal, () => rpc.listConfigured());
    if (!Array.isArray(configured?.servers) || !configured.servers.every(server => isName(server?.name))) {
      throw invalidResponse();
    }
    const server = configured.servers.find(candidate => candidate.name === serverName);
    if (!server) return { status: 'not-configured' };
    if (typeof server.enabled !== 'boolean') throw invalidResponse();
    if (!server.enabled) return unavailable({ status: 'disabled' });
    const connectionStatus = server.live?.status;
    if (connectionStatus !== undefined && !isName(connectionStatus)) throw invalidResponse();
    if (connectionStatus !== 'connected') {
      const result = { status: 'unavailable', connectionStatus: connectionStatus ?? 'unknown' };
      return connectionStatus === undefined ? result : unavailable(result);
    }
    if (authentication === 'blocked') return needsAuthentication();
    if (server.live.toolsLoaded === false) return { status: 'unavailable', connectionStatus };
    authentication = 'clear';
    return { status: 'ready' };
  }
  async function call(signal, operation) {
    signal?.throwIfAborted();
    if (authentication !== 'clear') throw notReady(needsAuthentication());
    try {
      return await invoke(signal, operation);
    } catch (error) {
      if (!signal?.aborted) {
        try {
          if (isAuthenticationError(error) === true) authentication = 'blocked';
        } catch (classifierError) {
          throw new AggregateError([error, classifierError], 'MCP call and authentication classification both failed.');
        }
      }
      throw error;
    }
  }

  return Object.freeze({
    async checkAvailability({ signal, verifyTools = false } = {}) {
      const availability = await observe(signal);
      if (availability.status !== 'ready' || !verifyTools || !required.length) return availability;
      const listed = await call(signal, () => rpc.listTools({ serverName }));
      if (!Array.isArray(listed?.tools) || !listed.tools.every(tool => isName(tool?.name))) throw invalidResponse();
      const names = new Set(listed.tools.map(tool => tool.name));
      const missingTools = required.filter(name => !names.has(name));
      return missingTools.length ? { status: 'missing-tools', missingTools } : availability;
    },
    resetAuthenticationBlock() {
      authentication = 'clear';
    },
    async callTool(toolName, args = {}, { signal } = {}) {
      if (!isName(toolName) || !isRecord(args)) throw new TypeError('Provide an MCP tool name and arguments object.');
      const availability = await observe(signal);
      if (availability.status !== 'ready') throw notReady(availability);
      return call(signal, async () => {
        const result = await rpc.callTool({ serverName, toolName, arguments: args });
        if (result === null) {
          throw Object.assign(new Error('Session MCP tool returned no result.'), { code: 'ERR_MCP_NO_RESULT' });
        }
        if (!isRecord(result)) throw invalidResponse();
        if (result.isError === true) {
          throw Object.assign(new Error('Session MCP tool reported a failure.', { cause: result }), {
            code: 'ERR_MCP_TOOL_RESULT',
          });
        }
        return result;
      });
    },
  });
}
