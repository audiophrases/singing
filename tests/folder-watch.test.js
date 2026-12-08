import test from 'node:test';
import assert from 'node:assert/strict';
import { FolderWatcher, outputNames, isResult } from '../js/media/folder-watch.js';

// A folder in memory with the File System Access calls the watcher uses.
function fakeDir() {
  const files = new Map();
  const dirs = new Map();
  const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundError' });
  const fileHandle = (name) => ({
    kind: 'file',
    name,
    async getFile() { const f = files.get(name); return { name, size: f.size, lastModified: f.lastModified, data: f.data }; },
    async createWritable() {
      let data = null;
      return {
        async write(b) { data = b; },
        async close() { files.set(name, { data, size: 1, lastModified: 1 }); },
        async abort() {},
      };
    },
  });
  const dir = {
    kind: 'directory',
    files,
    dirs,
    put(name, size = 100, lastModified = 1) { files.set(name, { data: name, size, lastModified }); },
    async* values() {
      for (const name of files.keys()) yield fileHandle(name);
      for (const [name, d] of dirs) yield d;
    },
    async getFileHandle(name, { create } = {}) {
      if (!files.has(name) && !create) throw notFound();
      return fileHandle(name);
    },
    async getDirectoryHandle(name, { create } = {}) {
      if (!dirs.has(name)) {
        if (!create) throw notFound();
        dirs.set(name, Object.assign(fakeDir(), { name }));
      }
      return dirs.get(name);
    },
  };
  return dir;
}

const fakeMake = (log) => async (file) => {
  log.push(file.name);
  return { karaoke: `inst:${file.data}`, vocals: `voc:${file.data}`, info: {} };
};

test('output names', () => {
  assert.deepEqual(outputNames('Sia - Chandelier.mp3'), { karaoke: 'Sia - Chandelier (Karaoke).wav', vocals: 'Sia - Chandelier (Vocals).wav' });
  assert.ok(isResult('Sia - Chandelier (Karaoke).wav'));
  assert.ok(isResult('Sia - Chandelier (vocals).WAV'));
  assert.ok(!isResult('Sia - Chandelier.mp3'));
  assert.ok(!isResult('Karaoke Night.mp3'));
  const practice = outputNames('Study.mp3', 'wav', 'guitar');
  assert.deepEqual(practice, { noGuitar: 'Study (No Guitar).wav', guitar: 'Study (Guitar).wav' });
  assert.ok(Object.values(practice).every(isResult));
});

test('a new song is made once its size stops changing, then never again', async () => {
  const dir = fakeDir();
  const made = [];
  const w = new FolderWatcher(dir, { make: fakeMake(made) });
  dir.put('song.mp3', 100);
  dir.put('notes.txt', 5);
  assert.equal(await w.scan(), 0); // first sight: maybe still copying
  dir.put('song.mp3', 200); // it grew
  assert.equal(await w.scan(), 0);
  assert.equal(await w.scan(), 1); // stable now
  assert.deepEqual(made, ['song.mp3']);
  // Results sit next to the song, and are not taken as new songs.
  assert.equal(dir.files.get('song (Karaoke).wav').data, 'inst:song.mp3');
  assert.equal(dir.files.get('song (Vocals).wav').data, 'voc:song.mp3');
  assert.equal(await w.scan(), 0);
  assert.equal(await w.scan(), 0);
  assert.deepEqual(made, ['song.mp3']);
  // A new session (new watcher) finds the results and skips the song.
  const again = new FolderWatcher(dir, { make: fakeMake(made) });
  await again.scan();
  assert.equal(await again.scan(), 0);
  assert.deepEqual(made, ['song.mp3']);
});

test('results are saved in the chosen format, and either format counts as done', async () => {
  const dir = fakeDir();
  const made = [];
  const w = new FolderWatcher(dir, { make: async (f) => { made.push(f.name); return { karaoke: 'k', vocals: 'v', ext: 'mp3' }; } });
  dir.put('Sia - Chandelier.mp3');
  dir.put('Old Song.mp3');
  dir.put('Old Song (Karaoke).wav');
  dir.put('Old Song (Vocals).wav');
  await w.scan();
  assert.equal(await w.scan(), 1);
  assert.deepEqual(made, ['Sia - Chandelier.mp3']);
  assert.ok(dir.files.has('Sia - Chandelier (Karaoke).mp3'));
  assert.ok(dir.files.has('Sia - Chandelier (Vocals).mp3'));
  assert.equal(outputNames('a.flac', 'mp3').vocals, 'a (Vocals).mp3');
});

