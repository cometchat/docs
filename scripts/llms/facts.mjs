// Shared schema and rendering for versioned SDK facts. Version metadata lives in the JSON.
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value, keys) => isObject(value)
  && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;

function validateRow(row, key) {
  if (!hasKeys(row, ['value', 'sourceRef', 'serverSide'])) {
    throw new TypeError(`Fact ${key} must have exactly value, sourceRef and serverSide`);
  }
  if (!nonempty(row.sourceRef) || typeof row.serverSide !== 'boolean') {
    throw new TypeError(`Fact ${key} needs a nonempty sourceRef and boolean serverSide`);
  }
}

/** Validate the envelope and row schema; source accuracy is checked separately. */
export function validateFacts(data) {
  if (!hasKeys(data, ['package', 'version', 'facts'])
    || !nonempty(data.package) || !nonempty(data.version) || !isObject(data.facts)
    || Object.keys(data.facts).length === 0) {
    throw new TypeError('Expected package, version and a nonempty facts object');
  }
  for (const [key, row] of Object.entries(data.facts)) {
    if (!nonempty(key)) throw new TypeError('Fact keys must be nonempty');
    validateRow(row, key);
  }
  return data;
}

// Sort object keys recursively, preserving the order of array elements.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

/** Print a fact without modifying it, including the server enforcement marker. */
export function formatFact(row) {
  validateRow(row, '(format)');
  const value = typeof row.value === 'string' ? row.value : JSON.stringify(canonical(row.value));
  return value + (row.serverSide === true ? ' (enforced by the server)' : '');
}
