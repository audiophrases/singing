/*
 * Watch a folder for new songs and make their karaoke or guitar versions (lab).
 *
 *   const w = new FolderWatcher(dirHandle, { make, onEvent, target });
 *   w.start();
 *
 * make(file, target) resolves the Blobs named by outputNames() and their ext.
 * dirHandle comes from showDirectoryPicker() (File System Access, Chrome and
 * Edge). Results go next to the song: "Sia - Chandelier.mp3" gets
 * "Sia - Chandelier (Karaoke).mp3" and "Sia - Chandelier (Vocals).mp3", or
 * "(No Guitar)" and "(Guitar)" for the guitar target. A song counts as done
 * when both are there (as MP3 or WAV), so nothing is made twice, even after a
 * restart; results are never taken as new songs. A file is only taken once its
 * size has stopped changing (still copying).
 *
 * With choose(songs), nothing starts without asking. songs is every song ready
 * to make, [{ name, isNew, missing }], where missing lists the parts still
 * available. choose resolves { names, target } or just names for the default
 * target. With target 'both', either part or both may be chosen for the batch.
 * It is called when a new song turns up, not for songs already turned
 * down, which wait until scan({ ask: true }) offers them again. If make()
 * rejects with an AbortError (the person pressed Stop), the song and the rest
 * of the batch go back to waiting instead of counting as failed.
 */
export const AUDIO = /\.(mp3|wav|m4a|aac|ogg|oga|flac|opus|webm|mp4)$/i;
const RESULT = /\((karaoke|vocals|instrumental|guitar|no guitar)\)\.[^.]+$/i;

export const FORMATS = ['mp3', 'wav'];

export function outputNames(name, ext = 'wav', target = 'vocals') {
  const base = name.replace(/\.[^.]+$/, '');
  const vocals = { karaoke: `${base} (Karaoke).${ext}`, vocals: `${base} (Vocals).${ext}` };
  const guitar = { noGuitar: `${base} (No Guitar).${ext}`, guitar: `${base} (Guitar).${ext}` };
  if (target === 'both') return { ...vocals, ...guitar };
  return target === 'guitar' ? guitar : vocals;
}

// Done in any format: both results there as MP3, or both as WAV.
async function made(dir, name, target) {
  for (const ext of FORMATS) {
    let all = true;
    for (const result of Object.values(outputNames(name, ext, target))) all = all && await exists(dir, result);
    if (all) return true;
  }
  return false;
}

export const isResult = (name) => RESULT.test(name);
export const isStop = (e) => e?.name === 'AbortError';

