function setOwnProperty(target, name, value) {
  Object.defineProperty(target, name, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function readUpstream(backends, key) {
  const item = backends[key];
  return item && typeof item.upstream === 'string' ? item.upstream : '';
}

export function normalizeBackendEndpointSettings(names, health) {
  if (!Array.isArray(names) || !health || !health.backends ||
      typeof health.backends !== 'object' || Array.isArray(health.backends)) {
    throw new Error('Backend health must contain an upstream map.');
  }

  const result = {};
  names.forEach((name) => {
    if (typeof name !== 'string' || !name) {
      throw new Error('Configured backend names must be non-empty strings.');
    }
    const values = {
      baseUrl: readUpstream(health.backends, name),
      openAIBaseUrl: readUpstream(health.backends, name + ':OpenAI'),
      anthropicBaseUrl: readUpstream(health.backends, name + ':Anthropic'),
    };
    if (!values.baseUrl && !values.openAIBaseUrl && !values.anthropicBaseUrl) {
      throw new Error('Backend endpoint information is missing for "' + name + '".');
    }
    setOwnProperty(result, name, values);
  });
  return result;
}

function readEndpointSettings(endpointSettings) {
  if (!endpointSettings || typeof endpointSettings !== 'object' || Array.isArray(endpointSettings)) {
    throw new Error('Backend endpoint settings must be an object keyed by backend name.');
  }

  return Object.keys(endpointSettings).map((name) => {
    const settings = endpointSettings[name];
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('Backend endpoint settings for "' + name + '" must be an object.');
    }
    const normalized = {
      baseUrl: typeof settings.baseUrl === 'string' ? settings.baseUrl.trim() : '',
      openAIBaseUrl: typeof settings.openAIBaseUrl === 'string' ? settings.openAIBaseUrl.trim() : '',
      anthropicBaseUrl: typeof settings.anthropicBaseUrl === 'string' ? settings.anthropicBaseUrl.trim() : '',
    };
    const values = [normalized.baseUrl, normalized.openAIBaseUrl, normalized.anthropicBaseUrl].filter(Boolean);
    if (values.length === 0) throw new Error('Backend "' + name + '" must have at least one endpoint URL.');
    values.forEach((url) => {
      if (!/^https?:\/\//i.test(url) || /[\u0000-\u001f\u007f]/.test(url)) {
        throw new Error('Backend endpoint URLs must start with http:// or https:// (' + name + ').');
      }
      try {
        new URL(url);
      } catch (error) {
        throw new Error('Backend endpoint URL is invalid for "' + name + '".');
      }
    });
    return { name, ...normalized };
  });
}

export function buildBackendEndpointMap(endpointSettings) {
  const result = {};
  readEndpointSettings(endpointSettings).forEach((settings) => {
    setOwnProperty(result, settings.name, settings);
  });
  return result;
}
