export function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

/** Copy the JSON data without invoking toJSON, omitting fields, or coercing values. */
export function copyJSON<T>(value: T): T {
  const ancestors = new Set<object>();

  function copy(value: unknown): unknown {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      return value;
    }
    if (!isRecord(value) && !Array.isArray(value)) {
      throw new TypeError('Expected JSON data.');
    }
    if (ancestors.has(value) || Object.getOwnPropertySymbols(value).length) {
      throw new TypeError('Expected JSON data without cycles or symbol keys.');
    }

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (Object.keys(value).length !== value.length) {
          throw new TypeError('Expected a dense JSON array.');
        }
        return Array.from({ length: value.length }, (_, index) =>
          copyProperty(value, String(index)),
        );
      }
      return Object.fromEntries(Object.keys(value).map((key) => [key, copyProperty(value, key)]));
    } finally {
      ancestors.delete(value);
    }
  }

  function copyProperty(object: object, key: string): unknown {
    const entry = Object.getOwnPropertyDescriptor(object, key);
    if (!entry?.enumerable || !('value' in entry)) throw new TypeError('Expected a JSON property.');
    return copy(entry.value);
  }

  return copy(value) as T;
}

export function resolvePointer(root: unknown, ref: string): unknown {
  const pointer = decodeURIComponent(ref.slice(1));

  if (!pointer) return root;
  if (!pointer.startsWith('/') || /~(?:[^01]|$)/.test(pointer)) return undefined;

  let target = root;

  for (const part of pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');

    if (Array.isArray(target) && /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < target.length) {
      target = target[Number(key)];
    } else if (isRecord(target) && Object.hasOwn(target, key)) {
      target = target[key];
    } else {
      return undefined;
    }
  }

  return target;
}
