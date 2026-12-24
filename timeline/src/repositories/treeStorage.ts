import * as crypto from 'crypto';
import { promisify } from 'util';
import * as zlib from 'zlib';
import type { ContentObject, PackFile, TreeObject, VersionRef } from '../models/Graph';

/**
 * How the version store keeps trees and packs on disk.
 *
 * A tree names every entity of a graph, so one written whole for each edit
 * costs what the graph holds, not what the edit changed. A large tree is
 * therefore kept as its difference from an earlier whole one. What a tree *is*
 * does not change: it is still named by the SHA-256 of its whole JSON text
 * (`treeHash`), and a tree put back together is checked against that name, so
 * a damaged file is an error and never a different tree.
 */

const gzip = promisify(zlib.gzip) as (data: string) => Promise<Buffer>;
const gunzip = promisify(zlib.gunzip) as (data: Buffer) => Promise<Buffer>;

/** The format number of a `.tree` file. */
const TREE_FORMAT = 1;

/** The format number of a pack. Packs without one hold whole trees and objects as plain JSON. */
const PACK_FORMAT = 2;

const KINDS = ['events', 'arcs', 'relationships', 'pressures'] as const;

type Kind = (typeof KINDS)[number];

/** For each kind that differs: the ids to take out, then the ids to set, in the order the tree names them. */
export type TreeDelta = Partial<Record<Kind, { removed: string[]; set: Array<[id: string, hash: string]> }>>;

/** A tree as stored: whole, or as its difference from a whole one (never from another difference). */
export type StoredTree =
  | { tree: TreeObject }
  | {
      base: string;
      /** Which one it is of the trees stored against that base in a row, from 1. */
      count: number;
      delta: TreeDelta;
    };

