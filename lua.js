/*  PWLua - a compact Lua 5.1 implementation for the browser (Lua -> JS transpiler).
 *  Supports: full 5.1 syntax (no goto), metatables, varargs, closures, string patterns,
 *  string/table/math/os libraries, pcall/error. No coroutines, no io.
 *
 *  Calling convention: a Lua function is a JS function f(argsArray) that returns either a
 *  JS Array (multiple results) or a single non-array value (undefined == nil).
 */
(function (root) {
  'use strict';

  /* ------------------------------------------------------------ values */
  function LuaError(value, traceback) { this.value = value; this.traceback = traceback || ''; }
  LuaError.prototype = Object.create(Error.prototype);
  LuaError.prototype.name = 'LuaError';
  Object.defineProperty(LuaError.prototype, 'message', { get: function () { return typeof this.value === 'string' ? this.value : tostr(this.value); } });

  function LuaTable() { this.hash = new Map(); this.arr = []; this.meta = null; }
  LuaTable.prototype.get = function (k) {
    if (typeof k === 'number') {
      if (k >= 1 && k <= this.arr.length && (k | 0) === k) return this.arr[k - 1];
    } else if (k === undefined) return undefined;
    return this.hash.get(k);
  };
  LuaTable.prototype.set = function (k, v) {
    if (typeof k === 'number') {
      if (k !== k) throw new LuaError('table index is NaN');
      if (Number.isInteger(k) && k >= 1) {
        var n = this.arr.length;
        if (k <= n) {
          this.arr[k - 1] = v;
          if (v === undefined && k === n) { var m = n - 1; while (m > 0 && this.arr[m - 1] === undefined) m--; this.arr.length = m; }
          return;
        }
        if (k === n + 1) {
          if (v === undefined) { this.hash.delete(k); return; }
          this.arr.push(v);
          if (this.hash.size) { var nk = k + 1; while (this.hash.has(nk)) { this.arr.push(this.hash.get(nk)); this.hash.delete(nk); nk++; } this.hash.delete(k); }
          return;
        }
      }
    } else if (k === undefined) throw new LuaError('table index is nil');
    if (v === undefined) this.hash.delete(k); else this.hash.set(k, v);
  };
  LuaTable.prototype.length = function () { return this.arr.length; };
  LuaTable.prototype.keys = function () {
    var out = [], i;
    for (i = 0; i < this.arr.length; i++) if (this.arr[i] !== undefined) out.push(i + 1);
    this.hash.forEach(function (_, k) { out.push(k); });
    return out;
  };
  LuaTable.prototype.next = function (key) {
    var i, n = this.arr.length;
    if (key === undefined) i = 0;
    else if (typeof key === 'number' && Number.isInteger(key) && key >= 1 && key <= n) i = key;
    else i = -1;
    if (i >= 0) {
      for (; i < n; i++) if (this.arr[i] !== undefined) return [i + 1, this.arr[i]];
      var it0 = this.hash.entries().next();
      return it0.done ? undefined : [it0.value[0], it0.value[1]];
    }
    var found = false, res;
    var it = this.hash.entries(), s;
    while (!(s = it.next()).done) { if (found) return [s.value[0], s.value[1]]; if (s.value[0] === key) found = true; }
    return undefined;
  };
  function mk(arr, hashObj) {
    var t = new LuaTable();
    if (arr) for (var i = 0; i < arr.length; i++) t.set(i + 1, arr[i]);
    if (hashObj) for (var k in hashObj) t.set(k, hashObj[k]);
    return t;
  }

  function typeName(v) {
    if (v === undefined || v === null) return 'nil';
    switch (typeof v) {
      case 'boolean': return 'boolean'; case 'number': return 'number'; case 'string': return 'string';
      case 'function': return 'function';
    }
    return v instanceof LuaTable ? 'table' : 'userdata';
  }
  function fmtNum(n) {
    if (n !== n) return n < 0 ? '-nan' : 'nan';
    if (n === Infinity) return 'inf'; if (n === -Infinity) return '-inf';
    if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
    var s = n.toPrecision(14);
    if (s.indexOf('e') >= 0) {
      var m = /^(-?[\d.]+)e([+-])(\d+)$/.exec(s);
      var mant = m[1]; if (mant.indexOf('.') >= 0) mant = mant.replace(/0+$/, '').replace(/\.$/, '');
      return mant + 'e' + m[2] + (m[3].length < 2 ? '0' + m[3] : m[3]);
    }
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }
  function tostr(v) {
    if (v === undefined || v === null) return 'nil';
    switch (typeof v) {
      case 'string': return v; case 'number': return fmtNum(v); case 'boolean': return v ? 'true' : 'false';
      case 'function': return 'function: 0x' + (v.__id || (v.__id = (Math.random() * 0xffffff | 0).toString(16)));
    }
    if (v instanceof LuaTable) {
      if (v.meta) { var h = v.meta.get('__tostring'); if (h !== undefined) return tostr(first(call(h, [v]))); }
      return 'table: 0x' + (v.__id || (v.__id = (Math.random() * 0xffffff | 0).toString(16)));
    }
    return 'userdata: 0x' + (Math.random() * 0xffffff | 0).toString(16);
  }
  function str2num(s) {
    s = s.trim();
    if (s === '') return undefined;
    if (/^[-+]?0[xX][0-9a-fA-F]+$/.test(s)) return parseInt(s, 16);
    if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return parseFloat(s);
    if (/^[-+]?(inf|nan)$/i.test(s)) return undefined;
    return undefined;
  }
  function tonum(v) { return typeof v === 'number' ? v : typeof v === 'string' ? str2num(v) : undefined; }
  function first(r) { return Array.isArray(r) ? r[0] : r; }
  function expand(r) { return Array.isArray(r) ? r : [r]; }
  function truthy(v) { return v !== undefined && v !== false && v !== null; }
  var curChunk = '?', curLine = 0;
  function rterr(msg) { return new LuaError(curChunk + ':' + curLine + ': ' + msg); }

  var stringMeta = null; // set by library setup (the string table)

  function index(o, k) {
    if (o instanceof LuaTable) {
      var v = o.get(k);
      if (v !== undefined || o.meta === null) return v;
      var h = o.meta.get('__index');
      if (h === undefined) return undefined;
      if (typeof h === 'function') return first(h([o, k]));
      return index(h, k);
    }
    if (typeof o === 'string') return stringMeta ? stringMeta.get(k) : undefined;
    throw rterr('attempt to index a ' + typeName(o) + ' value' + (typeof k === 'string' ? " (field '" + k + "')" : ''));
  }
  function setindex(o, k, v) {
    if (o instanceof LuaTable) {
      if (o.meta === null) { o.set(k, v); return; }
      if (o.get(k) !== undefined) { o.set(k, v); return; }
      var h = o.meta.get('__newindex');
      if (h === undefined) { o.set(k, v); return; }
      if (typeof h === 'function') { h([o, k, v]); return; }
      setindex(h, k, v); return;
    }
    throw rterr('attempt to index a ' + typeName(o) + ' value' + (typeof k === 'string' ? " (field '" + k + "')" : ''));
  }
  function call(f, args, name) {
    if (typeof f === 'function') return f(args);
    if (f instanceof LuaTable && f.meta) {
      var h = f.meta.get('__call');
      if (h !== undefined) return call(h, [f].concat(args));
    }
    throw rterr('attempt to call a ' + typeName(f) + ' value' + (name ? " (" + name + ")" : ''));
  }
  function callm(o, name, args) {
    var f = index(o, name);
    if (f === undefined) throw rterr("attempt to call method '" + name + "' (a nil value)");
    return call(f, [o].concat(args));
  }
  function getmeta(o, ev) {
    if (o instanceof LuaTable) return o.meta ? o.meta.get(ev) : undefined;
    if (typeof o === 'string' && stringMeta) return undefined;
    return undefined;
  }
  function arith(ev, a, b, op) {
    var x = tonum(a), y = tonum(b);
    if (x !== undefined && y !== undefined && typeof a !== 'boolean' && typeof b !== 'boolean') return op(x, y);
    var h = getmeta(a, ev); if (h === undefined) h = getmeta(b, ev);
    if (h !== undefined) return first(call(h, [a, b]));
    var bad = (x === undefined) ? a : b;
    throw rterr('attempt to perform arithmetic on a ' + typeName(bad) + ' value');
  }
  var ops = {
    add: function (a, b) { return (typeof a === 'number' && typeof b === 'number') ? a + b : arith('__add', a, b, function (x, y) { return x + y; }); },
    sub: function (a, b) { return (typeof a === 'number' && typeof b === 'number') ? a - b : arith('__sub', a, b, function (x, y) { return x - y; }); },
    mul: function (a, b) { return (typeof a === 'number' && typeof b === 'number') ? a * b : arith('__mul', a, b, function (x, y) { return x * y; }); },
    div: function (a, b) { return (typeof a === 'number' && typeof b === 'number') ? a / b : arith('__div', a, b, function (x, y) { return x / y; }); },
    mod: function (a, b) { return arith('__mod', a, b, function (x, y) { return y === 0 ? NaN : x - Math.floor(x / y) * y; }); },
    pow: function (a, b) { return arith('__pow', a, b, Math.pow); },
    unm: function (a) {
      if (typeof a === 'number') return -a;
      var x = tonum(a); if (x !== undefined) return -x;
      var h = getmeta(a, '__unm'); if (h !== undefined) return first(call(h, [a, a]));
      throw rterr('attempt to perform arithmetic on a ' + typeName(a) + ' value');
    },
    concat: function (a, b) {
      var ta = typeof a, tb = typeof b;
      if ((ta === 'string' || ta === 'number') && (tb === 'string' || tb === 'number')) return (ta === 'number' ? fmtNum(a) : a) + (tb === 'number' ? fmtNum(b) : b);
      var h = getmeta(a, '__concat'); if (h === undefined) h = getmeta(b, '__concat');
      if (h !== undefined) return first(call(h, [a, b]));
      throw rterr('attempt to concatenate a ' + typeName((ta === 'string' || ta === 'number') ? b : a) + ' value');
    },
    len: function (a) {
      if (typeof a === 'string') return a.length;
      if (a instanceof LuaTable) { var h = getmeta(a, '__len'); if (h !== undefined) return first(call(h, [a])); return a.length(); }
      throw rterr('attempt to get length of a ' + typeName(a) + ' value');
    },
    eq: function (a, b) {
      if (a === b) return true;
      if (a instanceof LuaTable && b instanceof LuaTable) { var h = getmeta(a, '__eq'); if (h !== undefined && h === getmeta(b, '__eq')) return truthy(first(call(h, [a, b]))); }
      return false;
    },
    lt: function (a, b) {
      var ta = typeof a, tb = typeof b;
      if (ta === 'number' && tb === 'number') return a < b;
      if (ta === 'string' && tb === 'string') return a < b;
      var h = getmeta(a, '__lt'); if (h === undefined) h = getmeta(b, '__lt');
      if (h !== undefined) return truthy(first(call(h, [a, b])));
      throw rterr('attempt to compare ' + typeName(a) + ' with ' + typeName(b));
    },
    le: function (a, b) {
      var ta = typeof a, tb = typeof b;
      if (ta === 'number' && tb === 'number') return a <= b;
      if (ta === 'string' && tb === 'string') return a <= b;
      var h = getmeta(a, '__le'); if (h === undefined) h = getmeta(b, '__le');
      if (h !== undefined) return truthy(first(call(h, [a, b])));
      h = getmeta(a, '__lt'); if (h === undefined) h = getmeta(b, '__lt');
      if (h !== undefined) return !truthy(first(call(h, [b, a])));
      throw rterr('attempt to compare ' + typeName(a) + ' with ' + typeName(b));
    },
    tn: function (v, what) {
      var n = tonum(v);
      if (n === undefined) throw rterr("'for' " + what + ' must be a number');
      return n;
    }
  };

  /* ------------------------------------------------------------ lexer */
  var KEYWORDS = { 'and': 1, 'break': 1, 'do': 1, 'else': 1, 'elseif': 1, 'end': 1, 'false': 1, 'for': 1, 'function': 1, 'if': 1, 'in': 1,
    'local': 1, 'nil': 1, 'not': 1, 'or': 1, 'repeat': 1, 'return': 1, 'then': 1, 'true': 1, 'until': 1, 'while': 1 };

  function lex(src, chunk) {
    var toks = [], i = 0, n = src.length, line = 1;
    function err(msg) { throw new LuaError(chunk + ':' + line + ': ' + msg); }
    function longBracket(start) { // src[start] == '[' ; returns [level] or -1
      var j = start + 1, lvl = 0;
      while (src[j] === '=') { lvl++; j++; }
      return src[j] === '[' ? lvl : -1;
    }
    function readLong(lvl, startPos) {
      var close = ']' + new Array(lvl + 1).join('=') + ']';
      var s = startPos + lvl + 2;
      if (src[s] === '\r') s++;
      if (src[s] === '\n') { s++; line++; }
      var e = src.indexOf(close, s);
      if (e < 0) err('unfinished long string/comment');
      var body = src.slice(s, e);
      for (var k = 0; k < body.length; k++) if (body[k] === '\n') line++;
      i = e + close.length;
      return body;
    }
    while (i < n) {
      var c = src[i];
      if (c === '\n') { line++; i++; continue; }
      if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
      if (c === '-' && src[i + 1] === '-') {
        i += 2;
        if (src[i] === '[') { var lv = longBracket(i); if (lv >= 0) { readLong(lv, i); continue; } }
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      var tl = line;
      if (/[A-Za-z_]/.test(c)) {
        var j = i + 1; while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
        var w = src.slice(i, j); i = j;
        toks.push(KEYWORDS[w] ? { t: w, line: tl } : { t: 'name', v: w, line: tl });
        continue;
      }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
        var m = /^0[xX][0-9a-fA-F]+|^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(src.slice(i, i + 64));
        if (!m) err('malformed number');
        i += m[0].length;
        toks.push({ t: 'number', v: /^0[xX]/.test(m[0]) ? parseInt(m[0], 16) : parseFloat(m[0]), line: tl });
        continue;
      }
      if (c === '"' || c === "'") {
        var q = c, buf = ''; i++;
        for (;;) {
          if (i >= n) err('unfinished string');
          var d = src[i];
          if (d === q) { i++; break; }
          if (d === '\n') err('unfinished string');
          if (d === '\\') {
            i++; var e = src[i];
            switch (e) {
              case 'n': buf += '\n'; i++; break; case 't': buf += '\t'; i++; break; case 'r': buf += '\r'; i++; break;
              case 'a': buf += '\x07'; i++; break; case 'b': buf += '\b'; i++; break; case 'f': buf += '\f'; i++; break; case 'v': buf += '\v'; i++; break;
              case '\\': buf += '\\'; i++; break; case '"': buf += '"'; i++; break; case "'": buf += "'"; i++; break;
              case '\n': buf += '\n'; line++; i++; break;
              case 'x': buf += String.fromCharCode(parseInt(src.substr(i + 1, 2), 16)); i += 3; break;
              case 'z': i++; while (/\s/.test(src[i] || '')) { if (src[i] === '\n') line++; i++; } break;
              default:
                if (/[0-9]/.test(e)) { var dd = /^\d{1,3}/.exec(src.slice(i, i + 3))[0]; buf += String.fromCharCode(parseInt(dd, 10)); i += dd.length; }
                else { buf += e; i++; }
            }
            continue;
          }
          buf += d; i++;
        }
        toks.push({ t: 'string', v: buf, line: tl });
        continue;
      }
      if (c === '[') { var lb = longBracket(i); if (lb >= 0) { var body = readLong(lb, i); toks.push({ t: 'string', v: body, line: tl }); continue; } }
      var three = src.substr(i, 3), two = src.substr(i, 2);
      if (three === '...') { toks.push({ t: '...', line: tl }); i += 3; continue; }
      if (two === '==' || two === '~=' || two === '<=' || two === '>=' || two === '..') { toks.push({ t: two, line: tl }); i += 2; continue; }
      if ('+-*/%^#<>=(){}[];:,.'.indexOf(c) >= 0) { toks.push({ t: c, line: tl }); i++; continue; }
      err("unexpected symbol near '" + c + "'");
    }
    toks.push({ t: 'eof', line: line });
    return toks;
  }

  /* ------------------------------------------------------------ parser -> JS */
  var BINPRI = { 'or': [1, 1], 'and': [2, 2], '<': [3, 3], '>': [3, 3], '<=': [3, 3], '>=': [3, 3], '~=': [3, 3], '==': [3, 3],
    '..': [5, 4], '+': [6, 6], '-': [6, 6], '*': [7, 7], '/': [7, 7], '%': [7, 7], '^': [10, 9] };
  var UNARY_PRI = 8;

  function Compiler(src, chunk) {
    this.toks = lex(src, chunk); this.p = 0; this.chunk = chunk;
    this.uid = 0; this.fs = null; // function state
  }
  Compiler.prototype.err = function (msg, tok) {
    tok = tok || this.toks[this.p];
    throw new LuaError(this.chunk + ':' + tok.line + ': ' + msg + " near '" + (tok.t === 'eof' ? '<eof>' : (tok.v !== undefined ? tok.v : tok.t)) + "'");
  };
  Compiler.prototype.peek = function () { return this.toks[this.p]; };
  Compiler.prototype.next = function () { return this.toks[this.p++]; };
  Compiler.prototype.check = function (t) { return this.toks[this.p].t === t; };
  Compiler.prototype.accept = function (t) { if (this.toks[this.p].t === t) { this.p++; return true; } return false; };
  Compiler.prototype.expect = function (t) { if (this.toks[this.p].t !== t) this.err("'" + t + "' expected"); return this.toks[this.p++]; };
  Compiler.prototype.expectName = function () { if (this.toks[this.p].t !== 'name') this.err('<name> expected'); return this.toks[this.p++].v; };

  Compiler.prototype.pushFunc = function (isVararg) { this.fs = { parent: this.fs, scopes: [{}], temps: 0, vararg: isVararg }; };
  Compiler.prototype.popFunc = function () { var f = this.fs; this.fs = f.parent; return f; };
  Compiler.prototype.pushScope = function () { this.fs.scopes.push({}); };
  Compiler.prototype.popScope = function () { this.fs.scopes.pop(); };
  Compiler.prototype.declare = function (name) {
    var js = 'L' + (++this.uid) + '_' + name.replace(/[^A-Za-z0-9_]/g, '_');
    this.fs.scopes[this.fs.scopes.length - 1][name] = js; return js;
  };
  Compiler.prototype.resolve = function (name) {
    for (var f = this.fs; f; f = f.parent)
      for (var i = f.scopes.length - 1; i >= 0; i--) if (Object.prototype.hasOwnProperty.call(f.scopes[i], name)) return f.scopes[i][name];
    return null;
  };
  Compiler.prototype.temp = function () { return '$t' + (this.fs.temps++); };

  function jsstr(s) { return JSON.stringify(s).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'); }

  Compiler.prototype.compileChunk = function () {
    this.pushFunc(true);
    var body = this.block();
    if (!this.check('eof')) this.err("'<eof>' expected");
    var f = this.popFunc();
    var temps = ''; for (var i = 0; i < f.temps; i++) temps += (i ? ',' : 'let ') + '$t' + i; if (temps) temps += ';';
    return '(function(va){' + temps + body + 'return [];})';
  };

  Compiler.prototype.blockEnd = function () {
    var t = this.peek().t;
    return t === 'eof' || t === 'end' || t === 'else' || t === 'elseif' || t === 'until';
  };

  Compiler.prototype.block = function () {
    var out = '';
    while (!this.blockEnd()) {
      if (this.check('return')) { out += '$ln(' + this.peek().line + ');' + this.retstat(); break; }
      out += this.statement();
    }
    return out;
  };
  Compiler.prototype.scopedBlock = function () { this.pushScope(); var b = this.block(); this.popScope(); return b; };

  Compiler.prototype.retstat = function () {
    this.expect('return');
    var out;
    if (this.blockEnd() || this.check(';')) out = 'return [];';
    else {
      var list = this.exprlist();
      if (list.length === 1) {
        var e = list[0];
        out = 'return ' + (e.multi ? e.js : e.js) + ';';
      } else out = 'return ' + this.arrayOf(list) + ';';
    }
    this.accept(';');
    return out;
  };

  // build a JS array literal from expr list (last may expand)
  Compiler.prototype.arrayOf = function (list) {
    if (!list.length) return '[]';
    var parts = [];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (i === list.length - 1 && e.multi) parts.push('...$x(' + e.js + ')');
      else parts.push(e.multi ? '$f(' + e.js + ')' : e.js);
    }
    return '[' + parts.join(',') + ']';
  };
  Compiler.prototype.single = function (e) { return e.multi ? '$f(' + e.js + ')' : e.js; };

  Compiler.prototype.statement = function () {
    var t0 = this.peek();
    var body = this.statement0();
    return body && t0.t !== 'function' && t0.t !== 'local' || (body && t0.t === 'local') ? '$ln(' + t0.line + ');' + body : body;
  };
  Compiler.prototype.statement0 = function () {
    var t = this.peek();
    switch (t.t) {
      case ';': this.next(); return '';
      case 'if': return this.ifstat();
      case 'while': {
        this.next(); var c = this.single(this.expr()); this.expect('do');
        var b = this.scopedBlock(); this.expect('end');
        return 'while($t(' + c + ')){' + b + '}';
      }
      case 'do': { this.next(); var db = this.scopedBlock(); this.expect('end'); return '{' + db + '}'; }
      case 'for': return this.forstat();
      case 'repeat': {
        this.next(); this.pushScope();
        var rb = this.block(); this.expect('until');
        var cond = this.single(this.expr()); this.popScope();
        return 'for(;;){' + rb + 'if($t(' + cond + '))break;}';
      }
      case 'function': return this.funcstat();
      case 'local':
        this.next();
        if (this.accept('function')) {
          var name = this.expectName(); var js = this.declare(name);
          var fn = this.funcbody(false, name);
          return 'let ' + js + ';' + js + '=' + fn + ';';
        }
        return this.localstat();
      case 'return': return this.retstat();
      case 'break': this.next(); return 'break;';
      default: return this.exprstat();
    }
  };

  Compiler.prototype.ifstat = function () {
    this.next();
    var out = 'if($t(' + this.single(this.expr()) + ')){';
    this.expect('then'); out += this.scopedBlock() + '}';
    for (;;) {
      if (this.accept('elseif')) {
        out += 'else if($t(' + this.single(this.expr()) + ')){'; this.expect('then'); out += this.scopedBlock() + '}';
      } else if (this.accept('else')) { out += 'else{' + this.scopedBlock() + '}'; this.expect('end'); break; }
      else { this.expect('end'); break; }
    }
    return out;
  };

  Compiler.prototype.forstat = function () {
    this.next();
    var n1 = this.expectName();
    if (this.check('=')) {
      this.next();
      var a = this.single(this.expr()); this.expect(','); var b = this.single(this.expr());
      var c = '1'; if (this.accept(',')) c = this.single(this.expr());
      this.expect('do');
      var id = ++this.uid;
      this.pushScope(); var v = this.declare(n1);
      var body = this.block(); this.expect('end'); this.popScope();
      return 'for(let $i' + id + '=$tn(' + a + ',"initial value"),$e' + id + '=$tn(' + b + ',"limit"),$s' + id + '=$tn(' + c + ',"step");$s' + id + '>0?$i' + id + '<=$e' + id + ':$i' + id + '>=$e' + id + ';$i' + id + '+=$s' + id + '){let ' + v + '=$i' + id + ';' + body + '}';
    }
    var names = [n1];
    while (this.accept(',')) names.push(this.expectName());
    this.expect('in');
    var list = this.exprlist(); this.expect('do');
    var id2 = ++this.uid;
    this.pushScope();
    var vars = names.map(function (nm) { return this.declare(nm); }, this);
    var body2 = this.block(); this.expect('end'); this.popScope();
    var decl = vars.map(function (v, i) { return v + '=$r' + id2 + '[' + i + ']'; }).join(',');
    return '{let $g' + id2 + '=' + this.arrayOf(list) + ',$fn' + id2 + '=$g' + id2 + '[0],$st' + id2 + '=$g' + id2 + '[1],$c' + id2 + '=$g' + id2 + '[2];' +
      'for(;;){let $r' + id2 + '=$x($call($fn' + id2 + ',[$st' + id2 + ',$c' + id2 + ']));let ' + decl + ';if(' + vars[0] + '===undefined)break;$c' + id2 + '=' + vars[0] + ';' + body2 + '}}';
  };

  Compiler.prototype.funcstat = function () {
    this.next();
    var n = this.expectName();
    var target = this.varRef(n), isMethod = false, fullName = n;
    var obj = target;
    while (this.check('.') || this.check(':')) {
      var sep = this.next().t; var key = this.expectName(); fullName += sep + key;
      if (sep === ':') { isMethod = true; obj = { kind: 'index', obj: this.refValue(obj), key: jsstr(key) }; break; }
      obj = { kind: 'index', obj: this.refValue(obj), key: jsstr(key) };
    }
    var fn = this.funcbody(isMethod, fullName);
    return this.assignTo(obj, fn) + ';';
  };

  Compiler.prototype.varRef = function (name) {
    var l = this.resolve(name);
    return l ? { kind: 'local', js: l } : { kind: 'global', name: name };
  };
  Compiler.prototype.refValue = function (r) {
    if (r.kind === 'local') return r.js;
    if (r.kind === 'global') return '$G.get(' + jsstr(r.name) + ')';
    return '$index(' + r.obj + ',' + r.key + ')';
  };
  Compiler.prototype.assignTo = function (r, val) {
    if (r.kind === 'local') return r.js + '=' + val;
    if (r.kind === 'global') return '$G.setg(' + jsstr(r.name) + ',' + val + ')';
    return '$setindex(' + r.obj + ',' + r.key + ',' + val + ')';
  };

  Compiler.prototype.funcbody = function (isMethod, name) {
    this.expect('(');
    var params = [], vararg = false;
    if (isMethod) params.push('self');
    if (!this.check(')')) {
      do {
        if (this.accept('...')) { vararg = true; break; }
        params.push(this.expectName());
      } while (this.accept(','));
    }
    this.expect(')');
    this.pushFunc(vararg);
    var pjs = params.map(function (p) { return this.declare(p); }, this);
    var body = this.block();
    this.expect('end');
    var f = this.popFunc();
    var head = '';
    if (pjs.length) head += 'let ' + pjs.map(function (p, i) { return p + '=$a[' + i + ']'; }).join(',') + ';';
    if (vararg) head += 'let va=$a.slice(' + params.length + ');';
    var temps = ''; for (var i = 0; i < f.temps; i++) temps += (i ? ',' : 'let ') + '$t' + i; if (temps) temps += ';';
    return '(function($a){' + head + temps + body + 'return [];})';
  };

  Compiler.prototype.localstat = function () {
    var names = [this.expectName()];
    while (this.accept(',')) names.push(this.expectName());
    var list = [];
    if (this.accept('=')) list = this.exprlist();
    var js = names.map(function (n) { return this.declare(n); }, this);
    if (list.length === names.length && !(list[list.length - 1].multi && false)) {
      return 'let ' + js.map(function (v, i) { return v + '=' + this.single(list[i]); }, this).join(',') + ';';
    }
    if (!list.length) return 'let ' + js.join(',') + ';';
    var id = ++this.uid;
    var out = 'let $m' + id + '=' + this.arrayOf(list) + ';let ' + js.map(function (v, i) { return v + '=$m' + id + '[' + i + ']'; }).join(',') + ';';
    return out;
  };

  Compiler.prototype.exprstat = function () {
    var e = this.suffixedexp();
    if (this.check('=') || this.check(',')) {
      var targets = [e];
      while (this.accept(',')) targets.push(this.suffixedexp());
      this.expect('=');
      var list = this.exprlist();
      for (var i = 0; i < targets.length; i++) if (!targets[i].ref) this.err('syntax error');
      if (targets.length === 1 && list.length === 1) return this.assignTo(targets[0].ref, this.single(list[0])) + ';';
      var id = ++this.uid;
      var out = '{let $m' + id + '=' + this.arrayOf(list) + ';';
      for (var j = 0; j < targets.length; j++) out += this.assignTo(targets[j].ref, '$m' + id + '[' + j + ']') + ';';
      return out + '}';
    }
    if (!e.isCall) this.err('syntax error');
    return e.js + ';';
  };

  Compiler.prototype.exprlist = function () {
    var l = [this.expr()];
    while (this.accept(',')) l.push(this.expr());
    return l;
  };

  Compiler.prototype.primaryexp = function () {
    var t = this.next();
    if (t.t === 'name') {
      var r = this.varRef(t.v);
      return { js: this.refValue(r), ref: r, name: t.v, desc: (r.kind === 'global' ? "global '" : "local '") + t.v + "'" };
    }
    if (t.t === '(') { var e = this.expr(); this.expect(')'); return { js: '(' + this.single(e) + ')' }; }
    this.p--; this.err('unexpected symbol');
  };

  Compiler.prototype.suffixedexp = function () {
    var e = this.primaryexp();
    for (;;) {
      var t = this.peek().t;
      if (t === '.') {
        this.next(); var k = jsstr(this.expectName());
        var o = e.js; e = { js: '$index(' + o + ',' + k + ')', ref: { kind: 'index', obj: o, key: k }, desc: "field " + k };
      } else if (t === '[') {
        this.next(); var ke = this.single(this.expr()); this.expect(']');
        var o2 = e.js; e = { js: '$index(' + o2 + ',' + ke + ')', ref: { kind: 'index', obj: o2, key: ke } };
      } else if (t === ':') {
        this.next(); var m = jsstr(this.expectName());
        var args = this.callargs();
        e = { js: '$callm(' + e.js + ',' + m + ',' + args + ')', multi: true, isCall: true };
      } else if (t === '(' || t === 'string' || t === '{') {
        var a = this.callargs();
        e = { js: '$call(' + e.js + ',' + a + ',' + jsstr(e.desc || '') + ')', multi: true, isCall: true };
      } else break;
    }
    return e;
  };

  Compiler.prototype.callargs = function () {
    var t = this.peek();
    if (t.t === 'string') { this.next(); return '[' + jsstr(t.v) + ']'; }
    if (t.t === '{') return '[' + this.tablector() + ']';
    this.expect('(');
    if (this.accept(')')) return '[]';
    var list = this.exprlist(); this.expect(')');
    return this.arrayOf(list);
  };

  Compiler.prototype.tablector = function () {
    this.expect('{');
    var items = [], hasKeyed = false;
    var arrParts = [], keyed = [];
    while (!this.check('}')) {
      if (this.check('[')) {
        this.next(); var k = this.single(this.expr()); this.expect(']'); this.expect('=');
        keyed.push('[' + k + ',' + this.single(this.expr()) + ']');
      } else if (this.check('name') && this.toks[this.p + 1].t === '=') {
        var n = this.next().v; this.next();
        keyed.push('[' + jsstr(n) + ',' + this.single(this.expr()) + ']');
      } else {
        arrParts.push(this.expr());
      }
      if (!this.accept(',') && !this.accept(';')) break;
    }
    this.expect('}');
    return '$tbl(' + this.arrayOf(arrParts) + ',[' + keyed.join(',') + '])';
  };

  Compiler.prototype.simpleexp = function () {
    var t = this.peek();
    switch (t.t) {
      case 'number': this.next(); return { js: (t.v < 0 || Object.is(t.v, -0)) ? '(' + t.v + ')' : String(t.v) };
      case 'string': this.next(); return { js: jsstr(t.v) };
      case 'nil': this.next(); return { js: 'undefined' };
      case 'true': this.next(); return { js: 'true' };
      case 'false': this.next(); return { js: 'false' };
      case '...':
        this.next();
        if (!this.fs.vararg) this.err("cannot use '...' outside a vararg function");
        return { js: 'va', multi: true, isVarargs: true };
      case '{': return { js: this.tablector() };
      case 'function': this.next(); return { js: this.funcbody(false, 'anonymous') };
      default: return this.suffixedexp();
    }
  };

  Compiler.prototype.expr = function (limit) {
    limit = limit || 0;
    var left;
    var t = this.peek().t;
    if (t === 'not' || t === '-' || t === '#') {
      this.next();
      var operand = this.single(this.expr(UNARY_PRI));
      if (t === 'not') left = { js: '!$t(' + operand + ')' };
      else if (t === '-') left = { js: '$unm(' + operand + ')' };
      else left = { js: '$len(' + operand + ')' };
    } else left = this.simpleexp();
    for (;;) {
      var op = this.peek().t, pri = BINPRI[op];
      if (!pri || pri[0] <= limit) break;
      this.next();
      var lhs = this.single(left);
      var right = this.single(this.expr(pri[1]));
      var js;
      switch (op) {
        case '+': js = '$add(' + lhs + ',' + right + ')'; break;
        case '-': js = '$sub(' + lhs + ',' + right + ')'; break;
        case '*': js = '$mul(' + lhs + ',' + right + ')'; break;
        case '/': js = '$div(' + lhs + ',' + right + ')'; break;
        case '%': js = '$mod(' + lhs + ',' + right + ')'; break;
        case '^': js = '$pow(' + lhs + ',' + right + ')'; break;
        case '..': js = '$concat(' + lhs + ',' + right + ')'; break;
        case '==': js = '$eq(' + lhs + ',' + right + ')'; break;
        case '~=': js = '!$eq(' + lhs + ',' + right + ')'; break;
        case '<': js = '$lt(' + lhs + ',' + right + ')'; break;
        case '<=': js = '$le(' + lhs + ',' + right + ')'; break;
        case '>': js = '$lt(' + right + ',' + lhs + ')'; break;
        case '>=': js = '$le(' + right + ',' + lhs + ')'; break;
        case 'and': { var T = this.temp(); js = '($t(' + T + '=' + lhs + ')?' + right + ':' + T + ')'; break; }
        case 'or': { var T2 = this.temp(); js = '($t(' + T2 + '=' + lhs + ')?' + T2 + ':' + right + ')'; break; }
      }
      left = { js: js };
    }
    return left;
  };

  /* ------------------------------------------------------------ pattern matching (lstrlib port) */
  var L_ESC = '%', MAXCCALLS = 200;
  function PatState(src, pat) { this.src = src; this.pat = pat; this.level = 0; this.capture = []; this.depth = 0; }
  function classEnd(ms, p) {
    var pat = ms.pat;
    if (p >= pat.length) throw rterr('malformed pattern (ends with \'%\')');
    var c = pat[p++];
    if (c === L_ESC) { if (p >= pat.length) throw rterr("malformed pattern (ends with '%')"); return p + 1; }
    if (c === '[') {
      if (pat[p] === '^') p++;
      do {
        if (p >= pat.length) throw rterr("malformed pattern (missing ']')");
        var cc = pat[p++];
        if (cc === L_ESC) p++;
      } while (pat[p] !== ']' || p >= pat.length && false);
      if (p >= pat.length) throw rterr("malformed pattern (missing ']')");
      return p + 1;
    }
    return p;
  }
  function singleClass(c, cl) {
    var code = c.charCodeAt(0), res;
    switch (cl.toLowerCase()) {
      case 'a': res = /[A-Za-z]/.test(c); break;
      case 'c': res = code < 32 || code === 127; break;
      case 'd': res = code >= 48 && code <= 57; break;
      case 'l': res = code >= 97 && code <= 122; break;
      case 'p': res = /[!-\/:-@\[-`{-~]/.test(c); break;
      case 's': res = /[ \t\n\r\f\v]/.test(c); break;
      case 'u': res = code >= 65 && code <= 90; break;
      case 'w': res = /[A-Za-z0-9]/.test(c); break;
      case 'x': res = /[0-9A-Fa-f]/.test(c); break;
      case 'z': res = code === 0; break;
      default: return cl === c;
    }
    if (cl >= 'A' && cl <= 'Z') res = !res;
    return res;
  }
  function matchClassSet(ms, c, p, ec) { // p at '[' ; ec at ']'
    var pat = ms.pat, sig = true;
    p++;
    if (pat[p] === '^') { sig = false; p++; }
    while (p < ec) {
      if (pat[p] === L_ESC) { p++; if (singleClass(c, pat[p])) return sig; p++; }
      else if (pat[p + 1] === '-' && p + 2 < ec) { if (pat[p] <= c && c <= pat[p + 2]) return sig; p += 3; }
      else { if (pat[p] === c) return sig; p++; }
    }
    return !sig;
  }
  function singleMatch(ms, s, p, ep) {
    if (s >= ms.src.length) return false;
    var c = ms.src[s], pc = ms.pat[p];
    switch (pc) {
      case '.': return true;
      case L_ESC: return singleClass(c, ms.pat[p + 1]);
      case '[': return matchClassSet(ms, c, p, ep - 1);
      default: return pc === c;
    }
  }
  function doMatch(ms, s, p) {
    if (++ms.depth > MAXCCALLS * 20) throw rterr('pattern too complex');
    try {
      var pat = ms.pat;
      for (;;) {
        if (p >= pat.length) return s;
        var pc = pat[p];
        if (pc === '(') {
          if (pat[p + 1] === ')') return startCapture(ms, s, p + 2, -2);
          return startCapture(ms, s, p + 1, -1);
        }
        if (pc === ')') return endCapture(ms, s, p + 1);
        if (pc === '$' && p + 1 === pat.length) return s === ms.src.length ? s : -1;
        if (pc === L_ESC) {
          var nx = pat[p + 1];
          if (nx === 'b') return matchBalance2(ms, s, p + 2);
          if (nx === 'f') {
            p += 2;
            if (pat[p] !== '[') throw rterr("missing '[' after '%f' in pattern");
            var ep0 = classEnd(ms, p);
            var prev = s === 0 ? '\0' : ms.src[s - 1], cur = s < ms.src.length ? ms.src[s] : '\0';
            if (!matchClassSet(ms, prev, p, ep0 - 1) && matchClassSet(ms, cur, p, ep0 - 1)) { p = ep0; continue; }
            return -1;
          }
          if (nx >= '0' && nx <= '9') {
            var l = nx.charCodeAt(0) - 49;
            if (l < 0 || l >= ms.level || ms.capture[l].len === -1) throw rterr('invalid capture index');
            var cap = ms.src.substr(ms.capture[l].init, ms.capture[l].len);
            if (ms.src.substr(s, cap.length) === cap) { s += cap.length; p += 2; continue; }
            return -1;
          }
        }
        var ep = classEnd(ms, p), epc = pat[ep];
        if (epc === '?') {
          if (singleMatch(ms, s, p, ep)) { var r = doMatch(ms, s + 1, ep + 1); if (r !== -1) return r; }
          p = ep + 1; continue;
        }
        if (epc === '+') return singleMatch(ms, s, p, ep) ? maxExpand(ms, s + 1, p, ep) : -1;
        if (epc === '*') return maxExpand(ms, s, p, ep);
        if (epc === '-') return minExpand(ms, s, p, ep);
        if (!singleMatch(ms, s, p, ep)) return -1;
        s++; p = ep;
      }
    } finally { ms.depth--; }
  }
  function maxExpand(ms, s, p, ep) {
    var i = 0;
    while (singleMatch(ms, s + i, p, ep)) i++;
    while (i >= 0) { var r = doMatch(ms, s + i, ep + 1); if (r !== -1) return r; i--; }
    return -1;
  }
  function minExpand(ms, s, p, ep) {
    for (;;) {
      var r = doMatch(ms, s, ep + 1);
      if (r !== -1) return r;
      if (singleMatch(ms, s, p, ep)) s++; else return -1;
    }
  }
  function startCapture(ms, s, p, what) {
    ms.capture[ms.level] = { init: s, len: what };
    ms.level++;
    var r = doMatch(ms, s, p);
    if (r === -1) ms.level--;
    return r;
  }
  function endCapture(ms, s, p) {
    var l = -1;
    for (var i = ms.level - 1; i >= 0; i--) if (ms.capture[i].len === -1) { l = i; break; }
    if (l < 0) throw rterr('invalid pattern capture');
    ms.capture[l].len = s - ms.capture[l].init;
    var r = doMatch(ms, s, p);
    if (r === -1) ms.capture[l].len = -1;
    return r;
  }
  function matchBalance2(ms, s, p) {
    if (p + 1 >= ms.pat.length) throw rterr("missing arguments to '%b'");
    if (s >= ms.src.length || ms.src[s] !== ms.pat[p]) return -1;
    var b = ms.pat[p], e = ms.pat[p + 1], cont = 1, i = s + 1;
    while (i < ms.src.length) {
      var c = ms.src[i];
      if (c === e) { if (--cont === 0) { var r = doMatch(ms, i + 1, p + 2); return r; } }
      else if (c === b) cont++;
      i++;
    }
    return -1;
  }
  function getCapture(ms, i, s, e) {
    if (i >= ms.level) { if (i === 0) return ms.src.slice(s, e); throw rterr('invalid capture index'); }
    var c = ms.capture[i];
    if (c.len === -1) throw rterr('unfinished capture');
    if (c.len === -2) return c.init + 1;
    return ms.src.substr(c.init, c.len);
  }
  function pushCaptures(ms, s, e, wholeIfNone) {
    var n = (ms.level === 0 && wholeIfNone) ? 1 : ms.level, out = [];
    for (var i = 0; i < n; i++) out.push(getCapture(ms, i, s, e));
    return out;
  }
  function strFind(s, pat, init, plain, find) {
    var ls = s.length;
    init = init === undefined ? 1 : Math.floor(init);
    if (init < 0) { init = ls + init + 1; if (init < 1) init = 1; } else if (init === 0) init = 1;
    if (init > ls + 1) return undefined;
    if (find && (plain || !/[\^$*+?.()[\]%-]/.test(pat))) {
      var idx = s.indexOf(pat, init - 1);
      return idx < 0 ? undefined : [idx + 1, idx + pat.length];
    }
    var anchor = pat[0] === '^', p0 = anchor ? 1 : 0, s1 = init - 1;
    do {
      var ms = new PatState(s, pat); ms.level = 0;
      var e = doMatch(ms, s1, p0);
      if (e !== -1) {
        if (find) return [s1 + 1, e].concat(pushCaptures(ms, null, null, false));
        return pushCaptures(ms, s1, e, true);
      }
      s1++;
    } while (s1 <= ls && !anchor);
    return undefined;
  }
  function gsub(s, pat, repl, maxN) {
    var anchor = pat[0] === '^', p0 = anchor ? 1 : 0, src = 0, n = 0, out = '';
    var tr = typeName(repl);
    if (tr !== 'string' && tr !== 'number' && tr !== 'table' && tr !== 'function') throw rterr("bad argument #3 to 'gsub' (string/function/table expected, got " + tr + ')');
    if (tr === 'number') repl = fmtNum(repl);
    maxN = maxN === undefined ? Infinity : maxN;
    while (n < maxN) {
      var ms = new PatState(s, pat);
      var e = doMatch(ms, src, p0);
      if (e !== -1) {
        n++;
        var whole = s.slice(src, e), caps = pushCaptures(ms, src, e, true), val;
        if (typeof repl === 'string') {
          val = repl.replace(/%(.)/g, function (_, c) {
            if (c === '%') return '%';
            if (c === '0') return whole;
            if (c >= '1' && c <= '9') { var ci = +c - 1; if (ci >= caps.length) throw rterr('invalid capture index %' + c + ' in replacement string'); return tostr(caps[ci]); }
            throw rterr("invalid use of '%' in replacement string");
          });
        } else if (tr === 'table') val = index(repl, caps[0]);
        else val = first(call(repl, caps));
        if (val === undefined || val === false) out += whole;
        else if (typeof val === 'string' || typeof val === 'number') out += tostr(val);
        else throw rterr('invalid replacement value (a ' + typeName(val) + ')');
      }
      if (e !== -1 && e > src) src = e;
      else if (src < s.length) out += s[src++];
      else break;
      if (anchor) break;
    }
    if (src < s.length) out += s.slice(src);
    return [out, n];
  }

  /* ------------------------------------------------------------ string.format */
  function sformat(args) {
    var fmt = args[0], ai = 1;
    if (typeof fmt === 'number') fmt = fmtNum(fmt);
    if (typeof fmt !== 'string') throw rterr("bad argument #1 to 'format' (string expected, got " + typeName(fmt) + ')');
    return fmt.replace(/%([-+ #0]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/g, function (m, flags, width, prec, conv) {
      if (conv === '%') return '%';
      var arg = args[ai++], s;
      var left = flags.indexOf('-') >= 0, zero = flags.indexOf('0') >= 0, plus = flags.indexOf('+') >= 0, space = flags.indexOf(' ') >= 0;
      function num() { var n = tonum(arg); if (n === undefined) throw rterr("bad argument #" + ai + " to 'format' (number expected, got " + typeName(arg) + ')'); return n; }
      switch (conv) {
        case 'd': case 'i': { var n = num(); n = n < 0 ? Math.ceil(n) : Math.floor(n); s = String(Math.abs(n)); if (prec !== undefined) s = s.padStart(+prec, '0'); s = (n < 0 ? '-' : plus ? '+' : space ? ' ' : '') + s; break; }
        case 'u': s = String(Math.floor(Math.abs(num()))); break;
        case 'c': s = String.fromCharCode(num()); break;
        case 'x': s = (Math.floor(num()) >>> 0).toString(16); if (flags.indexOf('#') >= 0) s = '0x' + s; break;
        case 'X': s = (Math.floor(num()) >>> 0).toString(16).toUpperCase(); if (flags.indexOf('#') >= 0) s = '0X' + s; break;
        case 'o': s = (Math.floor(num()) >>> 0).toString(8); break;
        case 'e': case 'E': { var ne = num(); s = ne.toExponential(prec === undefined ? 6 : +prec).replace(/e([+-])(\d)$/, 'e$10$2'); if (conv === 'E') s = s.toUpperCase(); if (ne >= 0) s = (plus ? '+' : space ? ' ' : '') + s; break; }
        case 'f': case 'F': { var nf = num(); s = isFinite(nf) ? nf.toFixed(prec === undefined ? 6 : +prec) : fmtNum(nf); if (nf >= 0) s = (plus ? '+' : space ? ' ' : '') + s; break; }
        case 'g': case 'G': {
          var ng = num(), P = prec === undefined ? 6 : (+prec === 0 ? 1 : +prec);
          if (ng === 0) s = '0';
          else {
            var ex = Math.floor(Math.log10(Math.abs(ng)));
            if (ex < -4 || ex >= P) { s = ng.toExponential(P - 1); if (flags.indexOf('#') < 0) s = s.replace(/\.?0+e/, 'e'); s = s.replace(/e([+-])(\d)$/, 'e$10$2'); }
            else { s = ng.toFixed(Math.max(0, P - 1 - ex)); if (flags.indexOf('#') < 0 && s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, ''); }
          }
          if (conv === 'G') s = s.toUpperCase();
          if (ng >= 0) s = (plus ? '+' : space ? ' ' : '') + s;
          break;
        }
        case 'q': s = '"' + tostr(arg).replace(/[\\"\n\r\0]/g, function (c) { return c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\0' ? '\\0' : '\\' + c; }) + '"'; break;
        case 's': s = tostr(arg); if (prec !== undefined) s = s.slice(0, +prec); break;
        default: throw rterr("invalid option '%" + conv + "' to 'format'");
      }
      if (width !== undefined && s.length < +width) {
        if (left) s = s.padEnd(+width, ' ');
        else if (zero && 'diufFeEgGxXo'.indexOf(conv) >= 0) { var sign = /^[-+ ]/.test(s) ? s[0] : ''; s = sign + s.slice(sign.length).padStart(+width - sign.length, '0'); }
        else s = s.padStart(+width, ' ');
      }
      return s;
    });
  }

  /* ------------------------------------------------------------ state + stdlib */
  function newState(opts) {
    opts = opts || {};
    var G = new LuaTable();
    G.setg = function (k, v) { if (this.meta === null) this.set(k, v); else setindex(this, k, v); };
    var origGet = G.get;
    // globals honour __index on _G
    G.get = function (k) {
      var v = origGet.call(this, k);
      if (v !== undefined || this.meta === null) return v;
      var h = this.meta.get('__index');
      if (h === undefined) return undefined;
      if (typeof h === 'function') return first(h([this, k]));
      return index(h, k);
    };
    var Gget = function (k) { return origGet.call(G, k); };

    function def(t, name, fn) { t.set(name, fn); }
    function argn(args, i, fname, def0) {
      var v = args[i];
      if (v === undefined && def0 !== undefined) return def0;
      var n = tonum(v);
      if (n === undefined) throw rterr("bad argument #" + (i + 1) + " to '" + fname + "' (number expected, got " + (v === undefined ? 'no value' : typeName(v)) + ')');
      return n;
    }
    function args_(args, i, fname) {
      var v = args[i];
      if (typeof v === 'string') return v;
      if (typeof v === 'number') return fmtNum(v);
      throw rterr("bad argument #" + (i + 1) + " to '" + fname + "' (string expected, got " + (v === undefined ? 'no value' : typeName(v)) + ')');
    }
    function argt(args, i, fname) {
      if (!(args[i] instanceof LuaTable)) throw rterr("bad argument #" + (i + 1) + " to '" + fname + "' (table expected, got " + (args[i] === undefined ? 'no value' : typeName(args[i])) + ')');
      return args[i];
    }

    G.set('_G', G);
    G.set('_VERSION', 'Lua 5.1');
    G.set('print', function (a) { var s = a.map(tostr).join('\t'); (opts.print || function (x) { console.log(x); })(s); return []; });
    G.set('type', function (a) { return typeName(a[0]); });
    G.set('tostring', function (a) { return tostr(a[0]); });
    G.set('tonumber', function (a) {
      var v = a[0], base = a[1];
      if (base === undefined || base === 10) return tonum(v);
      var s = String(v).trim().toLowerCase(), r = parseInt(s, base);
      return (isNaN(r) || !new RegExp('^[-+]?[0-9a-z]+$').test(s)) ? undefined : r;
    });
    G.set('rawget', function (a) { return argt(a, 0, 'rawget').get(a[1]); });
    G.set('rawset', function (a) { argt(a, 0, 'rawset').set(a[1], a[2]); return a[0]; });
    G.set('rawequal', function (a) { return a[0] === a[1]; });
    G.set('rawlen', function (a) { return a[0] instanceof LuaTable ? a[0].length() : String(a[0]).length; });
    G.set('setmetatable', function (a) {
      var t = argt(a, 0, 'setmetatable');
      if (a[1] !== undefined && !(a[1] instanceof LuaTable)) throw rterr("bad argument #2 to 'setmetatable' (nil or table expected)");
      if (t.meta && t.meta.get('__metatable') !== undefined) throw rterr('cannot change a protected metatable');
      t.meta = a[1] === undefined ? null : a[1]; return t;
    });
    G.set('getmetatable', function (a) {
      var t = a[0], m = null;
      if (t instanceof LuaTable) m = t.meta; else if (typeof t === 'string') m = mkStringMeta();
      if (!m) return undefined;
      var p = m.get('__metatable'); return p !== undefined ? p : m;
    });
    var smeta = null;
    function mkStringMeta() { if (!smeta) { smeta = new LuaTable(); smeta.set('__index', string); } return smeta; }
    G.set('next', function (a) { var r = argt(a, 0, 'next').next(a[1]); return r === undefined ? undefined : r; });
    G.set('pairs', function (a) {
      var t = a[0];
      var mm = t instanceof LuaTable ? getmeta(t, '__pairs') : undefined;
      if (mm !== undefined) return call(mm, [t]);
      argt(a, 0, 'pairs');
      var keys = t.keys(), i = 0;
      return [function () {
        while (i < keys.length) { var k = keys[i++], v = t.get(k); if (v !== undefined) return [k, v]; }
        return undefined;
      }, t, undefined];
    });
    G.set('ipairs', function (a) {
      var t = argt(a, 0, 'ipairs');
      return [function (b) { var i = b[1] + 1, v = index(t, i); return v === undefined ? undefined : [i, v]; }, t, 0];
    });
    G.set('select', function (a) {
      var n = a[0];
      if (n === '#') return a.length - 1;
      n = tonum(n);
      if (n === undefined) throw rterr("bad argument #1 to 'select' (number expected)");
      return n < 0 ? a.slice(Math.max(1, a.length + n)) : a.slice(n);
    });
    G.set('unpack', function (a) {
      var t = argt(a, 0, 'unpack'), i = a[1] === undefined ? 1 : a[1], j = a[2] === undefined ? t.length() : a[2], out = [];
      for (var k = i; k <= j; k++) out.push(index(t, k));
      return out;
    });
    function errToValue(e) {
      if (e instanceof LuaError) return e.value;
      if (e instanceof RangeError) return 'stack overflow';
      return (e && e.message) ? String(e.message) : String(e);
    }
    G.set('error', function (a) {
      var v = a[0], lvl = a[1] === undefined ? 1 : a[1];
      if (typeof v === 'string' && lvl > 0) v = curChunk + ':' + curLine + ': ' + v;
      throw new LuaError(v);
    });
    G.set('assert', function (a) {
      if (!truthy(a[0])) throw new LuaError(a[1] === undefined ? 'assertion failed!' : a[1]);
      return a;
    });
    G.set('pcall', function (a) {
      try { var r = expand(call(a[0], a.slice(1))); return [true].concat(r); }
      catch (e) { return [false, errToValue(e)]; }
    });
    G.set('xpcall', function (a) {
      try { return [true].concat(expand(call(a[0], []))); }
      catch (e) { return [false].concat(expand(call(a[1], [errToValue(e)]))); }
    });
    G.set('collectgarbage', function (a) { return a[0] === 'count' ? 0 : 0; });
    G.set('loadstring', function (a) {
      try { return state.loadString(args_(a, 0, 'loadstring'), a[1] === undefined ? '=(loadstring)' : a[1]); }
      catch (e) { return [undefined, errToValue(e)]; }
    });
    G.set('load', function (a) {
      var src = a[0];
      if (typeof src === 'function') { var buf = '', piece; while ((piece = first(src([]))) !== undefined && piece !== '') buf += piece; src = buf; }
      try { return state.loadString(src, a[1] === undefined ? '=(load)' : a[1]); } catch (e) { return [undefined, errToValue(e)]; }
    });
    G.set('dofile', function () { throw rterr('dofile is not available'); });
    G.set('require', function (a) { var m = state.requireHook ? state.requireHook(a[0]) : undefined; if (m === undefined) throw rterr("module '" + a[0] + "' not found"); return m; });
    G.set('getfenv', function () { return G; });
    G.set('setfenv', function (a) { return a[0]; });
    G.set('newproxy', function () { return {}; });

    /* string */
    var string = new LuaTable(); G.set('string', string);
    def(string, 'len', function (a) { return args_(a, 0, 'len').length; });
    def(string, 'sub', function (a) {
      var s = args_(a, 0, 'sub'), l = s.length, i = Math.floor(argn(a, 1, 'sub', 1)), j = Math.floor(argn(a, 2, 'sub', -1));
      if (i < 0) { i = l + i + 1; if (i < 1) i = 1; } else if (i === 0) i = 1;
      if (j < 0) j = l + j + 1; else if (j > l) j = l;
      return i > j ? '' : s.slice(i - 1, j);
    });
    def(string, 'upper', function (a) { return args_(a, 0, 'upper').toUpperCase(); });
    def(string, 'lower', function (a) { return args_(a, 0, 'lower').toLowerCase(); });
    def(string, 'rep', function (a) { var n = Math.floor(argn(a, 1, 'rep')), s = args_(a, 0, 'rep'), sep = a[2] === undefined ? '' : String(a[2]); if (n <= 0) return ''; if (sep === '') return s.repeat(n); return new Array(n).fill(s).join(sep); });
    def(string, 'reverse', function (a) { return args_(a, 0, 'reverse').split('').reverse().join(''); });
    def(string, 'byte', function (a) {
      var s = args_(a, 0, 'byte'), i = Math.floor(argn(a, 1, 'byte', 1)), j = Math.floor(argn(a, 2, 'byte', i)), out = [];
      if (i < 0) i = s.length + i + 1; if (j < 0) j = s.length + j + 1; if (i < 1) i = 1;
      for (var k = i; k <= j && k <= s.length; k++) out.push(s.charCodeAt(k - 1));
      return out;
    });
    def(string, 'char', function (a) { return a.map(function (c) { return String.fromCharCode(tonum(c)); }).join(''); });
    def(string, 'format', sformat);
    def(string, 'find', function (a) { return strFind(args_(a, 0, 'find'), args_(a, 1, 'find'), a[2], truthy(a[3]), true); });
    def(string, 'match', function (a) { return strFind(args_(a, 0, 'match'), args_(a, 1, 'match'), a[2], false, false); });
    def(string, 'gmatch', function (a) {
      var s = args_(a, 0, 'gmatch'), pat = args_(a, 1, 'gmatch'), pos = 0, lastEnd = -1;
      return function () {
        for (; pos <= s.length; pos++) {
          var ms = new PatState(s, pat), e = doMatch(ms, pos, 0);
          if (e !== -1 && e !== lastEnd) { var st = pos; pos = lastEnd = e; if (e === st) { /* empty match */ } return pushCaptures(ms, st, e, true); }
        }
        return undefined;
      };
    });
    def(string, 'gsub', function (a) { return gsub(args_(a, 0, 'gsub'), args_(a, 1, 'gsub'), a[2], a[3]); });
    stringMeta = string;

    /* table */
    var table = new LuaTable(); G.set('table', table);
    def(table, 'insert', function (a) {
      var t = argt(a, 0, 'insert');
      if (a.length === 2) { t.set(t.length() + 1, a[1]); return []; }
      if (a.length !== 3) throw rterr("wrong number of arguments to 'insert'");
      var pos = argn(a, 1, 'insert'), n = t.length();
      for (var i = n; i >= pos; i--) t.set(i + 1, t.get(i));
      t.set(pos, a[2]); return [];
    });
    def(table, 'remove', function (a) {
      var t = argt(a, 0, 'remove'), n = t.length();
      if (a[1] === undefined) { if (n === 0) return undefined; var v = t.get(n); t.set(n, undefined); return v; }
      var pos = argn(a, 1, 'remove'), val = t.get(pos);
      for (var i = pos; i < n; i++) t.set(i, t.get(i + 1));
      if (pos <= n) t.set(n, undefined);
      return val;
    });
    def(table, 'concat', function (a) {
      var t = argt(a, 0, 'concat'), sep = a[1] === undefined ? '' : String(a[1]), i = a[2] === undefined ? 1 : a[2], j = a[3] === undefined ? t.length() : a[3], out = [];
      for (var k = i; k <= j; k++) {
        var v = t.get(k);
        if (typeof v !== 'string' && typeof v !== 'number') throw rterr("invalid value (at index " + k + ") in table for 'concat'");
        out.push(tostr(v));
      }
      return out.join(sep);
    });
    def(table, 'sort', function (a) {
      var t = argt(a, 0, 'sort'), cmp = a[1], n = t.length(), arr = [];
      for (var i = 1; i <= n; i++) arr.push(t.get(i));
      var lt = cmp === undefined ? function (x, y) { return ops.lt(x, y); } : function (x, y) { return truthy(first(call(cmp, [x, y]))); };
      arr.sort(function (x, y) { return lt(x, y) ? -1 : lt(y, x) ? 1 : 0; });
      for (var k = 0; k < n; k++) t.set(k + 1, arr[k]);
      return [];
    });
    def(table, 'getn', function (a) { return argt(a, 0, 'getn').length(); });
    def(table, 'maxn', function (a) { var m = 0, t = argt(a, 0, 'maxn'); t.keys().forEach(function (k) { if (typeof k === 'number' && k > m) m = k; }); return m; });
    def(table, 'unpack', Gget('unpack'));

    /* math */
    var math = new LuaTable(); G.set('math', math);
    ['abs', 'ceil', 'floor', 'sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'exp'].forEach(function (n) {
      def(math, n, function (a) { return Math[n](argn(a, 0, n)); });
    });
    def(math, 'atan2', function (a) { return Math.atan2(argn(a, 0, 'atan2'), argn(a, 1, 'atan2')); });
    def(math, 'sinh', function (a) { return Math.sinh(argn(a, 0, 'sinh')); });
    def(math, 'cosh', function (a) { return Math.cosh(argn(a, 0, 'cosh')); });
    def(math, 'tanh', function (a) { return Math.tanh(argn(a, 0, 'tanh')); });
    def(math, 'log', function (a) { var x = argn(a, 0, 'log'); return a[1] === undefined ? Math.log(x) : Math.log(x) / Math.log(argn(a, 1, 'log')); });
    def(math, 'log10', function (a) { return Math.log10(argn(a, 0, 'log10')); });
    def(math, 'pow', function (a) { return Math.pow(argn(a, 0, 'pow'), argn(a, 1, 'pow')); });
    def(math, 'fmod', function (a) { return argn(a, 0, 'fmod') % argn(a, 1, 'fmod'); });
    def(math, 'modf', function (a) { var x = argn(a, 0, 'modf'), i = x < 0 ? Math.ceil(x) : Math.floor(x); return [i, x - i]; });
    def(math, 'frexp', function (a) { var x = argn(a, 0, 'frexp'); if (x === 0) return [0, 0]; var e = Math.ceil(Math.log2(Math.abs(x))); var m = x / Math.pow(2, e); if (Math.abs(m) >= 1) { m /= 2; e++; } return [m, e]; });
    def(math, 'ldexp', function (a) { return argn(a, 0, 'ldexp') * Math.pow(2, argn(a, 1, 'ldexp')); });
    def(math, 'deg', function (a) { return argn(a, 0, 'deg') * 180 / Math.PI; });
    def(math, 'rad', function (a) { return argn(a, 0, 'rad') * Math.PI / 180; });
    def(math, 'max', function (a) { var m = argn(a, 0, 'max'); for (var i = 1; i < a.length; i++) m = Math.max(m, argn(a, i, 'max')); return m; });
    def(math, 'min', function (a) { var m = argn(a, 0, 'min'); for (var i = 1; i < a.length; i++) m = Math.min(m, argn(a, i, 'min')); return m; });
    var seed = 0x2545F491;
    function rnd() { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) / 4294967296); }
    def(math, 'random', function (a) {
      var r = (opts.random || rnd)();
      if (a.length === 0) return r;
      var lo = 1, hi = argn(a, 0, 'random');
      if (a.length >= 2) { lo = hi; hi = argn(a, 1, 'random'); }
      if (lo > hi) throw rterr("bad argument #" + (a.length) + " to 'random' (interval is empty)");
      return lo + Math.floor(r * (hi - lo + 1));
    });
    def(math, 'randomseed', function (a) { seed = (Math.floor(argn(a, 0, 'randomseed')) | 0) || 1; return []; });
    math.set('pi', Math.PI); math.set('huge', Infinity);

    /* os */
    var os = new LuaTable(); G.set('os', os);
    def(os, 'time', function (a) {
      if (a[0] instanceof LuaTable) { var t = a[0]; return Math.floor(new Date(t.get('year'), (t.get('month') || 1) - 1, t.get('day') || 1, t.get('hour') === undefined ? 12 : t.get('hour'), t.get('min') || 0, t.get('sec') || 0).getTime() / 1000); }
      return Math.floor(Date.now() / 1000);
    });
    def(os, 'clock', function () { return (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000; });
    def(os, 'difftime', function (a) { return argn(a, 0, 'difftime') - argn(a, 1, 'difftime', 0); });
    def(os, 'getenv', function () { return undefined; });
    def(os, 'date', function (a) {
      var f = a[0] === undefined ? '%c' : String(a[0]), d = a[1] === undefined ? new Date() : new Date(a[1] * 1000), utc = f[0] === '!';
      if (utc) f = f.slice(1);
      function g(k) { return utc ? d['getUTC' + k]() : d['get' + k](); }
      var pad = function (n, w) { return String(n).padStart(w || 2, '0'); };
      var days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      var months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
      if (f.indexOf('*t') === 0) return mk(null, { year: g('FullYear'), month: g('Month') + 1, day: g('Date'), hour: g('Hours'), min: g('Minutes'), sec: g('Seconds'), wday: g('Day') + 1, yday: 1, isdst: false });
      return f.replace(/%(.)/g, function (_, c) {
        switch (c) {
          case 'Y': return g('FullYear'); case 'y': return pad(g('FullYear') % 100); case 'm': return pad(g('Month') + 1); case 'd': return pad(g('Date'));
          case 'H': return pad(g('Hours')); case 'M': return pad(g('Minutes')); case 'S': return pad(g('Seconds'));
          case 'A': return days[g('Day')]; case 'a': return days[g('Day')].slice(0, 3); case 'B': return months[g('Month')]; case 'b': return months[g('Month')].slice(0, 3);
          case 'p': return g('Hours') < 12 ? 'AM' : 'PM'; case 'c': return d.toString(); case 'x': return d.toLocaleDateString(); case 'X': return d.toLocaleTimeString(); case '%': return '%';
        }
        return '';
      });
    });
    var coroutine = new LuaTable(); G.set('coroutine', coroutine);
    ['create', 'resume', 'yield', 'wrap', 'status', 'running'].forEach(function (n) { def(coroutine, n, function () { throw rterr('coroutines are not supported in the web build'); }); });
    var io = new LuaTable(); G.set('io', io);
    def(io, 'write', function (a) { (opts.write || opts.print || console.log)(a.map(tostr).join('')); return []; });

    var state = {
      G: G,
      loadString: function (src, chunk) {
        chunk = String(chunk || '=?').replace(/^[=@]/, '');
        var comp = new Compiler(String(src).replace(/^#![^\n]*/, ''), chunk);
        var js = comp.compileChunk();
        var factory;
        try {
          factory = new Function('$ln', '$G', '$index', '$setindex', '$call', '$callm', '$t', '$f', '$x', '$tbl', '$add', '$sub', '$mul', '$div', '$mod', '$pow', '$unm', '$concat', '$len', '$eq', '$lt', '$le', '$tn',
            'return ' + js + ';');
        } catch (e) { throw new LuaError(chunk + ': internal compile error: ' + e.message); }
        var fn = factory(function (n) { curLine = n; curChunk = chunk; }, G, index, setindex, call, callm, truthy, first, expand, function (arr, keyed) {
          var t = new LuaTable();
          for (var i = 0; i < arr.length; i++) t.set(i + 1, arr[i]);
          for (var k = 0; k < keyed.length; k++) { if (keyed[k][1] !== undefined) t.set(keyed[k][0], keyed[k][1]); }
          return t;
        }, ops.add, ops.sub, ops.mul, ops.div, ops.mod, ops.pow, ops.unm, ops.concat, ops.len, ops.eq, ops.lt, ops.le, ops.tn);
        return function (a) { return fn(a || []); };
      },
      call: function (fn, args) { return expand(call(fn, args || [])); },
      register: function (name, fn) { G.set(name, fn); },
      getGlobal: function (n) { return Gget(n); },
      setGlobal: function (n, v) { G.set(n, v); }
    };
    return state;
  }

  /* JS <-> Lua value conversion helpers */
  function fromJS(v, depth) {
    depth = depth || 0;
    if (v === null || v === undefined) return undefined;
    if (Array.isArray(v)) { var t = new LuaTable(); for (var i = 0; i < v.length; i++) t.set(i + 1, fromJS(v[i], depth + 1)); return t; }
    if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && depth < 8) {
      var o = new LuaTable(); Object.keys(v).forEach(function (k) { o.set(k, fromJS(v[k], depth + 1)); }); return o;
    }
    return v;
  }
  function toJS(v, depth) {
    depth = depth || 0;
    if (v instanceof LuaTable) {
      if (depth > 8) return null;
      var n = v.length();
      if (v.hash.size === 0) { var a = []; for (var i = 1; i <= n; i++) a.push(toJS(v.get(i), depth + 1)); return a; }
      var o = {}; v.keys().forEach(function (k) { o[k] = toJS(v.get(k), depth + 1); }); return o;
    }
    return v;
  }

  root.PWLua = { newState: newState, LuaTable: LuaTable, LuaError: LuaError, tostr: tostr, typeName: typeName, fromJS: fromJS, toJS: toJS, mk: mk, first: first, expand: expand, truthy: truthy, index: index, setindex: setindex, call: call };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.PWLua;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
