/*  PWHScript - a compact Haxe-script (HScript) interpreter for the browser.
 *  Runs scripts against the compiled Haxe/JS engine through reflection ($hxClasses).
 *  Supported: var/final, functions + closures + arrows, if/while/do/for(in, ranges), switch, try/catch/throw,
 *  new, import/using, string interpolation, array/map/object literals, operators incl. ?? ?. ++ -- compound ops,
 *  `#if/#else/#end` conditionals, casts/type annotations (ignored), `untyped`.
 *  Not supported: class/interface/enum declarations inside scripts, macros, abstract operator overloads.
 */
(function (root) {
  'use strict';

  /* ------------------------------------------------------------ errors / signals */
  function HxError(msg, line) { this.message = (line ? 'line ' + line + ': ' : '') + msg; this.line = line; }
  HxError.prototype = Object.create(Error.prototype); HxError.prototype.name = 'HxError';
  function Thrown(value) { this.value = value; }
  function BreakSig() {} function ContinueSig() {}
  function ReturnSig(v) { this.value = v; }
  var BRK = new BreakSig(), CNT = new ContinueSig();

  /* ------------------------------------------------------------ preprocessor (#if / #else / #end) */
  var FLAGS = { html5: 1, js: 1, web: 1, MODS_ALLOWED: 1, LUA_ALLOWED: 1, HSCRIPT_ALLOWED: 1, ACHIEVEMENTS_ALLOWED: 1, VIDEOS_ALLOWED: 1, flixel: 1, openfl: 1, lime: 1 };
  function evalCond(expr) {
    var toks = expr.match(/[A-Za-z_][A-Za-z0-9_]*|&&|\|\||!|\(|\)/g) || [], i = 0;
    function prim() {
      var t = toks[i++];
      if (t === '!') return !prim();
      if (t === '(') { var v = or(); i++; return v; }
      return !!FLAGS[t];
    }
    function and() { var v = prim(); while (toks[i] === '&&') { i++; var r = prim(); v = v && r; } return v; }
    function or() { var v = and(); while (toks[i] === '||') { i++; var r = and(); v = v || r; } return v; }
    return or();
  }
  function preprocess(src) {
    if (src.indexOf('#') < 0) return src;
    var lines = src.split('\n'), out = [], stack = [];
    function active() { for (var i = 0; i < stack.length; i++) if (!stack[i].on) return false; return true; }
    for (var k = 0; k < lines.length; k++) {
      var t = lines[k].trim(), m;
      if ((m = /^#if\s+(.*)$/.exec(t))) { var c = evalCond(m[1]); stack.push({ on: c, taken: c }); out.push(''); }
      else if ((m = /^#elseif\s+(.*)$/.exec(t))) { var top = stack[stack.length - 1]; if (top) { var c2 = !top.taken && evalCond(m[1]); top.on = c2; if (c2) top.taken = true; } out.push(''); }
      else if (/^#else\b/.test(t)) { var tp = stack[stack.length - 1]; if (tp) { tp.on = !tp.taken; tp.taken = true; } out.push(''); }
      else if (/^#end\b/.test(t)) { stack.pop(); out.push(''); }
      else out.push(active() ? lines[k] : '');
    }
    return out.join('\n');
  }

  /* ------------------------------------------------------------ lexer */
  var OPS = ['>>>=', '...', '<<=', '>>=', '>>>', '??=', '=>', '->', '==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '??', '?.',
    '+', '-', '*', '/', '%', '&', '|', '^', '~', '!', '<', '>', '=', '?', ':', ';', ',', '.', '(', ')', '{', '}', '[', ']', '@'];
  function lex(src) {
    var toks = [], i = 0, n = src.length, line = 1;
    function push(t, v, extra) { var tk = { t: t, v: v, line: line }; if (extra) for (var k in extra) tk[k] = extra[k]; toks.push(tk); }
    while (i < n) {
      var c = src[i];
      if (c === '\n') { line++; i++; continue; }
      if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
      if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && src[i + 1] === '*') { var e = src.indexOf('*/', i + 2); if (e < 0) e = n; for (var q = i; q < e; q++) if (src[q] === '\n') line++; i = e + 2; continue; }
      if (/[A-Za-z_]/.test(c)) { var j = i + 1; while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++; push('id', src.slice(i, j)); i = j; continue; }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
        var m = /^(0[xX][0-9a-fA-F]+|\d+\.\d+(?:[eE][-+]?\d+)?|\d+[eE][-+]?\d+|\.\d+|\d+(?!\.\.))/.exec(src.slice(i, i + 40));
        if (!m) { var mi = /^\d+/.exec(src.slice(i)); m = mi; }
        var txt = m[0]; i += txt.length;
        push('num', /^0[xX]/.test(txt) ? parseInt(txt, 16) : parseFloat(txt), { isInt: /^0[xX]/.test(txt) || /^\d+$/.test(txt) });
        continue;
      }
      if (c === '"' || c === "'") {
        var q0 = c, buf = '', parts = [], interp = (c === "'"); i++;
        for (;;) {
          if (i >= n) throw new HxError('unterminated string', line);
          var d = src[i];
          if (d === q0) { i++; break; }
          if (d === '\\') {
            var nx = src[i + 1]; i += 2;
            switch (nx) { case 'n': buf += '\n'; break; case 't': buf += '\t'; break; case 'r': buf += '\r'; break; case '0': buf += '\0'; break;
              case 'u': buf += String.fromCharCode(parseInt(src.substr(i, 4), 16)); i += 4; break;
              case 'x': buf += String.fromCharCode(parseInt(src.substr(i, 2), 16)); i += 2; break;
              default: buf += nx; }
            continue;
          }
          if (interp && d === '$') {
            if (src[i + 1] === '$') { buf += '$'; i += 2; continue; }
            if (src[i + 1] === '{') {
              var depth = 1, k = i + 2;
              while (k < n && depth > 0) { if (src[k] === '{') depth++; else if (src[k] === '}') depth--; k++; }
              if (buf) { parts.push({ s: buf }); buf = ''; }
              parts.push({ e: src.slice(i + 2, k - 1) }); i = k; continue;
            }
            var mm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i + 1, i + 80));
            if (mm) { if (buf) { parts.push({ s: buf }); buf = ''; } parts.push({ e: mm[0] }); i += 1 + mm[0].length; continue; }
          }
          if (d === '\n') line++;
          buf += d; i++;
        }
        if (parts.length) { if (buf) parts.push({ s: buf }); push('istr', null, { parts: parts }); } else push('str', buf);
        continue;
      }
      var matched = null;
      for (var oi = 0; oi < OPS.length; oi++) if (src.startsWith(OPS[oi], i)) { matched = OPS[oi]; break; }
      if (!matched) throw new HxError("unexpected character '" + c + "'", line);
      push('op', matched); i += matched.length;
    }
    push('eof', null);
    return toks;
  }

  /* ------------------------------------------------------------ parser -> AST */
  var MODS = { public: 1, private: 1, static: 1, inline: 1, override: 1, final: 1, extern: 1, dynamic: 1, macro: 1 };
  function Parser(src) { this.toks = lex(preprocess(src)); this.p = 0; }
  Parser.prototype.peek = function (o) { return this.toks[this.p + (o || 0)]; };
  Parser.prototype.next = function () { return this.toks[this.p++]; };
  Parser.prototype.isOp = function (v, o) { var t = this.toks[this.p + (o || 0)]; return t.t === 'op' && t.v === v; };
  Parser.prototype.isId = function (v, o) { var t = this.toks[this.p + (o || 0)]; return t.t === 'id' && t.v === v; };
  Parser.prototype.acceptOp = function (v) { if (this.isOp(v)) { this.p++; return true; } return false; };
  Parser.prototype.acceptId = function (v) { if (this.isId(v)) { this.p++; return true; } return false; };
  Parser.prototype.fail = function (msg) { var t = this.peek(); throw new HxError((msg || 'unexpected token') + " near '" + (t.v === null ? t.t : t.v) + "'", t.line); };
  Parser.prototype.expectOp = function (v) { if (!this.acceptOp(v)) this.fail("expected '" + v + "'"); };
  Parser.prototype.ident = function () { var t = this.next(); if (t.t !== 'id') { this.p--; this.fail('identifier expected'); } return t.v; };

  Parser.prototype.parseProgram = function () {
    var out = [];
    while (this.peek().t !== 'eof') out.push(this.statement());
    return { t: 'block', body: out, top: true };
  };
  Parser.prototype.skipType = function () { // after ':' - consume a type expression
    if (this.acceptOp('(')) { var d = 1; while (d > 0 && this.peek().t !== 'eof') { var t = this.next(); if (t.t === 'op' && t.v === '(') d++; else if (t.t === 'op' && t.v === ')') d--; } }
    else if (this.acceptOp('{')) { var d2 = 1; while (d2 > 0 && this.peek().t !== 'eof') { var t2 = this.next(); if (t2.t === 'op' && t2.v === '{') d2++; else if (t2.t === 'op' && t2.v === '}') d2--; } }
    else { this.ident(); while (this.acceptOp('.')) this.ident(); }
    var generic = null;
    if (this.isOp('<')) { var start = this.p; this.p++; var depth = 1; while (depth > 0 && this.peek().t !== 'eof') { var t3 = this.next(); if (t3.t === 'op') { if (t3.v === '<') depth++; else if (t3.v === '>') depth--; else if (t3.v === '>>') depth -= 2; else if (t3.v === '>=') { depth--; this.toks[this.p - 1] = { t: 'op', v: '=', line: t3.line }; this.p--; } } } generic = this.toks.slice(start + 1, this.p - 1).map(function (x) { return x.v; }).join(''); }
    if (this.isOp('->')) { this.p++; this.skipType(); }
    return generic;
  };
  Parser.prototype.statement = function () {
    var t = this.peek();
    if (t.t === 'op') {
      if (t.v === ';') { this.p++; return { t: 'block', body: [] }; }
      if (t.v === '{' && this.looksLikeBlock()) return this.block();
      if (t.v === '@') { this.p++; if (this.acceptOp(':')) { } this.ident(); if (this.isOp('(')) { this.p++; var d = 1; while (d > 0) { var x = this.next(); if (x.t === 'op' && x.v === '(') d++; else if (x.t === 'op' && x.v === ')') d--; } } return this.statement(); }
    }
    if (t.t === 'id') {
      switch (t.v) {
        case 'import': {
          this.p++; var parts = [this.ident()];
          while (this.acceptOp('.')) { if (this.acceptOp('*')) { parts.push('*'); break; } parts.push(this.ident()); }
          var alias = null; if (this.acceptId('as')) alias = this.ident();
          this.acceptOp(';'); return { t: 'import', path: parts, alias: alias, line: t.line };
        }
        case 'using': { this.p++; this.ident(); while (this.acceptOp('.')) this.ident(); this.acceptOp(';'); return { t: 'block', body: [] }; }
        case 'package': { this.p++; while (!this.isOp(';') && this.peek().t !== 'eof') this.p++; this.acceptOp(';'); return { t: 'block', body: [] }; }
        case 'var': case 'final': {
          if (t.v === 'final' && this.isId('function', 1)) break;
          this.p++; var decls = [];
          do {
            var name = this.ident(), generic = null;
            if (this.acceptOp(':')) generic = this.skipType();
            var init = null; if (this.acceptOp('=')) init = this.expr();
            decls.push({ name: name, init: init });
          } while (this.acceptOp(','));
          this.acceptOp(';');
          return { t: 'var', decls: decls, line: t.line };
        }
        case 'function': if (this.peek(1).t === 'id') { this.p++; var nm = this.ident(); var f = this.funcRest(nm); return { t: 'funcdecl', name: nm, fn: f }; } break;
        case 'public': case 'private': case 'static': case 'inline': case 'override': case 'extern': case 'dynamic': {
          var save = this.p; while (this.peek().t === 'id' && MODS[this.peek().v]) this.p++;
          if (this.isId('function') || this.isId('var') || this.isId('final')) return this.statement();
          this.p = save; break;
        }
        case 'if': {
          this.p++; this.expectOp('('); var cond = this.expr(); this.expectOp(')');
          var th = this.statement(), el = null;
          if (this.acceptId('else')) el = this.statement();
          return { t: 'if', c: cond, a: th, b: el };
        }
        case 'while': { this.p++; this.expectOp('('); var wc = this.expr(); this.expectOp(')'); return { t: 'while', c: wc, body: this.statement() }; }
        case 'do': { this.p++; var db = this.statement(); if (!this.acceptId('while')) this.fail("'while' expected"); this.expectOp('('); var dc = this.expr(); this.expectOp(')'); this.acceptOp(';'); return { t: 'dowhile', c: dc, body: db }; }
        case 'for': {
          this.p++; this.expectOp('(');
          var v1 = this.ident(), v2 = null;
          if (this.acceptOp('=>')) { v2 = this.ident(); }
          if (!this.acceptId('in')) this.fail("'in' expected");
          var it = this.expr(); this.expectOp(')');
          return { t: 'for', k: v2 ? v1 : null, v: v2 ? v2 : v1, it: it, body: this.statement(), line: t.line };
        }
        case 'return': {
          this.p++; var rv = null;
          if (!this.isOp(';') && !this.isOp('}') && this.peek().t !== 'eof') rv = this.expr();
          this.acceptOp(';'); return { t: 'return', e: rv };
        }
        case 'break': this.p++; this.acceptOp(';'); return { t: 'break' };
        case 'continue': this.p++; this.acceptOp(';'); return { t: 'continue' };
        case 'throw': { this.p++; var te = this.expr(); this.acceptOp(';'); return { t: 'throw', e: te, line: t.line }; }
        case 'try': {
          this.p++; var body = this.statement(), catches = [];
          while (this.acceptId('catch')) { this.expectOp('('); var cn = this.ident(); if (this.acceptOp(':')) this.skipType(); this.expectOp(')'); catches.push({ name: cn, body: this.statement() }); }
          var fin = null; if (this.acceptId('finally')) fin = this.statement();
          return { t: 'try', body: body, catches: catches, fin: fin };
        }
        case 'switch': return this.switchExpr(true);
        case 'class': case 'interface': case 'enum': case 'typedef': case 'abstract':
          if (t.v === 'typedef') { while (!this.isOp(';') && this.peek().t !== 'eof') this.p++; this.acceptOp(';'); return { t: 'block', body: [] }; }
          throw new HxError("'" + t.v + "' declarations inside scripts are not supported", t.line);
      }
    }
    var e = this.expr();
    this.acceptOp(';');
    return { t: 'expr', e: e, line: t.line };
  };
  Parser.prototype.looksLikeBlock = function () { // '{' at statement start: block unless it is an object literal {a: ...}
    var a = this.peek(1), b = this.peek(2);
    if (a.t === 'op' && a.v === '}') return true;
    if ((a.t === 'id' || a.t === 'str') && b.t === 'op' && b.v === ':') return false;
    return true;
  };
  Parser.prototype.block = function () {
    this.expectOp('{'); var body = [];
    while (!this.isOp('}')) { if (this.peek().t === 'eof') this.fail("missing '}'"); body.push(this.statement()); }
    this.p++; return { t: 'block', body: body };
  };
  Parser.prototype.funcRest = function (name) { // after 'function' [name]
    if (this.isOp('<')) this.skipType2();
    this.expectOp('(');
    var params = [];
    while (!this.isOp(')')) {
      var opt = this.acceptOp('?');
      var pn = this.ident(), def = null;
      if (this.acceptOp(':')) this.skipType();
      if (this.acceptOp('=')) def = this.expr();
      params.push({ name: pn, def: def, opt: opt });
      if (!this.acceptOp(',')) break;
    }
    this.expectOp(')');
    if (this.acceptOp(':')) this.skipType();
    var body = this.statement();
    return { t: 'func', name: name, params: params, body: body };
  };
  Parser.prototype.skipType2 = function () { var d = 0; do { var t = this.next(); if (t.t === 'op') { if (t.v === '<') d++; else if (t.v === '>') d--; } } while (d > 0); };

  Parser.prototype.switchExpr = function () {
    var line = this.peek().line; this.p++;
    var hasParen = this.acceptOp('('); var subj = this.expr(); if (hasParen) this.expectOp(')');
    this.expectOp('{'); var cases = [], def = null;
    while (!this.isOp('}')) {
      if (this.acceptId('default')) { this.expectOp(':'); def = this.caseBody(); continue; }
      if (!this.acceptId('case')) this.fail("'case' expected");
      var vals = [];
      do { vals.push(this.casePattern()); } while (this.acceptOp('|'));
      var guard = null; if (this.acceptId('if')) { this.expectOp('('); guard = this.expr(); this.expectOp(')'); }
      this.expectOp(':');
      cases.push({ vals: vals, guard: guard, body: this.caseBody() });
    }
    this.p++;
    return { t: 'switch', subj: subj, cases: cases, def: def, line: line };
  };
  Parser.prototype.casePattern = function () {
    if (this.isId('_') && !(this.peek(1).t === 'op' && this.peek(1).v === '.')) { this.p++; return { t: 'wild' }; }
    return this.binary(5);
  };
  Parser.prototype.caseBody = function () {
    var body = [];
    while (!this.isOp('}') && !this.isId('case') && !this.isId('default')) body.push(this.statement());
    return { t: 'block', body: body };
  };

  var BIN = { '??': 1, '||': 2, '&&': 3, '==': 4, '!=': 4, '<': 4, '>': 4, '<=': 4, '>=': 4, '|': 5, '^': 6, '&': 7, '<<': 8, '>>': 8, '>>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10, '...': 0.5 };
  var ASSIGN = { '=': 1, '+=': 1, '-=': 1, '*=': 1, '/=': 1, '%=': 1, '&=': 1, '|=': 1, '^=': 1, '<<=': 1, '>>=': 1, '>>>=': 1, '??=': 1 };

  Parser.prototype.expr = function () {
    var left = this.ternary();
    var t = this.peek();
    if (t.t === 'op' && ASSIGN[t.v]) {
      this.p++; var right = this.expr();
      return { t: 'assign', op: t.v, l: left, r: right, line: t.line };
    }
    return left;
  };
  Parser.prototype.ternary = function () {
    var c = this.binary(0);
    if (this.isOp('?') ) { this.p++; var a = this.expr(); this.expectOp(':'); var b = this.expr(); return { t: 'cond', c: c, a: a, b: b }; }
    return c;
  };
  Parser.prototype.binary = function (minPri) {
    var left = this.unary();
    for (;;) {
      var t = this.peek();
      if (t.t === 'id' && t.v === 'is') { this.p++; var ty = this.ident(); while (this.acceptOp('.')) ty += '.' + this.ident(); left = { t: 'is', e: left, type: ty }; continue; }
      if (t.t !== 'op') break;
      var pri = BIN[t.v];
      if (pri === undefined || pri <= minPri) break;
      this.p++;
      var right = this.binary(t.v === '??' ? pri - 1 : pri);
      left = { t: 'bin', op: t.v, l: left, r: right, line: t.line };
    }
    return left;
  };
  Parser.prototype.unary = function () {
    var t = this.peek();
    if (t.t === 'op') {
      if (t.v === '!' || t.v === '-' || t.v === '~' || t.v === '+') { this.p++; return { t: 'un', op: t.v, e: this.unary() }; }
      if (t.v === '++' || t.v === '--') { this.p++; return { t: 'incdec', op: t.v, pre: true, e: this.unary(), line: t.line }; }
    }
    if (t.t === 'id' && t.v === 'new') {
      this.p++; var cn = this.ident(); while (this.acceptOp('.')) cn += '.' + this.ident();
      var generic = null; if (this.isOp('<')) generic = this.skipType2 ? this.genericArgs() : null;
      this.expectOp('('); var args = this.args();
      return this.postfix({ t: 'new', cls: cn, generic: generic, args: args, line: t.line });
    }
    if (t.t === 'id' && (t.v === 'untyped')) { this.p++; return this.unary(); }
    if (t.t === 'id' && t.v === 'cast') {
      this.p++;
      if (this.acceptOp('(')) { var e = this.expr(); if (this.acceptOp(',')) this.skipType(); this.expectOp(')'); return this.postfix(e); }
      return this.unary();
    }
    return this.postfix(this.primary());
  };
  Parser.prototype.genericArgs = function () { var start = this.p; this.skipType2(); return this.toks.slice(start + 1, this.p - 1).map(function (x) { return x.v; }).join(''); };
  Parser.prototype.args = function () {
    var a = [];
    while (!this.isOp(')')) { a.push(this.expr()); if (!this.acceptOp(',')) break; }
    this.expectOp(')'); return a;
  };
  Parser.prototype.postfix = function (e) {
    for (;;) {
      var t = this.peek();
      if (t.t !== 'op') break;
      if (t.v === '.' || t.v === '?.') {
        this.p++; var name = this.ident();
        e = { t: 'field', o: e, name: name, safe: t.v === '?.', line: t.line };
      } else if (t.v === '(') { this.p++; e = { t: 'call', f: e, args: this.args(), line: t.line }; }
      else if (t.v === '[') { this.p++; var idx = this.expr(); this.expectOp(']'); e = { t: 'index', o: e, i: idx, line: t.line }; }
      else if (t.v === '++' || t.v === '--') { this.p++; e = { t: 'incdec', op: t.v, pre: false, e: e, line: t.line }; }
      else break;
    }
    return e;
  };
  Parser.prototype.primary = function () {
    var t = this.next();
    switch (t.t) {
      case 'num': return { t: 'const', v: t.v };
      case 'str': return { t: 'const', v: t.v };
      case 'istr': return { t: 'istr', parts: t.parts.map(function (p) { return p.s !== undefined ? p : { e: parseExprString(p.e) }; }) };
      case 'id':
        switch (t.v) {
          case 'true': return { t: 'const', v: true }; case 'false': return { t: 'const', v: false }; case 'null': return { t: 'const', v: null };
          case 'function': { var nm = this.peek().t === 'id' ? this.ident() : null; return this.funcRest(nm); }
          case 'switch': this.p--; return this.switchExpr();
          case 'if': { this.p--; return this.statement(); }
          case 'this': case 'super': return { t: 'id', name: t.v === 'super' ? 'this' : 'this', line: t.line };
        }
        if (this.isOp('->') && true) { this.p++; var b0 = this.arrowBody(); return { t: 'func', name: null, params: [{ name: t.v, def: null }], body: b0, arrow: true }; }
        return { t: 'id', name: t.v, line: t.line };
      case 'op':
        if (t.v === '(') {
          // arrow function (a, b) -> ... / (a:Int) -> ...
          var save = this.p, isArrow = false, depth = 1, k = this.p;
          while (k < this.toks.length && depth > 0) { var x = this.toks[k++]; if (x.t === 'op') { if (x.v === '(') depth++; else if (x.v === ')') depth--; } }
          var after = this.toks[k];
          if (after && after.t === 'op' && after.v === '->') isArrow = true;
          if (isArrow) {
            var params = [];
            while (!this.isOp(')')) { var pn = this.ident(); if (this.acceptOp(':')) this.skipType(); params.push({ name: pn, def: null }); if (!this.acceptOp(',')) break; }
            this.expectOp(')'); this.expectOp('->');
            return { t: 'func', name: null, params: params, body: this.arrowBody(), arrow: true };
          }
          var e = this.expr();
          if (this.acceptOp(':')) this.skipType();
          this.expectOp(')'); return { t: 'paren', e: e };
        }
        if (t.v === '[') {
          var items = [], isMap = false;
          while (!this.isOp(']')) {
            var first = this.expr();
            if (this.acceptOp('=>')) { isMap = true; items.push({ k: first, v: this.expr() }); } else items.push({ v: first });
            if (!this.acceptOp(',')) break;
          }
          this.expectOp(']');
          return isMap ? { t: 'map', items: items } : { t: 'array', items: items.map(function (i) { return i.v; }) };
        }
        if (t.v === '{') {
          var fields = [];
          while (!this.isOp('}')) {
            var kt = this.next(); var key = (kt.t === 'id' || kt.t === 'str') ? kt.v : (this.p--, this.fail('field name expected'));
            this.expectOp(':'); fields.push({ k: key, v: this.expr() });
            if (!this.acceptOp(',')) break;
          }
          this.expectOp('}'); return { t: 'object', fields: fields };
        }
        if (t.v === '-' ) return { t: 'un', op: '-', e: this.unary() };
    }
    this.p--; this.fail();
  };
  Parser.prototype.arrowBody = function () {
    if (this.isOp('{') ) return this.block();
    return { t: 'return', e: this.expr() };
  };
  function parseExprString(s) { var p = new Parser(s); var e = p.expr(); return e; }

  /* ------------------------------------------------------------ interpreter */
  function Scope(parent) { this.vars = Object.create(null); this.parent = parent || null; }
  Scope.prototype.lookup = function (name) { for (var s = this; s; s = s.parent) if (name in s.vars) return s; return null; };

  function newInterp(host) {
    var it = { host: host, globals: new Scope(null), imports: Object.create(null), self: null, lastLine: 0 };
    it.globals.vars['this'] = undefined;
    return it;
  }

  var shims = null;
  function getShims() {
    if (shims) return shims;
    function rgba(r, g, b, a) { return (((a === undefined ? 255 : a) & 255) << 24 | (r & 255) << 16 | (g & 255) << 8 | (b & 255)) | 0; }
    var FlxColor = {
      TRANSPARENT: 0, WHITE: -1, GRAY: -8355712, BLACK: -16777216, GREEN: -16744448, LIME: -16711936, YELLOW: -256, ORANGE: -23296, RED: -65536, PURPLE: -8388480, BLUE: -16776961, BROWN: -5952982, PINK: -16181, MAGENTA: -65281, CYAN: -16711681,
      fromRGB: function (r, g, b, a) { return rgba(r, g, b, a); }, fromRGBFloat: function (r, g, b, a) { return rgba(Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), a === undefined ? 255 : Math.round(a * 255)); },
      fromInt: function (v) { return v | 0; },
      fromString: function (s) { s = String(s).trim().toUpperCase().replace(/^#/, '').replace(/^0X/, ''); if (FlxColor[s] !== undefined && typeof FlxColor[s] === 'number') return FlxColor[s]; if (/^[0-9A-F]{6}$/.test(s)) return (0xFF000000 | parseInt(s, 16)) | 0; if (/^[0-9A-F]{8}$/.test(s)) return parseInt(s, 16) | 0; return null; },
      fromHSB: function (h, s, v, a) { var c = v * s, hp = (h % 360) / 60, x = c * (1 - Math.abs(hp % 2 - 1)), m = v - c, r = 0, g = 0, b = 0; if (hp < 1) { r = c; g = x; } else if (hp < 2) { r = x; g = c; } else if (hp < 3) { g = c; b = x; } else if (hp < 4) { g = x; b = c; } else if (hp < 5) { r = x; b = c; } else { r = c; b = x; } return rgba(Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255), a === undefined ? 255 : Math.round(a * 255)); },
      interpolate: function (c1, c2, f) { f = f === undefined ? 0.5 : f; function ch(c, s) { return (c >>> s) & 255; } function lerp(a, b) { return Math.round(a + (b - a) * f); } return rgba(lerp(ch(c1, 16), ch(c2, 16)), lerp(ch(c1, 8), ch(c2, 8)), lerp(ch(c1, 0), ch(c2, 0)), lerp(ch(c1, 24), ch(c2, 24))); },
      getRed: function (c) { return (c >>> 16) & 255; }, getGreen: function (c) { return (c >>> 8) & 255; }, getBlue: function (c) { return c & 255; }, getAlpha: function (c) { return (c >>> 24) & 255; },
      toHexString: function (c) { return '0x' + (c >>> 0).toString(16).toUpperCase().padStart(8, '0'); }
    };
    shims = {
      FlxColor: FlxColor,
      FlxTextAlign: { LEFT: 'left', CENTER: 'center', RIGHT: 'right', JUSTIFY: 'justify' },
      FlxAxes: { X: 0x01, Y: 0x10, XY: 0x11 },
      FlxPoint_: null
    };
    return shims;
  }

  function isHaxeMapObj(o) { return o != null && typeof o === 'object' && o.h !== undefined && typeof o.get === 'function' && typeof o.exists === 'function'; }

  function resolveName(it, name) {
    // returns {found:boolean, value}
    var h = it.host, g;
    if (name in it.imports) return { found: true, value: it.imports[name] };
    var sh = getShims();
    if (sh[name] !== undefined && sh[name] !== null) return { found: true, value: sh[name] };
    if (h) {
      g = h.globals ? h.globals() : null;
      if (g && name in g) return { found: true, value: g[name] };
      if (h.stdlib && h.stdlib[name]) return { found: true, value: h.stdlib[name] };
      var so = g ? g.game : null;
      if (so != null) { try { if (name in so) return { found: true, value: getField(so, name) }; } catch (e) { /* ignore */ } }
      if (h.resolveClass) { var c = h.resolveClass(name); if (c) return { found: true, value: c }; }
      if (h.enums) { var ek = Object.keys(h.enums); for (var i = 0; i < ek.length; i++) if (ek[i] === name || ek[i].slice(-(name.length + 1)) === '.' + name) return { found: true, value: h.enums[ek[i]] }; }
    }
    if (name === 'Math') return { found: true, value: Math };
    if (name === 'Std') return { found: true, value: root.Std || stdShim() };
    return { found: false };
  }
  function stdShim() {
    return { int: function (x) { return x | 0; }, string: function (x) { return String(x); }, parseInt: function (s) { var r = parseInt(s); return isNaN(r) ? null : r; }, parseFloat: function (s) { var r = parseFloat(s); return isNaN(r) ? NaN : r; }, random: function (x) { return Math.floor(Math.random() * x); }, isOfType: function () { return false; } };
  }

  function getField(o, name) {
    if (o === null || o === undefined) throw new HxError('Null access: .' + name);
    if (typeof o === 'string') {
      if (name === 'length') return o.length;
      var sf = o[name]; if (typeof sf === 'function') return sf.bind(o); return sf;
    }
    if (Array.isArray(o)) {
      switch (name) {
        case 'length': return o.length;
        case 'remove': return function (x) { var i = o.indexOf(x); if (i < 0) return false; o.splice(i, 1); return true; };
        case 'contains': return function (x) { return o.indexOf(x) >= 0; };
        case 'insert': return function (pos, x) { o.splice(pos, 0, x); };
        case 'copy': return function () { return o.slice(); };
        case 'iterator': return function () { var i = 0; return { hasNext: function () { return i < o.length; }, next: function () { return o[i++]; } }; };
        case 'resize': return function (n) { o.length = n; };
        case 'sort': return function (f) { o.sort(function (a, b) { return f(a, b); }); };
        case 'filter': return function (f) { return o.filter(function (x) { return f(x); }); };
        case 'map': return function (f) { return o.map(function (x) { return f(x); }); };
        case 'indexOf': return function (x, from) { return o.indexOf(x, from); };
      }
      var af = o[name]; if (typeof af === 'function') return af.bind(o); return af;
    }
    if (typeof o === 'number' || typeof o === 'boolean') { var pf = o[name]; return typeof pf === 'function' ? pf.bind(o) : pf; }
    var props = o.__properties__;
    if (props && props['get_' + name]) return o[props['get_' + name]]();
    var v = o[name];
    if (v === undefined) { var gm = o['get_' + name]; if (typeof gm === 'function' && !(name in o)) return gm.call(o); }
    return v;
  }
  function setField(o, name, value) {
    if (o === null || o === undefined) throw new HxError('Null access: .' + name + ' = ...');
    var props = o.__properties__;
    if (props && props['set_' + name]) { o[props['set_' + name]](value); return value; }
    o[name] = value; return value;
  }
  function callMethod(o, name, args) {
    if (o === null || o === undefined) throw new HxError('Null access: .' + name + '()');
    var f = getField(o, name);
    if (typeof f !== 'function') throw new HxError('Field ' + name + ' is not a function');
    if (typeof o === 'string' || Array.isArray(o) || typeof o === 'number') return f.apply(null, args);
    return f.apply(o, args);
  }

  function makeFunction(it, node, scope) {
    var fn = function () {
      var s = new Scope(scope);
      for (var i = 0; i < node.params.length; i++) {
        var p = node.params[i], v = arguments[i];
        if (v === undefined && p.def) v = evalNode(it, p.def, s);
        s.vars[p.name] = v === undefined ? null : v;
      }
      try {
        var r = evalNode(it, node.body, s);
        return node.arrow && node.body.t !== 'block' ? r : undefined;
      } catch (e) { if (e instanceof ReturnSig) return e.value; throw e; }
    };
    return fn;
  }

  function truthy(v) { return v !== false && v !== null && v !== undefined && v !== 0 && v !== '' ? true : (v === '' || v === 0 ? false : false); }
  function cond(v) { return v === true; }

  function evalNode(it, n, scope) {
    switch (n.t) {
      case 'const': return n.v;
      case 'paren': return evalNode(it, n.e, scope);
      case 'istr': { var s = ''; for (var i = 0; i < n.parts.length; i++) { var p = n.parts[i]; s += p.s !== undefined ? p.s : String(evalNode(it, p.e, scope)); } return s; }
      case 'id': return lookupVar(it, n, scope);
      case 'block': {
        var inner = n.top ? scope : new Scope(scope), last;
        // hoist function declarations
        for (var h = 0; h < n.body.length; h++) if (n.body[h].t === 'funcdecl') inner.vars[n.body[h].name] = makeFunction(it, n.body[h].fn, inner);
        for (var k = 0; k < n.body.length; k++) last = evalNode(it, n.body[k], inner);
        return last;
      }
      case 'funcdecl': return undefined; // hoisted
      case 'expr': it.lastLine = n.line; return evalNode(it, n.e, scope);
      case 'var': {
        for (var d = 0; d < n.decls.length; d++) {
          var dv = n.decls[d], val = dv.init ? evalNode(it, dv.init, scope) : null;
          scope.vars[dv.name] = val;
        }
        return undefined;
      }
      case 'import': {
        var path = n.path, last2 = path[path.length - 1];
        if (last2 === '*') return undefined;
        var full = path.join('.'), cls = it.host && it.host.classes ? it.host.classes[full] : null;
        if (!cls && it.host && it.host.resolveClass) cls = it.host.resolveClass(full);
        if (!cls && it.host && it.host.enums) cls = it.host.enums[full];
        if (!cls) { var rr = resolveName(it, last2); if (rr.found) cls = rr.value; }
        if (cls) it.imports[n.alias || last2] = cls;
        return undefined;
      }
      case 'func': { var f = makeFunction(it, n, scope); if (n.name && !n.arrow) { scope.vars[n.name] = f; } return f; }
      case 'if': {
        if (cond(evalNode(it, n.c, scope))) return evalNode(it, n.a, scope);
        return n.b ? evalNode(it, n.b, scope) : undefined;
      }
      case 'cond': return cond(evalNode(it, n.c, scope)) ? evalNode(it, n.a, scope) : evalNode(it, n.b, scope);
      case 'while': {
        while (cond(evalNode(it, n.c, scope))) {
          try { evalNode(it, n.body, scope); } catch (e) { if (e === BRK) break; if (e === CNT) continue; throw e; }
        }
        return undefined;
      }
      case 'dowhile': {
        do { try { evalNode(it, n.body, scope); } catch (e) { if (e === BRK) break; if (e === CNT) continue; throw e; } } while (cond(evalNode(it, n.c, scope)));
        return undefined;
      }
      case 'for': return evalFor(it, n, scope);
      case 'return': throw new ReturnSig(n.e ? evalNode(it, n.e, scope) : undefined);
      case 'break': throw BRK;
      case 'continue': throw CNT;
      case 'throw': throw new Thrown(evalNode(it, n.e, scope));
      case 'try': {
        try { return evalNode(it, n.body, scope); }
        catch (e) {
          if (e === BRK || e === CNT || e instanceof ReturnSig) throw e;
          var val = e instanceof Thrown ? e.value : (e instanceof HxError ? e.message : (e && e.message !== undefined ? e.message : e));
          if (!n.catches.length) throw e;
          var cs = new Scope(scope); cs.vars[n.catches[0].name] = val;
          return evalNode(it, n.catches[0].body, cs);
        } finally { if (n.fin) evalNode(it, n.fin, scope); }
      }
      case 'switch': return evalSwitch(it, n, scope);
      case 'array': return n.items.map(function (x) { return evalNode(it, x, scope); });
      case 'map': {
        var m, keys = n.items.map(function (x) { return evalNode(it, x.k, scope); });
        var mk = it.host && it.host.classes ? (typeof keys[0] === 'number' ? it.host.classes['haxe.ds.IntMap'] : it.host.classes['haxe.ds.StringMap']) : null;
        if (!mk) throw new HxError('Map literals are not available');
        m = new mk();
        for (var q = 0; q < n.items.length; q++) m.set(keys[q], evalNode(it, n.items[q].v, scope));
        return m;
      }
      case 'object': { var o = {}; for (var fi = 0; fi < n.fields.length; fi++) o[n.fields[fi].k] = evalNode(it, n.fields[fi].v, scope); return o; }
      case 'new': return evalNew(it, n, scope);
      case 'un': {
        var u = evalNode(it, n.e, scope);
        switch (n.op) { case '!': return !u; case '-': return -u; case '~': return ~u; case '+': return +u; }
        return u;
      }
      case 'bin': return evalBin(it, n, scope);
      case 'is': { var v0 = evalNode(it, n.e, scope), r = resolveName(it, n.type.split('.').pop()); if (!r.found) return false; try { return root.__isOfType ? root.__isOfType(v0, r.value) : (v0 instanceof r.value); } catch (e2) { return false; } }
      case 'assign': return evalAssign(it, n, scope);
      case 'incdec': {
        var cur = evalNode(it, n.e, scope), nv = n.op === '++' ? cur + 1 : cur - 1;
        assignTo(it, n.e, nv, scope);
        return n.pre ? nv : cur;
      }
      case 'field': {
        var ob = evalNode(it, n.o, scope);
        if (n.safe && (ob === null || ob === undefined)) return null;
        return getField(ob, n.name);
      }
      case 'index': {
        var oo = evalNode(it, n.o, scope), ix = evalNode(it, n.i, scope);
        if (isHaxeMapObj(oo)) return oo.get(ix);
        if (oo === null || oo === undefined) throw new HxError('Null access: [...]');
        return oo[ix];
      }
      case 'call': return evalCall(it, n, scope);
    }
    throw new HxError('unknown node ' + n.t);
  }

  function lookupVar(it, n, scope) {
    var name = n.name;
    var s = scope.lookup(name);
    if (s) return s.vars[name];
    if (name === 'this') return it.host && it.host.globals ? it.host.globals().game : null;
    var r = resolveName(it, name);
    if (r.found) return r.value;
    if (name === 'trace') return function () { var a = Array.prototype.slice.call(arguments).map(function (x) { return x === null || x === undefined ? 'null' : String(x); }); (it.host && it.host.log || console.log)(a.join(' ')); };
    throw new HxError('Unknown variable: ' + name, n.line);
  }

  function evalFor(it, n, scope) {
    var iterExpr = n.it, iter;
    if (iterExpr.t === 'bin' && iterExpr.op === '...') {
      var a = evalNode(it, iterExpr.l, scope), b = evalNode(it, iterExpr.r, scope);
      for (var i = a; i < b; i++) {
        var s = new Scope(scope); s.vars[n.v] = i;
        try { evalNode(it, n.body, s); } catch (e) { if (e === BRK) break; if (e === CNT) continue; throw e; }
      }
      return undefined;
    }
    iter = evalNode(it, iterExpr, scope);
    if (iter === null || iter === undefined) throw new HxError('Null iterator', n.line);
    var list;
    if (Array.isArray(iter)) list = iter;
    else if (isHaxeMapObj(iter) && n.k) {
      var ks = iter.keys(), keyArr = []; while (ks.hasNext()) keyArr.push(ks.next());
      for (var ki = 0; ki < keyArr.length; ki++) {
        var sm = new Scope(scope); sm.vars[n.k] = keyArr[ki]; sm.vars[n.v] = iter.get(keyArr[ki]);
        try { evalNode(it, n.body, sm); } catch (e2) { if (e2 === BRK) break; if (e2 === CNT) continue; throw e2; }
      }
      return undefined;
    } else if (typeof iter.iterator === 'function') {
      var iterator = iter.iterator(); list = [];
      while (iterator.hasNext()) list.push(iterator.next());
    } else if (typeof iter.hasNext === 'function') { list = []; while (iter.hasNext()) list.push(iter.next()); }
    else if (typeof iter === 'string') list = iter.split('');
    else throw new HxError('Cannot iterate over this value', n.line);
    for (var j = 0; j < list.length; j++) {
      var s2 = new Scope(scope); s2.vars[n.v] = list[j];
      try { evalNode(it, n.body, s2); } catch (e3) { if (e3 === BRK) break; if (e3 === CNT) continue; throw e3; }
    }
    return undefined;
  }

  function evalSwitch(it, n, scope) {
    var subj = evalNode(it, n.subj, scope);
    for (var i = 0; i < n.cases.length; i++) {
      var c = n.cases[i];
      for (var j = 0; j < c.vals.length; j++) {
        var pat = c.vals[j], ok;
        if (pat.t === 'wild') ok = true;
        else ok = (evalNode(it, pat, scope) == subj);
        if (ok && c.guard && !cond(evalNode(it, c.guard, scope))) ok = false;
        if (ok) return evalNode(it, c.body, scope);
      }
    }
    return n.def ? evalNode(it, n.def, scope) : undefined;
  }

  function evalNew(it, n, scope) {
    var args = n.args.map(function (a) { return evalNode(it, a, scope); });
    var name = n.cls.split('.').pop();
    if (name === 'Array') return [];
    if (name === 'Map' || name === 'StringMap' || name === 'IntMap' || name === 'ObjectMap') {
      var classes = it.host.classes, g = n.generic || '';
      var cn = name === 'IntMap' ? 'haxe.ds.IntMap' : name === 'ObjectMap' ? 'haxe.ds.ObjectMap' : name === 'StringMap' ? 'haxe.ds.StringMap' : (/^Int\b/.test(g) ? 'haxe.ds.IntMap' : (/^String\b/.test(g) || !g) ? 'haxe.ds.StringMap' : 'haxe.ds.ObjectMap');
      return new classes[cn]();
    }
    var r = n.cls.indexOf('.') >= 0 ? { found: true, value: (it.host.classes[n.cls] || (it.host.resolveClass && it.host.resolveClass(n.cls))) } : resolveName(it, name);
    if (!r.found || !r.value) throw new HxError('Class not found: ' + n.cls, n.line);
    var C = r.value;
    if (/^(FlxSprite|FlxText|FlxObject|FlxSpriteGroup|FlxBackdrop|FlxBar|FlxButton)$/.test(name)) { // Haxe converts numeric strings for Float params; JS does not
      for (var ci = 0; ci < 2 && ci < args.length; ci++) if (typeof args[ci] === 'string' && args[ci].trim() !== '' && !isNaN(Number(args[ci]))) args[ci] = Number(args[ci]);
    }
    return new (Function.prototype.bind.apply(C, [null].concat(args)))();
  }

  function evalCall(it, n, scope) {
    var args = n.args.map(function (a) { return evalNode(it, a, scope); });
    var f = n.f;
    if (f.t === 'field') {
      var o = evalNode(it, f.o, scope);
      if (f.safe && (o === null || o === undefined)) return null;
      try { return callMethod(o, f.name, args); }
      catch (e) { if (e instanceof HxError && !e.line) e.message = 'line ' + (f.line || it.lastLine) + ': ' + e.message; throw e; }
    }
    var fn = evalNode(it, f, scope);
    if (typeof fn !== 'function') throw new HxError('Not a function: ' + (f.name || '?'), n.line);
    return fn.apply(null, args);
  }

  function arith(op, a, b) {
    switch (op) {
      case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b; case '%': return a % b;
      case '&': return a & b; case '|': return a | b; case '^': return a ^ b; case '<<': return a << b; case '>>': return a >> b; case '>>>': return a >>> b;
    }
  }
  function evalBin(it, n, scope) {
    var op = n.op;
    if (op === '&&') return cond(evalNode(it, n.l, scope)) && cond(evalNode(it, n.r, scope));
    if (op === '||') return cond(evalNode(it, n.l, scope)) || cond(evalNode(it, n.r, scope));
    if (op === '??') { var l0 = evalNode(it, n.l, scope); return (l0 === null || l0 === undefined) ? evalNode(it, n.r, scope) : l0; }
    var a = evalNode(it, n.l, scope), b = evalNode(it, n.r, scope);
    switch (op) {
      case '==': return a == b; case '!=': return a != b;
      case '<': return a < b; case '>': return a > b; case '<=': return a <= b; case '>=': return a >= b;
      case '...': throw new HxError('range outside of for', n.line);
    }
    if (op === '+' && (a === null || b === null)) return String(a) + String(b);
    return arith(op, a, b);
  }

  function assignTo(it, target, value, scope) {
    switch (target.t) {
      case 'id': {
        var s = scope.lookup(target.name);
        if (s) { s.vars[target.name] = value; return value; }
        var h = it.host, g = h && h.globals ? h.globals() : null;
        if (g && g.game != null && target.name in g.game) { setField(g.game, target.name, value); return value; }
        it.globals.vars[target.name] = value; return value;
      }
      case 'field': { var o = evalNode(it, target.o, scope); setField(o, target.name, value); return value; }
      case 'index': {
        var oo = evalNode(it, target.o, scope), ix = evalNode(it, target.i, scope);
        if (isHaxeMapObj(oo)) { oo.set(ix, value); return value; }
        oo[ix] = value; return value;
      }
      case 'paren': return assignTo(it, target.e, value, scope);
    }
    throw new HxError('Invalid assignment target');
  }
  function evalAssign(it, n, scope) {
    var v;
    if (n.op === '=') v = evalNode(it, n.r, scope);
    else if (n.op === '??=') { var cur0 = evalNode(it, n.l, scope); if (cur0 !== null && cur0 !== undefined) return cur0; v = evalNode(it, n.r, scope); }
    else { var cur = evalNode(it, n.l, scope), rv = evalNode(it, n.r, scope), op = n.op.slice(0, -1); v = (op === '+' && (typeof cur === 'string' || typeof rv === 'string')) ? String(cur) + String(rv) : arith(op, cur, rv); }
    return assignTo(it, n.l, v, scope);
  }

  /* ------------------------------------------------------------ public API */
  function execute(it, text, name) {
    var ast;
    try { ast = new Parser(String(text)).parseProgram(); }
    catch (e) { if (e instanceof HxError) { e.message = (name || 'script') + ': ' + e.message; } throw e; }
    try { return evalNode(it, ast, it.globals); }
    catch (e2) { if (e2 instanceof ReturnSig) return e2.value; if (e2 instanceof Thrown) throw new HxError('Uncaught: ' + String(e2.value)); throw e2; }
  }
  function hasFunction(it, name) { return typeof it.globals.vars[name] === 'function'; }
  function callFunction(it, name, args) {
    var f = it.globals.vars[name];
    if (typeof f !== 'function') throw new HxError('Function not found: ' + name);
    try { return f.apply(null, args || []); }
    catch (e) { if (e instanceof Thrown) throw new HxError('Uncaught: ' + String(e.value)); throw e; }
  }
  function setVar(it, name, value) { it.globals.vars[name] = value; }
  function getVar(it, name) { return it.globals.vars[name]; }
  function addLibrary(it, name, pkg) {
    var full = pkg ? pkg + '.' + name : name, c = it.host && it.host.resolveClass ? it.host.resolveClass(full) : null;
    if (!c && it.host && it.host.enums) c = it.host.enums[full];
    if (c) it.imports[name] = c;
  }
  function runCode(it, code, vars, funcToRun, funcArgs, sc) {
    if (vars) for (var k in vars) it.globals.vars[k] = vars[k];
    var res = execute(it, code, sc ? sc.scriptName : 'runHaxeCode');
    if (funcToRun) return callFunction(it, funcToRun, funcArgs || []);
    return res;
  }

  root.PWHScript = { newInterp: newInterp, execute: execute, hasFunction: hasFunction, callFunction: callFunction, setVar: setVar, getVar: getVar, addLibrary: addLibrary, runCode: runCode, HxError: HxError, Parser: Parser };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.PWHScript;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