test('the guitar target saves (Guitar) and (No Guitar) and ignores karaoke results', async () => {
  const dir = fakeDir();
  const made = [];
  const w = new FolderWatcher(dir, {
    target: 'guitar',
    make: async (f) => { made.push(f.name); return { noGuitar: `band:${f.data}`, guitar: `gtr:${f.data}`, ext: 'mp3' }; },
  });
  dir.put('Sia - Chandelier.m4a');
  dir.put('Sia - Chandelier (Karaoke).mp3'); // vocal results do not count as done
  dir.put('Sia - Chandelier (Vocals).mp3');
  dir.put('Old Song.m4a');
  dir.put('Old Song (Guitar).wav');
  dir.put('Old Song (No Guitar).wav');
  dir.put('Old Song.m4a.source.json');
  await w.scan();
  assert.equal(await w.scan(), 1);
  assert.deepEqual(made, ['Sia - Chandelier.m4a']);
  assert.equal(dir.files.get('Sia - Chandelier (No Guitar).mp3').data, 'band:Sia - Chandelier.m4a');
  assert.equal(dir.files.get('Sia - Chandelier (Guitar).mp3').data, 'gtr:Sia - Chandelier.m4a');
  assert.ok(!dir.files.has('Sia - Chandelier (Karaoke).wav'));
  assert.equal(await w.scan(), 0);
  // The default (karaoke) watcher still treats the same song as not done.
  const karaoke = new FolderWatcher(dir, { make: fakeMake(made) });
  await karaoke.scan();
  assert.equal(await karaoke.scan(), 1);
  assert.deepEqual(made, ['Sia - Chandelier.m4a', 'Old Song.m4a']);
});

test('a failed song is not retried until the file changes', async () => {
  const dir = fakeDir();
  let calls = 0;
  const events = [];
  const w = new FolderWatcher(dir, {
    make: async () => { calls += 1; throw new Error('bad file'); },
    onEvent: (e) => { if (e.type !== 'scanned') events.push(e.type); },
  });
  dir.put('broken.wav');
  await w.scan();
  await w.scan();
  await w.scan();
  assert.equal(calls, 1);
  assert.deepEqual(events, ['start', 'error']);
  dir.put('broken.wav', 100, 2); // replaced
  await w.scan();
  await w.scan();
  assert.equal(calls, 2);
});

test('waits while another karaoke job runs', async () => {
  const dir = fakeDir();
  const made = [];
  let free = false;
  const w = new FolderWatcher(dir, { make: fakeMake(made), canRun: () => free });
  dir.put('a.mp3');
  await w.scan();
  const p = w.scan();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(made, []);
  free = true;
  assert.equal(await p, 1);
});

test('with choose, nothing starts until the person picks songs', async () => {
  const dir = fakeDir();
  const made = [];
  const asked = [];
  let answer = ['b.mp3'];
  const w = new FolderWatcher(dir, { make: fakeMake(made), choose: async (songs) => { asked.push(songs); return answer; } });
  dir.put('a.mp3');
  dir.put('b.mp3');
  await w.scan(); // first sight: maybe still copying, so no question yet
  assert.equal(asked.length, 0);
  assert.equal(await w.scan(), 1);
  assert.deepEqual(asked[0], [{ name: 'a.mp3', isNew: true, missing: ['vocals'] }, { name: 'b.mp3', isNew: true, missing: ['vocals'] }]);
  assert.deepEqual(made, ['b.mp3']);
  // a.mp3 was turned down: it waits, and is not asked about again by itself.
  assert.equal(w.waiting, 1);
  assert.equal(await w.scan(), 0);
  assert.equal(asked.length, 1);
  // A new song asks again, with the waiting one offered as not new.
  dir.put('c.mp3');
  await w.scan();
  answer = [];
  assert.equal(await w.scan(), 0);
  assert.deepEqual(asked[1], [{ name: 'a.mp3', isNew: false, missing: ['vocals'] }, { name: 'c.mp3', isNew: true, missing: ['vocals'] }]);
  assert.equal(w.waiting, 2);
  // Songs waiting: offered again on request.
  answer = ['a.mp3', 'c.mp3'];
  assert.equal(await w.scan({ ask: true }), 2);
  assert.deepEqual(asked[2], [{ name: 'a.mp3', isNew: false, missing: ['vocals'] }, { name: 'c.mp3', isNew: false, missing: ['vocals'] }]);
  assert.deepEqual(made, ['b.mp3', 'a.mp3', 'c.mp3']);
  assert.equal(w.waiting, 0);
  // Nothing left: no question, even on request.
  assert.equal(await w.scan({ ask: true }), 0);
  assert.equal(asked.length, 3);
});

