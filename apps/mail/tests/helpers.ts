// Real SDK setups for Mail scenarios. Mail sends letters between people, so
// these build two personal spaces: Alice's Mac and iPhone linked into one,
// and Bob's devices linked into another. Every replica runs the SDK engine's
// WebAssembly build in Node (`createReplicas`), connected over in-memory links.
import { createReplicas, type Replicas } from '@suite/workspace/replicas';
import type { Workspace } from '@suite/workspace';
import { Postman, type PostmanOptions } from '../shared/postman';

export async function link(net: Replicas, owner: Workspace, others: Workspace[]) {
  if (!owner.snapshot().space) await owner.create();
  const space = owner.snapshot().space!;
  for (const w of others) {
    const code = await owner.issue();
    await w.join(code);
    await net.waitFor(() => w.snapshot().space === space, 'a device to join');
  }
  const all = [owner, ...others];
  const addresses = all.map((w) => w.snapshot().address);
  await net.waitFor(async () => {
    for (const w of all) await w.refresh();
    return all.every((w) => addresses.every((a) => w.snapshot().devices.includes(a)));
  }, 'rosters to agree');
  return space;
}

/**
 * Alice (Mac and iPhone, linked) and Bob (one or two devices, linked to each
 * other only). Replica order: alice-mac, alice-phone, bob-mac[, bob-phone].
 */
export async function people(options: { bobDevices?: 1 | 2; durable?: boolean } = {}) {
  const bobDevices = options.bobDevices ?? 1;
  const names = ['alice-mac', 'alice-phone', 'bob-mac', 'bob-phone'].slice(0, 2 + bobDevices);
  const net = await createReplicas({ count: names.length, names, link: false, durable: options.durable });
  try {
    const [mac, phone, bob, bobPhone] = net.workspaces;
    const alice = await link(net, mac, [phone]);
    const bobSpace = await link(net, bob, bobPhone ? [bobPhone] : []);
    return { net, alice, bobSpace, addresses: net.addresses };
  } catch (e) {
    await net.close();
    throw e;
  }
}

/** Starts a postman per workspace with test-sized timers. */
export function postmen(entries: [Workspace, string][], options: PostmanOptions = { retryMs: 400, graceMs: 100, minGapMs: 50 }) {
  const list = entries.map(([w, space]) => new Postman(w, space, options));
  list.forEach((p) => p.start());
  return { list, stop: () => list.forEach((p) => p.stop()) };
}

/** Counts Mail letter payloads a workspace hands to the network. */
export function countLetters(w: Workspace) {
  const counter = { letters: 0, receipts: 0 };
  const send = w.send;
  w.send = (peer, content, ephemeral) => {
    if (content.includes('"type":"letter"')) counter.letters++;
    if (content.includes('"type":"receipt"')) counter.receipts++;
    return send(peer, content, ephemeral);
  };
  return counter;
}

/**
 * Waits until these workspaces hold identical `prefix` documents in `space`.
 * `Replicas.converge` compares every online replica, which fails by design
 * when two people have separate spaces, so Mail compares one person's devices.
 */
export async function converge(net: Replicas, devices: Workspace[], space: string, prefix = 'mail.') {
  let diff = '';
  const state = async (w: Workspace) => {
    const names = (await w.data.listDocs(space)).filter((n) => n.startsWith(prefix)).sort();
    const out: Record<string, string> = {};
    // Compare values, not the order in which a replica lists its collections.
    for (const n of names) out[n] = canonical(await w.data.docJson(space, n));
    return out;
  };
  try {
    await net.waitFor(async () => {
      const all = await Promise.all(devices.map(state));
      const names = new Set(all.flatMap((s) => Object.keys(s)));
      diff = [...names]
        .filter((n) => all.some((s) => s[n] !== all[0][n]))
        .map((n) => `${n}\n${all.map((s, i) => `  [${i}] ${s[n] ?? 'missing'}`).join('\n')}`)
        .join('\n');
      return !diff;
    }, 'devices to converge');
  } catch (e) {
    throw Error(`${(e as Error).message}: ${diff}`);
  }
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}
