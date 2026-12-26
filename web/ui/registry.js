// Rad Music - 组件注册表（P0 基础）
// 每个组件有稳定 ID、部件清单、变体、插槽、返回 / 动效契约；三套主题实现同一契约，插件也针对契约扩展。
// 设计依据：docs/frontend-redesign-spec.md §4.3 / §9。

const registry = new Map();

function assertId(id) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9.-]*$/.test(id)) {
    throw new TypeError(`invalid component id: ${String(id)}`);
  }
}

function normalizeList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : [];
}

/** 注册组件契约；同 ID 重复注册默认抛错（避免不同主题实现互相覆盖）。 */
export function registerComponent(id, contract, { replace = false } = {}) {
  assertId(id);
  if (!contract || typeof contract !== 'object') throw new TypeError('component contract must be an object');
  if (registry.has(id) && !replace) throw new Error(`component already registered: ${id}`);
  const parts = normalizeList(contract.parts);
  const variants = normalizeList(contract.variants);
  const slots = contract.slots && typeof contract.slots === 'object' ? Object.freeze({ ...contract.slots }) : Object.freeze({});
  const entry = Object.freeze({
    id,
    parts: Object.freeze(parts),
    variants: Object.freeze(variants),
    states: Object.freeze(normalizeList(contract.states)),
    events: Object.freeze(normalizeList(contract.events)),
    slots,
    tokens: Object.freeze(normalizeList(contract.tokens)),
    back: contract.back ? Object.freeze({ ...contract.back }) : null,
    motion: contract.motion ? Object.freeze({ ...contract.motion }) : null,
    a11y: contract.a11y ? Object.freeze({ ...contract.a11y }) : null,
    props: contract.props ? Object.freeze({ ...contract.props }) : Object.freeze({}),
  });
  registry.set(id, entry);
  return entry;
}

export function getComponent(id) {
  return registry.get(id) || null;
}

export function hasComponent(id) {
  return registry.has(id);
}

export function listComponents() {
  return Array.from(registry.keys());
}

export function clearComponents() {
  registry.clear();
}

/**
 * 校验某个主题 / 插件实现是否满足契约：
 * implementation.parts 必须覆盖契约要求的全部部件；可选实现额外部件。
 */
export function validateImplementation(id, implementation) {
  const contract = registry.get(id);
  if (!contract) return { ok: false, missing: [], error: `component not registered: ${id}` };
  const provided = new Set(normalizeList(implementation && implementation.parts));
  const missing = contract.parts.filter((part) => !provided.has(part));
  return missing.length ? { ok: false, missing } : { ok: true, missing: [] };
}

/** 从插件组件覆盖声明中提取其声明的部件（renderer 必须覆盖的 parts），用于 L4 校验。 */
export function requiredPartsFor(id, declaredParts) {
  const contract = registry.get(id);
  if (!contract) return null;
  const requested = normalizeList(declaredParts);
  const parts = requested.length ? requested : contract.parts;
  return parts.filter((part) => contract.parts.includes(part));
}

export default {
  register: registerComponent,
  get: getComponent,
  has: hasComponent,
  list: listComponents,
  clear: clearComponents,
  validate: validateImplementation,
};
