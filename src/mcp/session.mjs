const DEFAULT_AUTH_BACKOFF_MS = Object.freeze([60_000, 300_000, 900_000, 3_600_000]);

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

async function invoke(signal, operation) {
  signal?.throwIfAborted();
  try {
    return await operation();
  } finally {
    signal?.throwIfAborted();
  }
}

export function createSessionMcpClient({
  rpc,
  serverName,
  requiredTools = [],
  isAuthenticationError = () => false,
  authBackoffMs = DEFAULT_AUTH_BACKOFF_MS,
  now = Date.now,
} = {}) {
  if (!isName(serverName) || !Array.isArray(requiredTools)
    || typeof isAuthenticationError !== 'function'
    || !Array.isArray(authBackoffMs)
    || typeof now !== 'function'
    || ['listConfigured', 'callTool'].some(key => typeof rpc?.[key] !== 'function')
    || (requiredTools.length && typeof rpc.listTools !== 'function')) {
    throw new TypeError('Provide a session MCP interface, server name, required tool list, backoff schedule and clock.');
  }
  const required = [...new Set(requiredTools)];
  if (required.some(name => !isName(name))) throw new TypeError('Required MCP tools must have names.');
  const backoff = Array.from(authBackoffMs);
  if (backoff.length === 0 || backoff.some(ms => !Number.isSafeInteger(ms) || ms <= 0)) {
    throw new RangeError('Authentication backoff schedule must contain positive integer millisecond delays.');
  }

  let authFailures = 0;
  let retryAt = null;
  let disconnectedSinceAuthError = false;
  let activeProbe = null;
  let authGeneration = 0;

  function currentTime() {
    const time = now();
    if (!Number.isFinite(time)) throw new RangeError('Clock must return a finite millisecond timestamp.');
    return time;
  }

  function clearAuthenticationState() {
    authFailures = 0;
    retryAt = null;
    disconnectedSinceAuthError = false;
    activeProbe = null;
    authGeneration++;
  }

  function cooldownAvailability() {
    if (authFailures === 0) return null;
    if (activeProbe !== null) {
      return { status: 'unavailable', connectionStatus: 'needs-auth', authFailures, probeInFlight: true };
    }
    const timestamp = currentTime();
    if (retryAt !== null && timestamp < retryAt) {
      return {
        status: 'unavailable',
        connectionStatus: 'needs-auth',
        retryAt,
        retryAfterMs: retryAt - timestamp,
        authFailures,
      };
    }
    return null;
  }

  function recordAuthenticationFailure(isProbe) {
    const timestamp = currentTime();
    if (isProbe || retryAt === null) {
      authFailures++;
      retryAt = timestamp + backoff[Math.min(authFailures - 1, backoff.length - 1)];
      disconnectedSinceAuthError = false;
    }
  }

  function markDisconnected(result) {
    if (authFailures > 0) disconnectedSinceAuthError = true;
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
    if (!server.enabled) return markDisconnected({ status: 'disabled' });
    const connectionStatus = server.live?.status;
    if (connectionStatus !== undefined && !isName(connectionStatus)) throw invalidResponse();
    if (connectionStatus !== 'connected') {
      const result = { status: 'unavailable', connectionStatus: connectionStatus ?? 'unknown' };
      return connectionStatus === undefined ? result : markDisconnected(result);
    }
    if (server.live.toolsLoaded === false) return { status: 'unavailable', connectionStatus };
    if (disconnectedSinceAuthError) clearAuthenticationState();
    const blocked = cooldownAvailability();
    if (blocked) return blocked;
    return { status: 'ready' };
  }

  async function call(signal, operation) {
    signal?.throwIfAborted();
    const blocked = cooldownAvailability();
    if (blocked) throw notReady(blocked);
    const generation = authGeneration;
    const isProbe = authFailures > 0;
    const probeToken = isProbe ? Symbol('mcp-auth-probe') : null;
    if (isProbe) activeProbe = probeToken;
    let result;
    try {
      result = await operation();
      if (isProbe && generation === authGeneration) clearAuthenticationState();
    } catch (error) {
      if (!signal?.aborted && generation === authGeneration) {
        try {
          if (isAuthenticationError(error) === true) recordAuthenticationFailure(isProbe);
        } catch (classifierError) {
          throw new AggregateError([error, classifierError], 'MCP call and authentication classification both failed.');
        }
      }
      signal?.throwIfAborted();
      throw error;
    } finally {
      if (probeToken !== null && activeProbe === probeToken) activeProbe = null;
    }
    signal?.throwIfAborted();
    return result;
  }

  return Object.freeze({
    async checkAvailability({ signal, verifyTools = false } = {}) {
      const availability = await observe(signal);
      if (availability.status !== 'ready' || !verifyTools || !required.length) return availability;
      let listed;
      try {
        listed = await call(signal, async () => {
          const response = await rpc.listTools({ serverName });
          if (!Array.isArray(response?.tools) || !response.tools.every(tool => isName(tool?.name))) {
            throw invalidResponse();
          }
          return response;
        });
      } catch (error) {
        if (error?.code === 'ERR_MCP_UNAVAILABLE' && error.availability) return error.availability;
        throw error;
      }
      const names = new Set(listed.tools.map(tool => tool.name));
      const missingTools = required.filter(name => !names.has(name));
      return missingTools.length ? { status: 'missing-tools', missingTools } : availability;
    },
    resetAuthenticationBlock() {
      clearAuthenticationState();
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
