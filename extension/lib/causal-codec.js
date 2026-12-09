import { causalContext, changeContext, decodeContexts, encodeContexts, expandContext } from './causal-context.js';

// Persist shared causal nodes without making one history a delta of another.
export function packCausality(value, compareRegisters) {
  const registers = new Set();
  mapRegisters(value, register => { registers.add(register); return register; });
  if (!registers.size) return value;

  const writers = Object.keys(value.vector).sort();
  const { nodes, reference } = encodeContexts(writers);
  const references = new Map();
  for (const register of [...registers].sort(compareRegisters)) {
    references.set(register, reference(register.seen));
  }
  return { ...mapRegisters(value, register => ({ ...register, seen: references.get(register) })), causal: { nodes } };
}

export function expandCausality(value) {
  return mapRegisters(value, register => ({ ...register, seen: expandContext(register.seen) }));
}

export function unpackCausality(value) {
  if (!Object.hasOwn(value, 'causal')) return value;
  const { causal, ...rest } = value;
  const invalid = () => new Error('交换数据的因果版本编码无效。');
  const writers = Object.keys(value.vector).sort();
  const snapshots = Array.isArray(causal)
    ? decodeDeltas(causal, writers, value.vector, invalid)
    : decodeContexts(causal?.nodes, writers, value.vector, invalid);
  return mapRegisters(rest, register => {
    if (!Number.isInteger(register.seen) || !Object.hasOwn(snapshots, register.seen)) throw invalid();
    return { ...register, seen: snapshots[register.seen] };
  });
}

// Read the previous compact format for existing local state and replicas.
function decodeDeltas(causal, writers, vector, invalid) {
  if (!Array.isArray(causal[0]) || causal[0].length) throw invalid();
  const snapshots = [causalContext()];
  for (let index = 1; index < causal.length; index++) {
    const delta = causal[index];
    if (!Array.isArray(delta) || !delta.length || delta.length > writers.length) throw invalid();
    let seen = snapshots[index - 1];
    let prior = -1;
    for (const change of delta) {
      if (!Array.isArray(change) || change.length !== 2) throw invalid();
      const [writerIndex, seq] = change;
      if (!Number.isInteger(writerIndex) || writerIndex <= prior || writerIndex >= writers.length) throw invalid();
      prior = writerIndex;
      const writer = writers[writerIndex];
      if (seq !== null && (!Number.isSafeInteger(seq) || seq < 0 || seq > vector[writer])) throw invalid();
      seen = changeContext(seen, writer, seq ?? undefined);
    }
    snapshots.push(seen);
  }
  return snapshots;
}

function mapRegisters(value, transform) {
  const register = (item, includeVersions = true) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const mapped = transform(item);
    if (includeVersions && Array.isArray(item.versions)) {
      return { ...mapped, versions: item.versions.map(version => register(version, false)) };
    }
    return mapped;
  };
  const mapValues = (object, map) => object && typeof object === 'object' && !Array.isArray(object)
    ? Object.fromEntries(Object.entries(object).map(([key, item]) => [key, map(item)])) : object;
  const records = object => mapValues(object, record => mapValues(record, item => register(item)));
  const output = { ...value, records: records(value.records) };
  if (Array.isArray(value.conflicts)) {
    output.conflicts = value.conflicts.map(conflict => conflict && typeof conflict === 'object' ? {
      ...conflict, loser: register(conflict.loser), winner: register(conflict.winner),
    } : conflict);
  }
  if (value.pendingApply?.records) output.pendingApply = { ...value.pendingApply, records: records(value.pendingApply.records) };
  return output;
}
