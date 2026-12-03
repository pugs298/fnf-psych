/*  PsychWeb Mod Layer
 *  ------------------------------------------------------------------
 *  Page-side half of the mod support for the web build of Psych Engine.
 *
 *  - Stores mods in IndexedDB (persistent, survives reloads)
 *  - Imports mods from .zip files, whole folders, drag & drop, URLs
 *    and from a `mods/index.json` next to the game (server-side mods)
 *  - Exposes a synchronous lookup API (window.__ModLayer) that the
 *    patched engine uses (Paths, Mods, WeekData, FileSystem ...)
 *  - Provides the Mods menu (also opened from the in-game main menu)
 */
(function () {
  'use strict';

  var DB_NAME = 'psychweb-mods';
  var LS_STATE = 'psychweb.modlist.v1';
  var LS_UI = 'psychweb.modui.v1';

  // folders that identify a Psych mod root
  var KNOWN = { achievements: 1, characters: 1, custom_events: 1, custom_notetypes: 1, data: 1, fonts: 1, font: 1,
    images: 1, music: 1, scripts: 1, shaders: 1, songs: 1, sounds: 1, stages: 1, videos: 1, weeks: 1 };
  var TEXT_EXT = { json: 1, txt: 1, xml: 1, lua: 1, hx: 1, hxc: 1, frag: 1, vert: 1, csv: 1, lang: 1, ini: 1, cfg: 1, md: 1, tsv: 1, yaml: 1, yml: 1 };
  var IMG_EXT = { png: 1, jpg: 1, jpeg: 1, gif: 1, bmp: 1, webp: 1 };
  var SND_EXT = { ogg: 'ogg', mp3: 'mp3', wav: 'wav', flac: 'flac', m4a: 'm4a', opus: 'opus', aac: 'aac' };
  var FONT_EXT = { ttf: 1, otf: 1 };
  var SKIP_EXT = { mp4: 1, webm: 1, mov: 1, m4v: 1, ogv: 1 };
  var JUNK = /(^|\/)(__MACOSX|\.git|\.svn)(\/|$)|(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i;
  var LIST_FILES = ['data/characterList.txt', 'data/stageList.txt', 'images/noteSkins/list.txt', 'images/noteSplashes/list.txt'];

  function extOf(p) { var m = /\.([^./]+)$/.exec(p); return m ? m[1].toLowerCase() : ''; }
  function baseName(p) { return p.replace(/\\/g, '/').split('/').pop(); }
  function stripExt(p) { return p.replace(/\.[^./]+$/, ''); }
  function sanitizeId(n) {
    n = String(n || '').replace(/[\\/:*?"<>|#%]/g, '_').replace(/^\.+/, '').replace(/\s+/g, ' ').trim();
    return n || 'mod';
  }
  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function typeOf(path) {
    var e = extOf(path);
    if (TEXT_EXT[e]) return 'TEXT';
    if (IMG_EXT[e]) return 'IMAGE';
    if (SND_EXT[e]) return 'SOUND';
    if (FONT_EXT[e]) return 'FONT';
    if (SKIP_EXT[e]) return 'VIDEO';
    return 'BINARY';
  }
  function lsGet(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }

  /* ---------------------------------------------------------------- *
   *  Storage (IndexedDB with in-memory fallback)
   * ---------------------------------------------------------------- */
  function reqP(r) { return new Promise(function (res, rej) { r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; }); }
  function txP(t) { return new Promise(function (res, rej) { t.oncomplete = res; t.onerror = function () { rej(t.error); }; t.onabort = function () { rej(t.error || new Error('Transaction aborted')); }; }); }

  var Store = {
    db: null, mem: null,
    open: function () {
      var self = this;
      return new Promise(function (resolve) {
        function fallback() { self.mem = { meta: new Map(), files: new Map() }; resolve(); }
        try {
          if (!window.indexedDB) return fallback();
          var r = indexedDB.open(DB_NAME, 1);
          r.onupgradeneeded = function () {
            var db = r.result;
            db.createObjectStore('meta', { keyPath: 'id' });
            db.createObjectStore('files', { keyPath: 'k' }).createIndex('mod', 'mod');
          };
          r.onsuccess = function () { self.db = r.result; resolve(); };
          r.onerror = fallback; r.onblocked = fallback;
        } catch (e) { fallback(); }
      });
    },
    listMeta: function () {
      if (this.mem) return Promise.resolve(Array.from(this.mem.meta.values()));
      return reqP(this.db.transaction('meta').objectStore('meta').getAll());
    },
    putMeta: function (m) {
      if (this.mem) { this.mem.meta.set(m.id, m); return Promise.resolve(); }
      var t = this.db.transaction('meta', 'readwrite'); t.objectStore('meta').put(m); return txP(t);
    },
    putFiles: function (modId, recs) { // recs: [{path, blob}]
      if (this.mem) { var m = this.mem.files.get(modId) || new Map(); recs.forEach(function (r) { m.set(r.path, r); }); this.mem.files.set(modId, m); return Promise.resolve(); }
      var t = this.db.transaction('files', 'readwrite'), s = t.objectStore('files');
      recs.forEach(function (r) { s.put({ k: modId + '\u0000' + r.path, mod: modId, path: r.path, blob: r.blob }); });
      return txP(t);
    },
    getFiles: function (modId) {
      if (this.mem) return Promise.resolve(Array.from((this.mem.files.get(modId) || new Map()).values()));
      return reqP(this.db.transaction('files').objectStore('files').index('mod').getAll(IDBKeyRange.only(modId)));
    },
    getFile: function (modId, path) {
      if (this.mem) { var m = this.mem.files.get(modId); return Promise.resolve(m && m.get(path) || null); }
      return reqP(this.db.transaction('files').objectStore('files').get(modId + '\u0000' + path)).then(function (r) { return r || null; });
    },
    deleteMod: function (modId) {
      if (this.mem) { this.mem.meta.delete(modId); this.mem.files.delete(modId); return Promise.resolve(); }
      var t = this.db.transaction(['meta', 'files'], 'readwrite');
      t.objectStore('meta').delete(modId);
      var idx = t.objectStore('files').index('mod');
      idx.openKeyCursor(IDBKeyRange.only(modId)).onsuccess = function (e) {
        var c = e.target.result; if (c) { t.objectStore('files').delete(c.primaryKey); c.continue(); }
      };
      return txP(t);
    }
  };

  /* ---------------------------------------------------------------- *
   *  ZIP reading (no dependencies; uses DecompressionStream)
   * ---------------------------------------------------------------- */
  async function readZip(file) {
    var size = file.size;
    var tailLen = Math.min(size, 65557);
    var tail = new DataView(await file.slice(size - tailLen, size).arrayBuffer());
    var eocd = -1;
    for (var i = tail.byteLength - 22; i >= 0; i--) { if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) throw new Error('"' + file.name + '" is not a valid .zip file');
    var total = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
    if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) throw new Error('ZIP64 archives are not supported - please re-zip the mod');
    var cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
    var dec = new TextDecoder('utf-8');
    var out = [], p = 0;
    while (p + 46 <= cd.byteLength && cd.getUint32(p, true) === 0x02014b50) {
      var flags = cd.getUint16(p + 8, true), method = cd.getUint16(p + 10, true);
      var csize = cd.getUint32(p + 20, true), usize = cd.getUint32(p + 24, true);
      var nlen = cd.getUint16(p + 28, true), elen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
      var lho = cd.getUint32(p + 42, true);
      var name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen));
      p += 46 + nlen + elen + clen;
      if (/\/$/.test(name) || (flags & 1)) continue;   // directory / encrypted
      out.push({ name: name, method: method, csize: csize, usize: usize, lho: lho });
    }
    return out.map(function (e) {
      return {
        path: e.name, size: e.usize,
        get: async function () {
          var lh = new DataView(await file.slice(e.lho, e.lho + 30).arrayBuffer());
          var start = e.lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
          var data = file.slice(start, start + e.csize);
          if (e.method === 0) return data;
          if (e.method !== 8) throw new Error('Unsupported zip compression method ' + e.method + ' in ' + e.name);
          if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unzip files (needs DecompressionStream)');
          return await new Response(data.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
        }
      };
    });
  }

  /* ---------------------------------------------------------------- *
   *  Grouping raw file lists into mods
   * ---------------------------------------------------------------- */
  function groupMods(entries, defaultName) {
    var clean = [];
    entries.forEach(function (e) {
      var p = e.path.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
      if (!p || JUNK.test(p)) return;
      clean.push({ path: p, parts: p.split('/'), size: e.size, get: e.get });
    });
    var groups = new Map();
    clean.forEach(function (e) {
      var root = -1;
      for (var i = 0; i < e.parts.length; i++) {
        var seg = e.parts[i].toLowerCase();
        var isLast = i === e.parts.length - 1;
        if ((!isLast && KNOWN[seg]) || (isLast && (seg === 'pack.json' || seg === 'pack.png'))) { root = i; break; }
      }
      if (root < 0) return;
      var prefix = e.parts.slice(0, root);
      var key = prefix.join('/');
      var g = groups.get(key);
      if (!g) { g = { prefix: prefix, entries: [] }; groups.set(key, g); }
      g.entries.push({ rel: e.parts.slice(root).join('/'), size: e.size, get: e.get });
    });
    var mods = [];
    groups.forEach(function (g) {
      var name = g.prefix.length ? g.prefix[g.prefix.length - 1] : defaultName;
      if (/^mods$/i.test(name)) name = defaultName;
      mods.push({ id: sanitizeId(name), entries: g.entries });
    });
    // merge groups that ended up with the same id
    var merged = new Map();
    mods.forEach(function (m) {
      var x = merged.get(m.id);
      if (x) x.entries = x.entries.concat(m.entries); else merged.set(m.id, m);
    });
    return Array.from(merged.values());
  }

  /* ---------------------------------------------------------------- *
   *  Import pipeline
   * ---------------------------------------------------------------- */
  var ui = null; // set later
  function status(msg, frac) { if (ui) ui.setBusy(msg, frac); }

  async function installMod(mod, extra) {
    var id = mod.id;
    status('Installing "' + id + '" ...', 0);
    await Store.deleteMod(id);
    var total = mod.entries.reduce(function (a, e) { return a + (e.size || 0); }, 0) || 1;
    var done = 0, batch = [], batchBytes = 0, count = 0, bytes = 0, scripts = 0;
    var packText = null, hasIcon = false;
    async function flush() {
      if (!batch.length) return;
      var b = batch; batch = []; batchBytes = 0;
      await Store.putFiles(id, b);
    }
    for (var i = 0; i < mod.entries.length; i++) {
      var e = mod.entries[i];
      var blob = await e.get();
      var rel = e.rel;
      if (rel.toLowerCase() === 'pack.json') { try { packText = await blob.text(); } catch (x) { /* ignore */ } }
      if (rel.toLowerCase() === 'pack.png') hasIcon = true;
      if (/\.(lua|hx|hxc)$/i.test(rel)) scripts++;
      batch.push({ path: rel, blob: blob });
      batchBytes += blob.size; bytes += blob.size; count++; done += e.size || 0;
      if (batchBytes > 40 * 1048576 || batch.length >= 300) { await flush(); status('Installing "' + id + '" ...', Math.min(1, done / total)); }
    }
    await flush();
    var pack = null;
    if (packText) { try { pack = JSON.parse(packText.replace(/^\uFEFF/, '')); } catch (x) { pack = null; } }
    var meta = Object.assign({ id: id, fileCount: count, bytes: bytes, added: Date.now(), scripts: scripts, hasIcon: hasIcon, pack: pack, source: 'user' }, extra || {});
    await Store.putMeta(meta);
    return meta;
  }

  async function importEntries(entries, defaultName, extra) {
    var mods = groupMods(entries, sanitizeId(defaultName));
    if (!mods.length) throw new Error('No Psych Engine mod found in "' + defaultName + '" (expected folders like weeks/, songs/, images/, characters/ ...)');
    var metas = [];
    for (var i = 0; i < mods.length; i++) metas.push(await installMod(mods[i], extra));
    return metas;
  }

  async function importZip(file, extra) {
    var entries = await readZip(file);
    return importEntries(entries, stripExt(file.name), extra);
  }

  // `files` = FileList / array of File objects, optionally with webkitRelativePath (folder pick)
  async function importFileList(files) {
    files = Array.from(files);
    var added = [], loose = [], errors = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var rel = f.webkitRelativePath || f._relPath || '';
      try {
        if (!rel && /\.zip$/i.test(f.name)) added = added.concat(await importZip(f, { source: 'user' }));
        else if (rel) loose.push({ path: rel, size: f.size, get: (function (ff) { return async function () { return ff; }; })(f) });
        else if (/\.(7z|rar|tar|gz)$/i.test(f.name)) errors.push('"' + f.name + '": only .zip archives are supported (re-pack as .zip)');
        else errors.push('"' + f.name + '" is not a .zip file or a folder');
      } catch (e) { errors.push(e.message || String(e)); }
    }
    if (loose.length) {
      var topNames = {};
      loose.forEach(function (l) { topNames[l.path.split('/')[0]] = 1; });
      var dflt = Object.keys(topNames)[0] || 'mod';
      try { added = added.concat(await importEntries(loose, dflt, { source: 'user' })); } catch (e) { errors.push(e.message || String(e)); }
    }
    return { added: added, errors: errors };
  }

  // Drag & drop of folders (webkitGetAsEntry)
  function readEntry(entry, path, out) {
    return new Promise(function (resolve) {
      if (entry.isFile) {
        entry.file(function (f) { f._relPath = path + entry.name; out.push(f); resolve(); }, function () { resolve(); });
      } else if (entry.isDirectory) {
        var reader = entry.createReader(), all = [];
        (function more() {
          reader.readEntries(function (ents) {
            if (!ents.length) {
              Promise.all(all.map(function (c) { return readEntry(c, path + entry.name + '/', out); })).then(resolve);
            } else { all = all.concat(Array.from(ents)); more(); }
          }, function () { resolve(); });
        })();
      } else resolve();
    });
  }
  async function filesFromDrop(dt) {
    var out = [];
    var items = dt.items ? Array.from(dt.items) : [];
    var entries = items.map(function (it) { return it.webkitGetAsEntry ? it.webkitGetAsEntry() : null; });
    if (entries.length && entries.every(Boolean)) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].isFile) await readEntry(entries[i], '', out);
        else await readEntry(entries[i], '', out);
      }
      // top-level plain files (zips) must not carry a path
      out.forEach(function (f) { if (f._relPath && f._relPath.indexOf('/') < 0) f._relPath = ''; });
      return out;
    }
    return Array.from(dt.files || []);
  }

  async function importUrl(url) {
    status('Downloading ' + url + ' ...', 0);
    var r = await fetch(url);
    if (!r.ok) throw new Error('Download failed (' + r.status + ')');
    var blob = await r.blob();
    var name = decodeURIComponent(baseName(new URL(url, location.href).pathname)) || 'mod.zip';
    var f = new File([blob], name, { type: 'application/zip' });
    return importZip(f, { source: 'user' });
  }

  /* ---------------------------------------------------------------- *
   *  Server-side mods:  mods/index.json
   *    ["MyMod.zip", {"zip":"Other.zip","version":2}, {"mod":"Folder","files":["weeks/a.json", ...]}]
   * ---------------------------------------------------------------- */
  async function syncServerMods() {
    var idx;
    try {
      var r = await fetch('mods/index.json', { cache: 'no-store' });
      if (!r.ok) return;
      idx = await r.json();
    } catch (e) { return; }
    if (idx && !Array.isArray(idx)) idx = idx.mods;
    if (!Array.isArray(idx)) return;
    var metas = await Store.listMeta();
    var keep = new Set();
    for (var i = 0; i < idx.length; i++) {
      var ent = idx[i];
      if (typeof ent === 'string') ent = { zip: ent };
      try {
        if (ent.zip) {
          var url = /^(https?:)?\/\//.test(ent.zip) ? ent.zip : 'mods/' + ent.zip;
          var sig = 'zip:' + url + ':' + (ent.version || '');
          try { var h = await fetch(url, { method: 'HEAD' }); sig += ':' + (h.headers.get('etag') || '') + ':' + (h.headers.get('content-length') || '') + ':' + (h.headers.get('last-modified') || ''); } catch (e) { /* ignore */ }
          var have = metas.filter(function (m) { return m.source === 'server' && m.from === url; });
          if (have.length && have.every(function (m) { return m.sig === sig; })) { have.forEach(function (m) { keep.add(m.id); }); continue; }
          status('Downloading mod ' + baseName(url) + ' ...', 0);
          var resp = await fetch(url);
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          var f = new File([await resp.blob()], baseName(url), { type: 'application/zip' });
          var got = await importZip(f, { source: 'server', sig: sig, from: url });
          got.forEach(function (m) { keep.add(m.id); });
        } else if (ent.mod && Array.isArray(ent.files)) {
          var id = sanitizeId(ent.mod);
          var sig2 = 'dir:' + id + ':' + (ent.version || '') + ':' + ent.files.length;
          var have2 = metas.filter(function (m) { return m.id === id && m.source === 'server'; });
          if (have2.length && have2[0].sig === sig2) { keep.add(id); continue; }
          var files = ent.files, ents = [], done = 0;
          for (var j = 0; j < files.length; j++) {
            (function (rel) {
              ents.push({ path: id + '/' + rel, size: 0, get: async function () {
                var rr = await fetch('mods/' + encodeURI(ent.mod) + '/' + rel.split('/').map(encodeURIComponent).join('/'));
                if (!rr.ok) throw new Error('HTTP ' + rr.status + ' for ' + rel);
                status('Downloading mod ' + ent.mod + ' (' + (++done) + '/' + files.length + ')', done / files.length);
                return rr.blob();
              } });
            })(files[j]);
          }
          var got2 = await importEntries(ents, id, { source: 'server', sig: sig2 });
          got2.forEach(function (m) { keep.add(m.id); });
        }
      } catch (e) { console.warn('[ModLayer] server mod failed:', ent, e); }
    }
    // remove server mods that are no longer listed
    for (var k = 0; k < metas.length; k++) {
      if (metas[k].source === 'server' && !keep.has(metas[k].id)) await Store.deleteMod(metas[k].id);
    }
  }

  /* ---------------------------------------------------------------- *
   *  Mod list state (order + enabled flags)
   * ---------------------------------------------------------------- */
  var state = { order: [], enabled: {} };
  function loadState() { var s = lsGet(LS_STATE); if (s && Array.isArray(s.order)) state = { order: s.order, enabled: s.enabled || {} }; }
  function saveState() { lsSet(LS_STATE, state); }
  function reconcile(metas) {
    var ids = metas.map(function (m) { return m.id; });
    var set = new Set(ids);
    var ord = state.order.filter(function (id) { return set.has(id); });
    var have = new Set(ord);
    ids.forEach(function (id) { if (!have.has(id)) { ord.unshift(id); state.enabled[id] = true; } }); // new mods go on top
    state.order = ord;
    Object.keys(state.enabled).forEach(function (id) { if (!set.has(id)) delete state.enabled[id]; });
    saveState();
  }

  /* ---------------------------------------------------------------- *
   *  Public ML object + index build
   * ---------------------------------------------------------------- */
  var ML = window.__ModLayer = {
    ready: false, hasFiles: false,
    metas: [], enabled: [], disabledIds: [], allIds: [], globalMods: [], packs: {},
    files: [], byLower: new Map(), children: new Map(), blobFormat: new Map(), listExtras: {},
    pending: false
  };

  ML.find = function (mod, key) {
    if (!mod) return null;
    key = String(key).replace(/\\/g, '/').replace(/^\/+/, '');
    var k = (mod + '/' + key).toLowerCase();
    var r = ML.byLower.get(k);
    if (!r) { // Psych 0.7.3 mods ship <song>-normal.json; Psych 1.0 asks for <song>.json for the default difficulty
      var cm = /^(data\/([^/]+)\/)(\2)\.json$/i.exec(key);
      if (cm) r = ML.byLower.get((mod + '/' + cm[1] + cm[3] + '-normal.json').toLowerCase());
    }
    if (!r && /\.mp3$/i.test(key)) {
      var b = k.slice(0, -4);
      r = ML.byLower.get(b + '.ogg') || ML.byLower.get(b + '.wav') || ML.byLower.get(b + '.flac') || ML.byLower.get(b + '.opus');
    }
    return r ? r.id : null;
  };
  ML.listFiles = function (mod, dir) { // direct child file names of mods/<mod>/<dir>
    var a = ML.children.get((mod + '/' + dir).toLowerCase().replace(/\/+$/, ''));
    return a ? a.slice() : [];
  };
  ML.getText = function (mod, rel) {
    var r = ML.byLower.get((mod + '/' + rel).toLowerCase());
    return r && r.text != null ? r.text : null;
  };
  ML.extraLines = function (path) { return ML.listExtras[path] || null; };
  ML.urlOf = function (id) { var r = ML.byId && ML.byId.get(id); return r ? r.url : null; };

  async function buildIndex() {
    var metas = await Store.listMeta();
    reconcile(metas);
    var byId = {}; metas.forEach(function (m) { byId[m.id] = m; });
    ML.metas = state.order.map(function (id) { return byId[id]; }).filter(Boolean);
    ML.allIds = ML.metas.map(function (m) { return m.id; });
    ML.enabled = ML.allIds.filter(function (id) { return state.enabled[id] !== false; });
    ML.disabledIds = ML.allIds.filter(function (id) { return state.enabled[id] === false; });
    ML.packs = {};
    ML.metas.forEach(function (m) { ML.packs[m.id] = m.pack || null; });
    ML.globalMods = ML.enabled.filter(function (id) { var p = ML.packs[id]; return p && p.runsGlobally; });

    ML.files = []; ML.byLower = new Map(); ML.children = new Map(); ML.blobFormat = new Map();
    var textJobs = [];
    for (var i = 0; i < ML.enabled.length; i++) {
      var mod = ML.enabled[i];
      var recs = await Store.getFiles(mod);
      recs.forEach(function (r) {
        var type = typeOf(r.path);
        if (!type) return;
        var blob = r.blob;
        if (type === 'BINARY' && blob.size > 24 * 1048576) return;
        var rec = { id: 'mods/' + mod + '/' + r.path, mod: mod, path: r.path, type: type, size: blob.size, blob: blob, url: null, text: null };
        var lower = (mod + '/' + r.path).toLowerCase();
        var prev = ML.byLower.get(lower);
        ML.byLower.set(lower, rec);
        if (!prev) ML.files.push(rec); else ML.files[ML.files.indexOf(prev)] = rec;
        var slash = r.path.lastIndexOf('/');
        var dirKey = (mod + '/' + (slash < 0 ? '' : r.path.slice(0, slash))).toLowerCase().replace(/\/+$/, '');
        var arr = ML.children.get(dirKey); if (!arr) ML.children.set(dirKey, arr = []);
        arr.push(r.path.slice(slash + 1));
        if (type === 'TEXT') textJobs.push(rec);
      });
    }
    // read text files (parallel batches)
    for (var j = 0; j < textJobs.length; j += 64) {
      await Promise.all(textJobs.slice(j, j + 64).map(function (rec) {
        return rec.blob.text().then(function (t) { rec.text = t.replace(/^\uFEFF/, ''); }, function () { rec.text = ''; });
      }));
    }
    // blob URLs for everything that is not plain text
    ML.files.forEach(function (rec) {
      if (rec.type === 'TEXT') return;
      rec.url = URL.createObjectURL(rec.blob);
      if (rec.type === 'SOUND') ML.blobFormat.set(rec.url, SND_EXT[extOf(rec.path)] || 'ogg');
    });
    // fonts: register as CSS web fonts (lime resolves fonts by CSS family name)
    var fontRecs = ML.files.filter(function (r) { return r.type === 'FONT'; });
    for (var fi = 0; fi < fontRecs.length; fi++) {
      var fr = fontRecs[fi];
      try {
        var fam = 'PWMod' + fi + '_' + fr.path.replace(/[^A-Za-z0-9]/g, '_');
        var face = new FontFace(fam, await fr.blob.arrayBuffer());
        await face.load(); document.fonts.add(face); fr.family = fam;
      } catch (fe) { console.warn('[ModLayer] font failed:', fr.id, fe); fr.family = null; }
    }
    ML.byId = new Map(); ML.files.forEach(function (r) { ML.byId.set(r.id, r); });
    // merged list files (characters / stages / note skins ...)
    ML.listExtras = {};
    function addExtra(path, line) { var a = ML.listExtras[path] || (ML.listExtras[path] = []); if (line && a.indexOf(line) < 0) a.push(line); }
    ML.enabled.forEach(function (mod) {
      LIST_FILES.forEach(function (lp) {
        var t = ML.getText(mod, lp);
        if (t) t.split(/\r?\n/).forEach(function (l) { l = l.trim(); if (l) addExtra(lp, l); });
      });
      ML.listFiles(mod, 'characters').forEach(function (f) { if (/\.json$/i.test(f)) addExtra('data/characterList.txt', f.slice(0, -5)); });
      ML.listFiles(mod, 'stages').forEach(function (f) { if (/\.json$/i.test(f)) addExtra('data/stageList.txt', f.slice(0, -5)); });
    });
    ML.hasFiles = ML.files.length > 0;
    ML.ready = true;
  }

  /* ---------------------------------------------------------------- *
   *  Mods menu (shadow-DOM overlay)
   * ---------------------------------------------------------------- */
  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box;font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif}',
    '.fab{position:fixed;right:10px;top:10px;z-index:2147483000;background:rgba(20,20,28,.55);color:#fff;border:1px solid rgba(255,255,255,.25);border-radius:999px;padding:5px 12px;font-size:12px;cursor:pointer;opacity:.35;transition:opacity .15s}',
    '.fab:hover{opacity:1}.fab.hidden{display:none}',
    '.wrap{position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.72);display:none;align-items:center;justify-content:center}',
    '.wrap.open{display:flex}',
    '.panel{width:min(820px,96vw);max-height:92vh;display:flex;flex-direction:column;background:#17171f;color:#eee;border:1px solid #3a3a52;border-radius:14px;box-shadow:0 20px 70px rgba(0,0,0,.7);overflow:hidden}',
    'header{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid #2b2b3d;background:#1d1d29}',
    'header h1{font-size:18px;margin:0;flex:1;letter-spacing:.5px}',
    'button{background:#2f2f46;color:#fff;border:1px solid #47476a;border-radius:8px;padding:7px 12px;font-size:13px;cursor:pointer}',
    'button:hover{background:#3b3b5a}button.primary{background:#6b4cff;border-color:#8a73ff}button.primary:hover{background:#7d62ff}',
    'button.danger:hover{background:#8f2b3a;border-color:#c0475a}button:disabled{opacity:.4;cursor:default}',
    '.bar{display:flex;flex-wrap:wrap;gap:8px;padding:12px 18px;border-bottom:1px solid #2b2b3d}',
    '.bar input[type=text]{flex:1;min-width:160px;background:#101017;border:1px solid #3a3a52;color:#eee;border-radius:8px;padding:7px 10px;font-size:13px}',
    '.list{overflow:auto;padding:10px 18px;flex:1;min-height:120px}',
    '.empty{padding:34px 10px;text-align:center;color:#9a9ab5;line-height:1.7;font-size:14px}',
    '.mod{display:flex;gap:12px;align-items:center;padding:10px;border:1px solid #2b2b3d;border-radius:10px;margin:8px 0;background:#1c1c27}',
    '.mod.off{opacity:.55}',
    '.icon{width:56px;height:56px;border-radius:8px;background:#101017 center/cover no-repeat;flex:none;border:1px solid #2b2b3d}',
    '.info{flex:1;min-width:0}.name{font-weight:600;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.desc{font-size:12.5px;color:#b9b9d0;margin-top:2px;max-height:34px;overflow:hidden}',
    '.meta{font-size:11.5px;color:#8888a6;margin-top:3px}.warn{color:#ffbf5e}',
    '.ctl{display:flex;gap:6px;align-items:center;flex:none}',
    '.ctl button{padding:5px 9px}',
    '.sw{position:relative;width:44px;height:24px;flex:none}.sw input{opacity:0;width:100%;height:100%;position:absolute;margin:0;cursor:pointer;z-index:1}',
    '.sw span{position:absolute;inset:0;background:#44445c;border-radius:12px;transition:.15s}.sw span:after{content:"";position:absolute;left:3px;top:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:.15s}',
    '.sw input:checked+span{background:#4cc27a}.sw input:checked+span:after{left:23px}',
    'footer{padding:11px 18px;border-top:1px solid #2b2b3d;background:#1d1d29;display:flex;gap:10px;align-items:center;font-size:12px;color:#9a9ab5}',
    'footer .grow{flex:1}.notice{background:#3a2f12;color:#ffd78a;padding:8px 18px;font-size:12.5px;display:none}.notice.show{display:block}',
    '.busy{position:absolute;inset:0;background:rgba(10,10,16,.86);display:none;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:#fff;font-size:15px;text-align:center;padding:20px}',
    '.busy.show{display:flex}.pb{width:min(420px,80%);height:8px;background:#2b2b3d;border-radius:4px;overflow:hidden}.pb i{display:block;height:100%;width:0;background:#6b4cff;transition:width .1s}',
    '.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#222233;color:#fff;border:1px solid #47476a;border-radius:10px;padding:10px 16px;font-size:13px;z-index:2147483002;max-width:90vw;display:none;white-space:pre-line}',
    '.toast.show{display:block}.toast.err{border-color:#c0475a;background:#3a1a22}',
    '.drop{position:fixed;inset:0;z-index:2147483003;background:rgba(107,76,255,.35);border:4px dashed #b7a6ff;color:#fff;display:none;align-items:center;justify-content:center;font-size:26px;font-weight:700;pointer-events:none}',
    '.drop.show{display:flex}'
  ].join('\n');

  function buildUI() {
    var host = document.createElement('div');
    host.id = 'psychweb-mods-ui';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<style>' + CSS + '</style>' +
      '<button class="fab" id="fab" title="Open the Mods menu">MODS</button>' +
      '<div class="wrap" id="wrap"><div class="panel" style="position:relative">' +
      '<header><h1>Mods</h1><button id="close">Close</button></header>' +
      '<div class="notice" id="notice">Changes are ready. <b>Apply &amp; restart</b> reloads the game so the mods are loaded.</div>' +
      '<div class="bar">' +
      '<button class="primary" id="addzip">Add mod (.zip)</button>' +
      '<button id="addfolder">Add folder</button>' +
      '<input type="text" id="url" placeholder="...or paste a link to a .zip">' +
      '<button id="geturl">Download</button>' +
      '</div>' +
      '<div class="list" id="list"></div>' +
      '<footer><span class="grow" id="foot"></span><label><input type="checkbox" id="fabtoggle" checked> show MODS button</label>' +
      '<button class="primary" id="apply" disabled>Apply &amp; restart</button></footer>' +
      '<div class="busy" id="busy"><div id="busymsg">Working...</div><div class="pb"><i id="busybar"></i></div></div>' +
      '</div></div>' +
      '<div class="toast" id="toast"></div>' +
      '<div class="drop" id="drop">Drop mod .zip files or folders here</div>' +
      '<input type="file" id="zipin" accept=".zip,application/zip" multiple hidden>' +
      '<input type="file" id="dirin" webkitdirectory multiple hidden>';
    document.body.appendChild(host);
    var $ = function (id) { return root.getElementById(id); };
    var api = {};
    var dirty = false, toastT = 0, iconUrls = [];

    // keep the game from seeing keystrokes typed into the menu
    ['keydown', 'keyup', 'keypress'].forEach(function (ev) {
      $('wrap').addEventListener(ev, function (e) { e.stopPropagation(); });
    });
    $('wrap').addEventListener('mousedown', function (e) { e.stopPropagation(); });
    $('wrap').addEventListener('click', function (e) { if (e.target === $('wrap')) api.close(); });

    api.toast = function (msg, err) {
      var t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
      clearTimeout(toastT); toastT = setTimeout(function () { t.className = 'toast'; }, err ? 9000 : 4000);
    };
    api.setBusy = function (msg, frac) {
      if (msg == null) { $('busy').className = 'busy'; return; }
      $('busy').className = 'busy show'; $('busymsg').textContent = msg;
      $('busybar').style.width = Math.round((frac || 0) * 100) + '%';
    };
    api.open = function () { $('wrap').className = 'wrap open'; api.render(); };
    api.close = function () {
      $('wrap').className = 'wrap';
      try { window.focus(); var c = document.querySelector('#openfl-content canvas'); if (c) c.focus(); } catch (e) { /* ignore */ }
    };
    function markDirty() { dirty = true; ML.pending = true; $('notice').className = 'notice show'; $('apply').disabled = false; }

    api.render = async function () {
      iconUrls.forEach(function (u) { URL.revokeObjectURL(u); }); iconUrls = [];
      var metas = await Store.listMeta();
      var byId = {}; metas.forEach(function (m) { byId[m.id] = m; });
      var list = state.order.map(function (id) { return byId[id]; }).filter(Boolean);
      var host = $('list'); host.innerHTML = '';
      if (!list.length) {
        host.innerHTML = '<div class="empty">No mods installed yet.<br>Drop a mod <b>.zip</b> (or a mod folder) anywhere on this page,<br>or use <b>Add mod</b> above.</div>';
      }
      var totalBytes = 0;
      for (var i = 0; i < list.length; i++) {
        (function (m, idx) {
          totalBytes += m.bytes || 0;
          var on = state.enabled[m.id] !== false;
          var pack = m.pack || {};
          var el = document.createElement('div'); el.className = 'mod' + (on ? '' : ' off');
          var color = pack.color && pack.color.length >= 3 ? 'rgb(' + pack.color.slice(0, 3).join(',') + ')' : '#2b2b3d';
          el.innerHTML = '<div class="icon" style="border-color:' + color + '"></div><div class="info"><div class="name"></div><div class="desc"></div><div class="meta"></div></div>' +
            '<div class="ctl"><button data-a="up" title="Higher priority">&#9650;</button><button data-a="down" title="Lower priority">&#9660;</button>' +
            '<button data-a="del" class="danger" title="Delete this mod">&#10005;</button>' +
            '<label class="sw"><input type="checkbox"' + (on ? ' checked' : '') + '><span></span></label></div>';
          el.querySelector('.name').textContent = pack.name || m.id;
          el.querySelector('.desc').textContent = pack.description || '';
          var meta = fmtBytes(m.bytes || 0) + ' · ' + (m.fileCount || 0) + ' files' + (pack.runsGlobally ? ' · global' : '') + (m.source === 'server' ? ' · from server' : '');
          var metaEl = el.querySelector('.meta'); metaEl.textContent = meta;
          if (m.scripts) { var w = document.createElement('div'); w.className = 'warn'; w.textContent = m.scripts + ' Lua/HScript script' + (m.scripts > 1 ? 's' : '') + ' (run by the built-in web interpreter - complex ones may not work)'; metaEl.appendChild(w); }
          if (m.hasIcon) Store.getFile(m.id, 'pack.png').then(function (r) { if (r) { var u = URL.createObjectURL(r.blob); iconUrls.push(u); el.querySelector('.icon').style.backgroundImage = 'url(' + u + ')'; } });
          el.querySelector('input').addEventListener('change', function (e) { state.enabled[m.id] = e.target.checked; saveState(); markDirty(); el.className = 'mod' + (e.target.checked ? '' : ' off'); });
          el.querySelector('[data-a=up]').disabled = idx === 0;
          el.querySelector('[data-a=down]').disabled = idx === list.length - 1;
          el.querySelector('[data-a=up]').onclick = function () { swap(idx, idx - 1); };
          el.querySelector('[data-a=down]').onclick = function () { swap(idx, idx + 1); };
          el.querySelector('[data-a=del]').onclick = async function () {
            if (!confirm('Delete mod "' + (pack.name || m.id) + '"?')) return;
            await Store.deleteMod(m.id); state.order = state.order.filter(function (x) { return x !== m.id; }); delete state.enabled[m.id]; saveState(); markDirty(); api.render();
          };
          host.appendChild(el);
        })(list[i], i);
      }
      $('foot').textContent = list.length ? list.length + ' mod' + (list.length > 1 ? 's' : '') + ' · ' + fmtBytes(totalBytes) + ' · top of the list = highest priority' : 'Tip: the mod at the top is the one whose menu art/music is used';
    };
    function swap(a, b) {
      var o = state.order; if (b < 0 || b >= o.length) return;
      var t = o[a]; o[a] = o[b]; o[b] = t; saveState(); markDirty(); api.render();
    }

    async function handleResult(res) {
      if (res.added && res.added.length) {
        res.added.forEach(function (m) { if (state.order.indexOf(m.id) < 0) state.order.unshift(m.id); state.enabled[m.id] = true; });
        saveState(); markDirty();
      }
      api.setBusy(null);
      var msg = '';
      if (res.added && res.added.length) msg += 'Installed: ' + res.added.map(function (m) { return (m.pack && m.pack.name) || m.id; }).join(', ') + '\nPress "Apply & restart" to load it.';
      if (res.errors && res.errors.length) msg += (msg ? '\n' : '') + res.errors.join('\n');
      if (msg) api.toast(msg, !!(res.errors && res.errors.length && !(res.added && res.added.length)));
      if ($('wrap').className.indexOf('open') < 0 && res.added && res.added.length) api.open(); else api.render();
    }
    api.importFiles = async function (files) {
      try { api.setBusy('Reading files ...', 0); await handleResult(await importFileList(files)); }
      catch (e) { api.setBusy(null); api.toast(e.message || String(e), true); }
    };

    $('fab').onclick = api.open;
    $('close').onclick = api.close;
    $('addzip').onclick = function () { $('zipin').value = ''; $('zipin').click(); };
    $('addfolder').onclick = function () { $('dirin').value = ''; $('dirin').click(); };
    $('zipin').onchange = function (e) { if (e.target.files.length) api.importFiles(e.target.files); };
    $('dirin').onchange = function (e) { if (e.target.files.length) api.importFiles(e.target.files); };
    $('geturl').onclick = async function () {
      var u = $('url').value.trim(); if (!u) return;
      try { api.setBusy('Downloading ...', 0); var added = await importUrl(u); $('url').value = ''; await handleResult({ added: added, errors: [] }); }
      catch (e) { api.setBusy(null); api.toast((e.message || e) + '\n(Links must allow cross-origin downloads - otherwise download the file and use "Add mod")', true); }
    };
    $('apply').onclick = function () { location.reload(); };
    var ui0 = lsGet(LS_UI) || {};
    $('fabtoggle').checked = ui0.fab !== false;
    $('fab').className = 'fab' + (ui0.fab === false ? ' hidden' : '');
    $('fabtoggle').onchange = function (e) { lsSet(LS_UI, { fab: e.target.checked }); $('fab').className = 'fab' + (e.target.checked ? '' : ' hidden'); };

    // global drag & drop
    var dragDepth = 0;
    function hasFiles(e) { return e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0; }
    window.addEventListener('dragenter', function (e) { if (hasFiles(e)) { dragDepth++; $('drop').className = 'drop show'; e.preventDefault(); } });
    window.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('dragleave', function (e) { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('drop').className = 'drop'; } });
    window.addEventListener('drop', async function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault(); dragDepth = 0; $('drop').className = 'drop';
      try { api.open(); api.setBusy('Reading files ...', 0); var files = await filesFromDrop(e.dataTransfer); await handleResult(await importFileList(files)); }
      catch (err) { api.setBusy(null); api.toast(err.message || String(err), true); }
    });
    return api;
  }

  ML.openUI = function () { if (ui) ui.open(); };
  ML.closeUI = function () { if (ui) ui.close(); };
  ML.importFiles = function (f) { return ui ? ui.importFiles(f) : importFileList(f); };

  /* ---------------------------------------------------------------- *
   *  Boot
   * ---------------------------------------------------------------- */
  ML.init = async function () {
    var boot = document.createElement('div');
    boot.style.cssText = 'position:fixed;left:0;right:0;top:45%;text-align:center;color:#fff;font:15px system-ui,sans-serif;z-index:5;pointer-events:none';
    document.body.appendChild(boot);
    var origBusy = null;
    try {
      ui = buildUI();
      origBusy = ui.setBusy;
      ui.setBusy = function (msg, frac) { boot.textContent = msg ? msg + (frac ? ' ' + Math.round(frac * 100) + '%' : '') : ''; };
      await Store.open();
      loadState();
      boot.textContent = 'Loading mods ...';
      await syncServerMods();
      var q = new URLSearchParams(location.search).getAll('mod');   // ?mod=https://.../mod.zip
      for (var i = 0; i < q.length; i++) { try { var got = await importUrl(q[i]); got.forEach(function (m) { if (state.order.indexOf(m.id) < 0) state.order.unshift(m.id); state.enabled[m.id] = true; }); saveState(); } catch (e) { console.warn('[ModLayer] ?mod= failed', e); } }
      boot.textContent = 'Loading mods ...';
      await buildIndex();
      console.log('[ModLayer] ' + ML.enabled.length + ' mod(s) enabled, ' + ML.files.length + ' files');
    } catch (e) {
      console.error('[ModLayer] init failed - starting without mods', e);
      ML.hasFiles = false; ML.files = [];
    } finally {
      boot.remove();
      if (ui && origBusy) { ui.setBusy = origBusy; ui.setBusy(null); }
    }
  };
})();