/** The name of a tree or object: the SHA-256 of its JSON text. */
export function hashOf(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** What `applyDelta` turns `base` into `target` with. */
export function diffTrees(base: TreeObject, target: TreeObject): TreeDelta {
  const delta: TreeDelta = {};
  for (const kind of KINDS) {
    const before = base[kind] ?? {};
    const after = target[kind] ?? {};
    const removed: string[] = [];
    const set: Array<[string, string]> = [];
    // The order of the ids is part of a tree's text, so of its name: an id
    // that moved to the end (deleted, then added again) is removed and set.
    const ids = Object.keys(before);
    let next = 0;
    const passed = new Set<string>();
    for (const [id, hash] of Object.entries(after)) {
      if (Object.prototype.hasOwnProperty.call(before, id) && !passed.has(id)) {
        while (ids[next] !== id) {
          passed.add(ids[next]);
          removed.push(ids[next++]);
        }
        next++;
        if (before[id] !== hash) set.push([id, hash]);
      } else {
        set.push([id, hash]);
      }
    }
    for (; next < ids.length; next++) removed.push(ids[next]);
    if (removed.length > 0 || set.length > 0) delta[kind] = { removed, set };
  }
  return delta;
}

/** The tree `delta` makes of `base` (which is left as it is). */
export function applyDelta(base: TreeObject, delta: TreeDelta): TreeObject {
  const tree: TreeObject = { events: {}, arcs: {}, relationships: {}, pressures: {} };
  for (const kind of KINDS) {
    const entries = { ...base[kind] };
    for (const id of delta[kind]?.removed ?? []) delete entries[id];
    for (const [id, hash] of delta[kind]?.set ?? []) entries[id] = hash;
    tree[kind] = entries;
  }
  return tree;
}

/**
 * `target` as its difference from `base`, or null when that does not give back
 * exactly `content` (its JSON text). Checked rather than assumed: the caller
 * then stores the tree whole.
 */
export function deltaFor(base: TreeObject, target: TreeObject, content: string): TreeDelta | null {
  const delta = diffTrees(base, target);
  return JSON.stringify(applyDelta(base, delta)) === content ? delta : null;
}

/** The content of a `.tree` file. */
export function encodeTreeFile(stored: StoredTree): Promise<Buffer> {
  return gzip(JSON.stringify({ format: TREE_FORMAT, ...stored }));
}

/** Read a `.tree` file's content; throws when it is not one (gzip's checksum catches a changed byte). */
export async function decodeTreeFile(data: Buffer): Promise<StoredTree> {
  const parsed = JSON.parse((await gunzip(data)).toString('utf-8')) as { format?: unknown } & Partial<
    Record<'tree' | 'base' | 'count' | 'delta', unknown>
  >;
  if (parsed.format !== TREE_FORMAT) throw new Error(newerFormat(parsed.format));
  if (parsed.tree) return { tree: parsed.tree as TreeObject };
  if (typeof parsed.base === 'string' && typeof parsed.count === 'number' && parsed.delta) {
    return { base: parsed.base, count: parsed.count, delta: parsed.delta as TreeDelta };
  }
  throw new Error('it holds no tree');
}

function newerFormat(format: unknown): string {
  return `it is in format ${JSON.stringify(format)}, which this release cannot read (a newer one wrote it?)`;
}

/** A pack's versions, and what else it holds as it is in the file (see `openPack`). */
export interface PackEnvelope {
  versionRange: PackFile['versionRange'];
  versions: VersionRef[];
  content: { packed: string } | Pick<PackFile, 'objects' | 'trees'>;
}

/** What a pack holds besides its versions. */
export interface PackContent {
  objects: Record<string, ContentObject>;
  trees: Record<string, StoredTree>;
}

/**
 * The text of a pack file: JSON with the version records in plain, and the
 * trees and objects compressed in `packed`. A release from before this format
 * finds no `trees` or `objects` in it: it still lists the versions, says "Tree
 * not found" when one is opened, and refuses to collect garbage.
 */
export async function encodePack(
  head: Pick<PackFile, 'id' | 'createdAt' | 'versionRange' | 'versions'>,
  content: PackContent
): Promise<string> {
  const packed = (await gzip(JSON.stringify(content))).toString('base64');
  return JSON.stringify({ format: PACK_FORMAT, ...head, packed });
}

/** The versions of a pack file; its trees and objects are not looked at. Throws when it is not a pack. */
export function readPackEnvelope(text: string): PackEnvelope {
  const pack = JSON.parse(text) as (Partial<PackFile> & { format?: unknown; packed?: unknown }) | null;
  if (!pack || typeof pack !== 'object') throw new Error('it is not a pack');
  if (pack.format !== undefined && pack.format !== PACK_FORMAT) throw new Error(newerFormat(pack.format));
  if (!pack.versionRange || !Array.isArray(pack.versions)) throw new Error('it is not a pack');
  const { versionRange, versions } = pack;
  if (pack.format === undefined) {
    return { versionRange, versions, content: { objects: pack.objects ?? {}, trees: pack.trees ?? {} } };
  }
  if (typeof pack.packed !== 'string') throw new Error('its trees and objects are missing');
  return { versionRange, versions, content: { packed: pack.packed } };
}

/** The trees and objects of a pack. Throws when they are damaged. */
export async function openPack({ content }: PackEnvelope): Promise<PackContent> {
  if ('packed' in content) {
    const text = (await gunzip(Buffer.from(content.packed, 'base64'))).toString('utf-8');
    return JSON.parse(text) as PackContent;
  }
  const trees: Record<string, StoredTree> = {};
  for (const [hash, tree] of Object.entries(content.trees)) trees[hash] = { tree };
  return { objects: content.objects, trees };
}

/** Throws unless `text`, a pack file as read back from the disk, holds exactly these versions, trees and objects. */
export async function verifyPack(text: string, versions: VersionRef[], content: PackContent): Promise<void> {
  const envelope = readPackEnvelope(text);
  if (
    JSON.stringify(envelope.versions) !== JSON.stringify(versions) ||
    JSON.stringify(await openPack(envelope)) !== JSON.stringify(content)
  ) {
    throw new Error('it does not hold what was written to it');
  }
}

/**
 * A tree of a pack, whole. A tree stored as a difference finds its base in the
 * same pack, and is checked against its name.
 */
export function treeOfPack(content: PackContent, hash: string): TreeObject | undefined {
  const own = (name: string): StoredTree | undefined =>
    Object.prototype.hasOwnProperty.call(content.trees, name) ? content.trees[name] : undefined;
  const stored = own(hash);
  if (!stored) return undefined;
  if ('tree' in stored) {
    if (hashOf(JSON.stringify(stored.tree)) !== hash) throw new Error(`its tree ${hash} does not match its name`);
    return stored.tree;
  }
  const base = own(stored.base);
  if (!base || !('tree' in base)) throw new Error(`its tree ${hash} needs tree ${stored.base}, which it does not hold`);
  const tree = applyDelta(base.tree, stored.delta);
  if (hashOf(JSON.stringify(tree)) !== hash) throw new Error(`its tree ${hash} does not match its name`);
  return tree;
}

/**
 * Collects the trees of a pack: the first whole, those after it as their
 * difference from it, and a new whole one once the differences written since
 * add up to as much as a whole tree. The pack then costs at most about twice
 * its whole trees, however many versions it has.
 */
export class PackedTrees {
  readonly trees: Record<string, StoredTree> = {};
  private base: { hash: string; tree: TreeObject } | undefined;
  private count = 0;
  private spent = 0;

  add(hash: string, tree: TreeObject, content: string): void {
    if (this.base) {
      const delta = deltaFor(this.base.tree, tree, content);
      const size = delta ? JSON.stringify(delta).length : Infinity;
      if (delta && this.spent + size <= content.length) {
        this.spent += size;
        this.trees[hash] = { base: this.base.hash, count: ++this.count, delta };
        return;
      }
    }
    this.trees[hash] = { tree };
    this.base = { hash, tree };
    this.count = 0;
    this.spent = 0;
  }
}