test('batch choices make only the selected pairs and leave the other part available on request', async () => {
  const dir = fakeDir();
  dir.put('a.m4a');
  dir.put('b.m4a');
  const jobs = [];
  const offers = [];
  let answer = { names: ['a.m4a'], target: 'guitar' };
  const w = new FolderWatcher(dir, {
    target: 'both',
    choose: (songs) => { offers.push(songs); return answer; },
    make: (file, target) => {
      jobs.push([file.name, target]);
      return { vocals: 'voice', karaoke: 'karaoke', guitar: 'guitar', noGuitar: 'backing', ext: 'mp3' };
    },
  });
  await w.scan();
  assert.equal(await w.scan(), 1);
  assert.equal(dir.files.get('a (Guitar).mp3').data, 'guitar');
  assert.equal(dir.files.has('a (Vocals).mp3'), false);
  assert.equal(w.waiting, 2);
  assert.equal(await w.scan(), 0);
  assert.equal(offers.length, 1);

  answer = { names: ['a.m4a', 'b.m4a'], target: 'both' };
  const originalGuitar = dir.files.get('a (Guitar).mp3');
  assert.equal(await w.scan({ ask: true }), 2);
  assert.deepEqual(offers[1], [
    { name: 'a.m4a', isNew: false, missing: ['vocals'] },
    { name: 'b.m4a', isNew: false, missing: ['vocals', 'guitar'] },
  ]);
  assert.deepEqual(jobs, [['a.m4a', 'guitar'], ['a.m4a', 'vocals'], ['b.m4a', 'both']]);
  assert.equal(dir.files.get('a (Guitar).mp3'), originalGuitar);
  for (const base of ['a', 'b']) {
    for (const [part, data] of [['Vocals', 'voice'], ['Karaoke', 'karaoke'], ['Guitar', 'guitar'], ['No Guitar', 'backing']]) {
      assert.equal(dir.files.get(`${base} (${part}).mp3`).data, data);
    }
  }
  assert.equal(w.waiting, 0);
  assert.equal(await w.scan({ ask: true }), 0);
  assert.equal(offers.length, 2);
});

test('with choose, no question while another job has the graphics card', async () => {
  const dir = fakeDir();
  const made = [];
  let asked = 0;
  let free = false;
  const w = new FolderWatcher(dir, { make: fakeMake(made), canRun: () => free, choose: async (songs) => { asked += 1; return songs.map((s) => s.name); } });
  dir.put('a.mp3');
  await w.scan();
  await w.scan();
  assert.equal(asked, 0);
  free = true;
  assert.equal(await w.scan(), 1);
  assert.equal(asked, 1);
  assert.deepEqual(made, ['a.mp3']);
});

test('Stop ends the batch; the songs wait instead of failing', async () => {
  const dir = fakeDir();
  const made = [];
  const events = [];
  let stopAt = 'b.mp3';
  const w = new FolderWatcher(dir, {
    make: async (file) => {
      if (file.name === stopAt) throw new DOMException('Stopped', 'AbortError');
      made.push(file.name);
      return { karaoke: 'k', vocals: 'v' };
    },
    choose: async (songs) => songs.map((s) => s.name),
    onEvent: (e) => events.push(e),
  });
  for (const name of ['a.mp3', 'b.mp3', 'c.mp3']) dir.put(name);
  await w.scan();
  assert.equal(await w.scan(), 1);
  assert.deepEqual(made, ['a.mp3']); // c.mp3 never started
  const stopped = events.find((e) => e.type === 'stopped');
  assert.deepEqual([stopped.name, stopped.skipped], ['b.mp3', ['c.mp3']]);
  assert.ok(!events.some((e) => e.type === 'error'));
  assert.deepEqual(events.filter((e) => e.type === 'start').map((e) => [e.index, e.count]), [[0, 3], [1, 3]]);
  assert.equal(w.waiting, 2);
  assert.deepEqual(events.at(-1), { type: 'scanned', waiting: 2 });
  // Not asked about again by itself, but offered on request (unlike a failed song).
  assert.equal(await w.scan(), 0);
  stopAt = null;
  assert.equal(await w.scan({ ask: true }), 2);
  assert.deepEqual(made, ['a.mp3', 'b.mp3', 'c.mp3']);
});
