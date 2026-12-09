const EMPTY = { $: null, size: 0 };
const HASH_LEVELS = 16;

function writerHash(writer) {
  let hash = 2166136261;
  for (let i = 0; i < writer.length; i++) hash = Math.imul(hash ^ writer.charCodeAt(i), 16777619);
  return hash >>> 0;
}

export function isCausalContext(value) {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, '$');
}

export function seenSequence(context, writer) {
  if (!isCausalContext(context)) return Object.hasOwn(context, writer) ? context[writer] : undefined;
  let node = context.$;
  let hash = writerHash(writer);
  for (let depth = 0; node && depth < HASH_LEVELS; depth++, hash >>>= 2) node = node[hash & 3];
  return node && Object.hasOwn(node, writer) ? node[writer] : undefined;
}

// A snapshot copies only the path of a changed writer. Hashes select paths;
// writer names in the leaves still determine identity and equality.
export function changeContext(context, writer, sequence) {
  const old = seenSequence(context, writer);
  if (old === sequence) return context;
  const root = changeNode(context.$, writerHash(writer), HASH_LEVELS, writer, sequence);
  return root ? { $: root, size: context.size + Number(sequence !== undefined) - Number(old !== undefined) } : EMPTY;
}

function changeNode(node, hash, depth, writer, sequence) {
  if (depth === 0) {
    const leaf = { ...node };
    if (sequence === undefined) delete leaf[writer];
    else Object.defineProperty(leaf, writer, { value: sequence, enumerable: true, configurable: true, writable: true });
    return Object.keys(leaf).length ? leaf : null;
  }
  const slot = hash & 3;
  const children = node ? node.slice() : [];
  const child = changeNode(children[slot], hash >>> 2, depth - 1, writer, sequence);
  if (child) children[slot] = child;
  else {
    delete children[slot];
    while (children.length && !children[children.length - 1]) children.length--;
  }
  return children.length ? children : null;
}

export function causalContext(vector = {}) {
  let context = EMPTY;
  for (const [writer, sequence] of Object.entries(vector)) context = changeContext(context, writer, sequence);
  return context;
}

// Encode the same persistent tree used in memory. Equal subtrees share a
// reference even when the source replicas built them independently.
export function encodeContexts(writers) {
  const indices = new Map(writers.map((writer, index) => [writer, index]));
  const byReference = new WeakMap();
  const byContent = new Map();
  const nodes = [];
  function intern(node, depth) {
    if (!node) return 0;
    if (byReference.has(node)) return byReference.get(node);
    let entry;
    if (depth === 0) {
      const entries = Object.entries(node).map(([writer, sequence]) => [indices.get(writer), sequence]);
      if (entries.some(([writer]) => writer === undefined)) throw new Error('交换数据的因果版本编码无效。');
      entry = [0, ...entries.sort(([a], [b]) => a - b).flat()];
    } else {
      entry = [depth, ...Array.from(node, child => intern(child, depth - 1))];
    }
    const key = entry.join(',');
    let id = byContent.get(key);
    if (id === undefined) {
      id = nodes.push(entry);
      byContent.set(key, id);
    }
    byReference.set(node, id);
    return id;
  }
  return { nodes, reference: seen => intern((isCausalContext(seen) ? seen : causalContext(seen)).$, HASH_LEVELS) };
}

// Entries are in dependency order. Depth and hash-prefix checks allow direct
// reconstruction without expanding full vectors or accepting misplaced keys.
export function decodeContexts(entries, writers, vector, invalid) {
  if (!Array.isArray(entries)) throw invalid();
  const decoded = [null];
  const roots = [EMPTY];
  const hashes = writers.map(writerHash);
  for (const entry of entries) {
    if (!Array.isArray(entry) || !Number.isInteger(entry[0]) || entry[0] < 0 || entry[0] > HASH_LEVELS) throw invalid();
    const [depth, ...items] = entry;
    let node, size = 0, hash;
    if (depth === 0) {
      if (!items.length || items.length % 2) throw invalid();
      let previous = -1;
      const pairs = [];
      for (let i = 0; i < items.length; i += 2) {
        const [index, sequence] = [items[i], items[i + 1]];
        if (!Number.isInteger(index) || index <= previous || index >= writers.length ||
          !Number.isSafeInteger(sequence) || sequence < 0 || sequence > vector[writers[index]] ||
          (hash !== undefined && hash !== hashes[index])) throw invalid();
        pairs.push([writers[index], sequence]);
        previous = index;
        hash = hashes[index];
      }
      node = Object.fromEntries(pairs);
      size = pairs.length;
    } else {
      if (!items.length || items.length > 4 || items.at(-1) === 0) throw invalid();
      node = [];
      const shift = 2 * (HASH_LEVELS - depth);
      const prefixMask = (2 ** shift) - 1;
      for (const [slot, id] of items.entries()) {
        if (id === 0) continue;
        if (!Number.isInteger(id) || id < 1 || id >= decoded.length) throw invalid();
        const child = decoded[id];
        if (child.depth !== depth - 1 || ((child.hash >>> shift) & 3) !== slot ||
          (hash !== undefined && ((child.hash ^ hash) & prefixMask))) throw invalid();
        node[slot] = child.node;
        size += child.size;
        hash ??= child.hash;
      }
    }
    decoded.push({ node, size, depth, hash });
    if (depth === HASH_LEVELS) roots[decoded.length - 1] = { $: node, size };
  }
  return roots;
}

export function expandContext(context) {
  if (!isCausalContext(context)) return context;
  const entries = [];
  function visit(node, depth) {
    if (!node) return;
    if (depth === 0) {
      for (const pair of Object.entries(node)) entries.push(pair);
    } else for (const child of node) visit(child, depth - 1);
  }
  visit(context.$, HASH_LEVELS);
  return Object.fromEntries(entries);
}

// Equal subtrees recur across the corresponding snapshots of two replicas.
// Remember exact comparisons for the duration of a merge or validation.
export function equalContexts(a, b, compared) {
  if (a === b) return true;
  if (isCausalContext(a) && isCausalContext(b)) {
    return a.size === b.size && equalNodes(a.$, b.$, HASH_LEVELS, compared);
  }
  if (isCausalContext(a)) [a, b] = [b, a];
  const entries = Object.entries(a);
  const size = isCausalContext(b) ? b.size : Object.keys(b).length;
  return entries.length === size && entries.every(([writer, seq]) => seenSequence(b, writer) === seq);
}

function equalNodes(a, b, depth, compared) {
  if (a === b || (!a && !b)) return true;
  if (!a || !b) return false;
  if (compared?.get(a)?.has(b)) return true;
  if (depth === 0) {
    const entries = Object.entries(a);
    if (entries.length !== Object.keys(b).length || !entries.every(([writer, seq]) => Object.hasOwn(b, writer) && b[writer] === seq)) return false;
  } else {
    for (let slot = 0; slot < 4; slot++) {
      if (!equalNodes(a[slot], b[slot], depth - 1, compared)) return false;
    }
  }
  if (compared) {
    let matches = compared.get(a);
    if (!matches) compared.set(a, matches = new WeakSet());
    matches.add(b);
  }
  return true;
}