async function exists(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

async function writeFile(dir, name, blob) {
  const fh = await dir.getFileHandle(name, { create: true });
  // The browser writes to a temporary file and swaps it in on close, so a
  // half-written result never appears under the real name.
  const w = await fh.createWritable();
  try {
    await w.write(blob);
    await w.close();
  } catch (e) {
    try { await w.abort(); } catch { /* already closed */ }
    throw e;
  }
}

export class FolderWatcher {
  constructor(dir, { make, onEvent = () => {}, interval = 5000, canRun = () => true, target = 'vocals', choose = null } = {}) {
    this.dir = dir;
    this.make = make;
    this.target = target;
    this.onEvent = onEvent;
    this.interval = interval;
    this.canRun = canRun;
    this.choose = choose;
    this.seen = new Map(); // name -> "size|lastModified" at the last scan
    this.failed = new Set(); // "name|size|lastModified" that went wrong: not retried until the file changes
    this.declined = new Set(); // "name|size|lastModified" turned down or stopped: not offered again by itself
    this.waiting = 0; // songs ready but turned down, after the last scan
    this.timer = null;
    this.stopped = false;
    this.busy = false;
    this.current = null;
  }

  // Songs ready to make now (stable since the last scan, results missing).
  async pending() {
    const ready = [];
    const present = new Set();
    const parts = this.target === 'both' ? ['vocals', 'guitar'] : [this.target];
    for await (const entry of this.dir.values()) {
      if (entry.kind !== 'file' || !AUDIO.test(entry.name) || isResult(entry.name)) continue;
      present.add(entry.name);
      const file = await entry.getFile();
      const stamp = `${file.size}|${file.lastModified}`;
      const before = this.seen.get(entry.name);
      this.seen.set(entry.name, stamp);
      const key = `${entry.name}|${stamp}`;
      if (!file.size || before !== stamp || this.failed.has(key)) continue;
      const missing = [];
      for (const part of parts) {
        if (!await made(this.dir, entry.name, part)) missing.push(part);
      }
      if (!missing.length) continue;
      // Songs with one finished pair remain available under Songs waiting.
      if (missing.length < parts.length) this.declined.add(key);
      ready.push({ entry, key, missing, isNew: !this.declined.has(key) });
    }
    for (const name of this.seen.keys()) if (!present.has(name)) this.seen.delete(name);
    return ready.sort((a, b) => a.entry.name.localeCompare(b.entry.name));
  }

  // The songs to make now: all of them, or the ones the person chooses.
  async pick(ready, ask) {
    let target = this.target;
    let chosen;
    if (this.choose) {
      if (!ready.length || (!ask && (!this.canRun() || !ready.some((s) => s.isNew)))) return [];
      const songs = ready.map(({ entry, isNew, missing }) => ({ name: entry.name, isNew, missing }));
      const answer = await this.choose(songs);
      chosen = new Set(Array.isArray(answer) ? answer : answer?.names);
      target = answer?.target || this.target;
    }
    const queue = [];
    for (const song of ready) {
      if ((chosen && !chosen.has(song.entry.name)) || (target !== 'both' && !song.missing.includes(target))) {
        this.declined.add(song.key);
        continue;
      }
      queue.push({ ...song, target: song.missing.length === 1 ? song.missing[0] : target });
    }
    return queue;
  }

  /*
   * One look at the folder; makes the ready songs (all of them, or the chosen
   * ones), one after another. ask: offer every ready song, turned down or not.
   */
  async scan({ ask = false } = {}) {
    if (this.busy) return 0;
    this.busy = true;
    let made = 0;
    try {
      const ready = await this.pending();
      const queue = await this.pick(ready, ask);
      for (const [index, { entry, key, target, missing }] of queue.entries()) {
        if (this.stopped) break;
        while (!this.canRun() && !this.stopped) await new Promise((r) => setTimeout(r, 1000));
        if (this.stopped) break;
        this.current = entry.name;
        this.onEvent({ type: 'start', name: entry.name, index, count: queue.length });
        this.declined.delete(key);
        try {
          const res = await this.make(await entry.getFile(), target);
          const names = outputNames(entry.name, res.ext || 'wav', target);
          for (const [role, name] of Object.entries(names)) await writeFile(this.dir, name, res[role]);
          if (missing.length > 1 && target !== 'both') this.declined.add(key);
          made += 1;
          this.onEvent({ type: 'done', name: entry.name, files: Object.values(names), info: res.info });
        } catch (e) {
          if (isStop(e)) {
            // Stopped: this song and the rest of the batch wait to be offered again.
            const left = queue.slice(index);
            for (const s of left) this.declined.add(s.key);
            this.onEvent({ type: 'stopped', name: entry.name, skipped: left.slice(1).map((s) => s.entry.name) });
            break;
          }
          this.failed.add(key);
          this.onEvent({ type: 'error', name: entry.name, error: e });
        }
      }
      this.waiting = ready.filter((s) => this.declined.has(s.key)).length;
    } catch (e) {
      this.onEvent({ type: 'error', name: '', error: e });
    } finally {
      this.current = null;
      this.busy = false;
    }
    this.onEvent({ type: 'scanned', waiting: this.waiting });
    return made;
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    const tick = () => this.scan();
    this.timer = setInterval(tick, this.interval);
    tick();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = null;
  }
}
