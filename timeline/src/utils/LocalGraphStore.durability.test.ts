import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DuplicateNodeIdError,
  LocalGraphStore,
  deferLiveStoreSaves,
  flushDeferredLiveStoreSaves,
  readSyncedVersion,
  syncedSidecarPath,
} from './LocalGraphStore';

/**
 * The live store on a real file: every write is on disk when it returns
 * (#56), saves never land out of order, a crash mid-save leaves the last
 * complete file, and a create never takes the place of a node (#58).
 */
describe('LocalGraphStore durability', () => {
  let dir: string;
  let dataFile: string;
  let store: LocalGraphStore;

  /** What a process started now would read: the file, not this store's memory. */
  const onDisk = (): {
    nodes: Record<string, { labels: string[]; properties: Record<string, unknown> }>;
    relationships: Record<string, unknown>;
    syncedVersion?: unknown;
  } => JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  const createEvent = (id: string, description = id) =>
    store.executeQuery('CREATE (e:Event { id: $id, description: $description }) RETURN e', { id, description });
  const createArc = (id: string, name = id) =>
    store.executeQuery('CREATE (a:Arc { id: $id, name: $name }) RETURN a', { id, name });

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'live-store-durability-'));
    dataFile = path.join(dir, 'graph-1.json');
    store = new LocalGraphStore({ dataFile });
    await store.load();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.shutdown();
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  describe('every write is on disk when it returns (#56)', () => {
    it('a query that creates, sets or deletes', async () => {
      await createEvent('e1', 'First');
      expect(onDisk().nodes.e1.properties.description).toBe('First');

      await store.executeQuery('MATCH (e:Event { id: $id }) SET e.description = $description RETURN e', {
        id: 'e1',
        description: 'Renamed',
      });
      expect(onDisk().nodes.e1.properties.description).toBe('Renamed');

      await store.executeQuery('MATCH (e:Event { id: $id }) DETACH DELETE e', { id: 'e1' });
      expect(onDisk().nodes.e1).toBeUndefined();
    });

    it('each direct mutator', async () => {
      await store.createNode(['Event'], { id: 'a' });
      await store.createNode(['Event'], { id: 'b' });
      expect(Object.keys(onDisk().nodes).sort()).toEqual(['a', 'b']);

      await store.updateNode('a', { description: 'changed' });
      expect(onDisk().nodes.a.properties.description).toBe('changed');

      const link = await store.createRelationship('a', 'b', 'CAUSES', { weight: 0.5 });
      expect(Object.keys(onDisk().relationships)).toEqual([link!.id]);

      await store.updateRelationship(link!.id, { weight: 0.9 });
      expect((onDisk().relationships[link!.id] as { properties: { weight: number } }).properties.weight).toBe(0.9);

      await store.deleteRelationship(link!.id);
      expect(onDisk().relationships).toEqual({});

      await store.deleteNode('a');
      expect(Object.keys(onDisk().nodes)).toEqual(['b']);

      await store.clear();
      expect(onDisk().nodes).toEqual({});
    });

    it('a second store on the same file, as a restarted process, reads the write', async () => {
      await createEvent('e1', 'Before the crash');
      // No shutdown, no eviction: the first store is simply never heard from again.
      const restarted = new LocalGraphStore({ dataFile });
      await restarted.load();
      expect((await restarted.getNode('e1'))?.properties.description).toBe('Before the crash');
      await restarted.shutdown();
    });
  });

  describe('saves', () => {
    it('never land an older snapshot after a newer one', async () => {
      // Hold every rename a little, so saves overlap.
      const rename = fs.promises.rename.bind(fs.promises);
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return rename(from, to);
      });
      await Promise.all(Array.from({ length: 20 }, (_, i) => createEvent(`e${i}`)));
      const saves = [store.save(), store.save()];
      await createEvent('last');
      await Promise.all(saves);
      expect(Object.keys(onDisk().nodes)).toHaveLength(21);
    });

    it('join a save that has not started rather than each writing the file', async () => {
      const writes = vi.spyOn(fs.promises, 'writeFile');
      await Promise.all(Array.from({ length: 10 }, (_, i) => createEvent(`e${i}`)));
      const saves = writes.mock.calls.filter(([file]) => String(file).startsWith(`${dataFile}.`));
      // One for the first write, one that every later write joined.
      expect(saves.length).toBeLessThanOrEqual(2);
      expect(Object.keys(onDisk().nodes)).toHaveLength(10);
    });

    it('leave the last whole file when a save dies part way, and the temporary file is cleaned up', async () => {
      await createEvent('kept');
      // A crash while the next save was writing its temporary file.
      fs.writeFileSync(`${dataFile}.1234.5678.abc.tmp`, '{"nodes": {"kept": {"id": "kep');
      const restarted = new LocalGraphStore({ dataFile });
      await restarted.load();
      expect(await restarted.getNode('kept')).not.toBeNull();
      expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      await restarted.shutdown();
    });

    it('report a failed save to the write that asked for it, and save it with the next one', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      await expect(createEvent('first')).rejects.toThrow('disk full');
      await createEvent('second');
      expect(Object.keys(onDisk().nodes).sort()).toEqual(['first', 'second']);
    });
  });

  describe('deferLiveStoreSaves', () => {
    it('saves once when the scope ends, not after each write', async () => {
      const writes = vi.spyOn(fs.promises, 'writeFile');
      await deferLiveStoreSaves(async () => {
        for (let i = 0; i < 50; i++) await createEvent(`e${i}`);
        expect(fs.existsSync(dataFile)).toBe(false);
      });
      expect(writes.mock.calls.filter(([file]) => String(file).startsWith(`${dataFile}.`))).toHaveLength(1);
      expect(Object.keys(onDisk().nodes)).toHaveLength(50);
    });

    it('saves what was written when the scope fails', async () => {
      await expect(
        deferLiveStoreSaves(async () => {
          await createEvent('written');
          throw new Error('a later step failed');
        })
      ).rejects.toThrow('a later step failed');
      expect(Object.keys(onDisk().nodes)).toEqual(['written']);
    });

    it('saves on demand inside the scope, before an answer is sent', async () => {
      await deferLiveStoreSaves(async () => {
        await createEvent('answered');
        await flushDeferredLiveStoreSaves();
        expect(Object.keys(onDisk().nodes)).toEqual(['answered']);
      });
    });

    it('saves a write made after the scope ended by work it started', async () => {
      let late: Promise<unknown> = Promise.resolve();
      await deferLiveStoreSaves(async () => {
        late = new Promise((resolve) => setTimeout(resolve, 5)).then(() => createEvent('late'));
      });
      await late;
      expect(Object.keys(onDisk().nodes)).toEqual(['late']);
    });
  });

  describe('the version it holds', () => {
    it('is written first in the file, and read without loading the store', async () => {
      store.setSyncedVersion(4);
      await createEvent('e1');
      expect(fs.readFileSync(dataFile, 'utf8').startsWith('{\n  "syncedVersion": 4,')).toBe(true);
      expect(await readSyncedVersion(dataFile)).toMatchObject({ exists: true, syncedVersion: 4 });
      expect(await readSyncedVersion(path.join(dir, 'none.json'))).toMatchObject({ exists: false });
    });

    it('advances only from the version it holds', async () => {
      expect(store.getSyncedVersion()).toBeNull();
      store.advanceSyncedVersion(null, 0);
      expect(store.getSyncedVersion()).toBe(0);
      // A version committed on top of one this store does not hold.
      store.advanceSyncedVersion(5, 6);
      expect(store.getSyncedVersion()).toBe(0);
    });

    it('is unknown for a file written before it was recorded, and a commit leaves it unknown (review 2)', async () => {
      fs.writeFileSync(
        dataFile,
        JSON.stringify({ nodes: {}, relationships: {}, nodesByLabel: {}, relationshipsByType: {}, backups: [] })
      );
      const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      fs.utimesSync(dataFile, longAgo, longAgo);
      const legacy = new LocalGraphStore({ dataFile });
      await legacy.load();
      expect(legacy.getSyncedVersion()).toBeUndefined();
      // The store may lack versions before this one: only the startup repair settles it.
      await legacy.recordCommitted(null, 0);
      expect(legacy.getSyncedVersion()).toBeUndefined();
      // A write saves the file, which still reads as saved when the older release last saved it.
      await legacy.createNode(['Event'], { id: 'e1', description: 'written meanwhile' });
      const read = await readSyncedVersion(dataFile);
      expect(read.syncedVersion).toBeUndefined();
      expect(Math.abs(read.mtimeMs - longAgo.getTime())).toBeLessThan(1000);
      const reloaded = new LocalGraphStore({ dataFile });
      await reloaded.load();
      await reloaded.createNode(['Event'], { id: 'e2', description: 'and after a restart' });
      expect(Math.abs((await readSyncedVersion(dataFile)).mtimeMs - longAgo.getTime())).toBeLessThan(1000);
      // Once the repair records a version, the old time is dropped.
      reloaded.setSyncedVersion(3);
      await reloaded.flush();
      expect((await readSyncedVersion(dataFile)).syncedVersion).toBe(3);
      expect(JSON.parse(fs.readFileSync(dataFile, 'utf8'))).not.toHaveProperty('legacySavedAt');
      await legacy.shutdown();
      await reloaded.shutdown();
    });

    it('is recorded after a commit without saving the whole store again (review 1)', async () => {
      await createEvent('e1');
      const writes = vi.spyOn(fs.promises, 'writeFile');
      await store.recordCommitted(null, 0);
      const targets = writes.mock.calls.map(([file]) => String(file));
      expect(
        targets.filter((file) => file.startsWith(`${dataFile}.`) && !file.startsWith(syncedSidecarPath(dataFile)))
      ).toEqual([]);
      expect(targets.filter((file) => file.startsWith(syncedSidecarPath(dataFile)))).toHaveLength(1);
      expect((await readSyncedVersion(dataFile)).syncedVersion).toBe(0);
      const restarted = new LocalGraphStore({ dataFile });
      await restarted.load();
      expect(restarted.getSyncedVersion()).toBe(0);
      await restarted.shutdown();
    });

    it('rides along with a save that is due, and the sidecar of an older snapshot no longer applies', async () => {
      await createEvent('e1');
      await store.recordCommitted(null, 0);
      // A later write saves the number in the file, under a new snapshot id.
      await createEvent('e2');
      fs.writeFileSync(syncedSidecarPath(dataFile), JSON.stringify({ saveId: 'another-snapshot', syncedVersion: 9 }));
      expect((await readSyncedVersion(dataFile)).syncedVersion).toBe(0);
      // Inside a deferral scope the scope's one save carries it.
      const writes = vi.spyOn(fs.promises, 'writeFile');
      await deferLiveStoreSaves(async () => {
        await createEvent('e3');
        await store.recordCommitted(0, 1);
      });
      expect(writes.mock.calls.filter(([file]) => String(file).startsWith(`${dataFile}.`))).toHaveLength(1);
      expect((await readSyncedVersion(dataFile)).syncedVersion).toBe(1);
    });

    it('is -1 (none for certain) once the store is cleared to be rebuilt', async () => {
      store.setSyncedVersion(3);
      await store.clear();
      expect((await readSyncedVersion(dataFile)).syncedVersion).toBe(-1);
    });
  });

  describe('a create never takes the place of a node (#58)', () => {
    it('refuses an id another node has, under its own label or another', async () => {
      await createEvent('taken', 'The original');
      await expect(createEvent('taken', 'dup')).rejects.toBeInstanceOf(DuplicateNodeIdError);
      await expect(createArc('taken')).rejects.toMatchObject({
        existingLabel: 'Event',
        code: 'Neo.ClientError.Schema.ConstraintValidationFailed',
      });
      await expect(store.createNode(['Arc'], { id: 'taken' })).rejects.toBeInstanceOf(DuplicateNodeIdError);
      expect((await store.getNode('taken'))?.properties.description).toBe('The original');
      expect(await store.getNodesByLabel('Arc')).toEqual([]);
      expect(onDisk().nodes.taken.properties.description).toBe('The original');
    });
  });

  describe('backups', () => {
    beforeEach(() => {
      // The store reads the configuration when it is made.
      process.env.LOCAL_BACKUP_ENABLED = 'true';
      process.env.LOCAL_DATA_DIR = dir;
      store = new LocalGraphStore({ dataFile });
    });

    afterEach(() => {
      delete process.env.LOCAL_BACKUP_ENABLED;
    });

    it('are named after the graph and hold what the store holds now', async () => {
      await createEvent('e1');
      await deferLiveStoreSaves(async () => {
        await createEvent('e2');
        // Not saved yet: the backup saves first.
        await store.createBackup();
      });
      const backups = fs.readdirSync(path.join(dir, 'backups'));
      expect(backups).toHaveLength(1);
      expect(backups[0]).toMatch(/^graph-1_backup_.*\.json$/);
      const backedUp = JSON.parse(fs.readFileSync(path.join(dir, 'backups', backups[0]), 'utf8'));
      expect(Object.keys(backedUp.nodes).sort()).toEqual(['e1', 'e2']);
    });

    it('keep the last ten of the store by their names on disk, a backup no list names included (review 1)', async () => {
      fs.mkdirSync(path.join(dir, 'backups'));
      // A backup a kill left out of the list, and another graph's, which is not this store's to prune.
      const orphan = path.join(dir, 'backups', 'graph-1_backup_2000-01-01T00-00-00-000Z.json');
      const foreign = path.join(dir, 'backups', 'graph-9_backup_2000-01-01T00-00-00-000Z.json');
      fs.writeFileSync(orphan, '{}');
      fs.writeFileSync(foreign, '{}');
      for (let i = 0; i < 10; i++) {
        await createEvent(`e${i}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
        await store.createBackup();
      }
      const ours = fs.readdirSync(path.join(dir, 'backups')).filter((name) => name.startsWith('graph-1_backup_'));
      expect(ours).toHaveLength(10);
      expect(fs.existsSync(orphan)).toBe(false);
      expect(fs.existsSync(foreign)).toBe(true);
    });

    it('are not taken again of a store that has not changed', async () => {
      await createEvent('e1');
      await store.createBackup();
      await store.createBackup();
      expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
      await createEvent('e2');
      await new Promise((resolve) => setTimeout(resolve, 2));
      await store.createBackup();
      expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(2);
    });

    it('of two graphs never share a name', async () => {
      const other = new LocalGraphStore({ dataFile: path.join(dir, 'graph-2.json') });
      await other.load();
      await createEvent('e1');
      await other.createNode(['Event'], { id: 'x' });
      await Promise.all([store.createBackup(), other.createBackup()]);
      const backups = fs.readdirSync(path.join(dir, 'backups')).sort();
      expect(backups.map((name) => name.split('_backup_')[0])).toEqual(['graph-1', 'graph-2']);
      await other.shutdown();
    });
  });
});
