import {
  addrKey,
  COLS,
  compareKeys,
  cellKey,
  inBounds,
  MAX_CELL_BYTES,
  parseAddr,
  rangeSize,
  ROWS,
  utf8Bytes,
  type Addr,
  type Range,
} from './grid';

// A small, bounded spreadsheet formula language. Hand-written tokenizer and
// recursive-descent parser, then a whole-sheet evaluator that orders cells by
// their dependencies (iterative Tarjan SCC), so long reference chains never
// recurse and every cycle is found. Pure and deterministic: equal cell inputs
// give equal values on every device.
//
//   formula := '=' expr
//   expr    := term (('+' | '-') term)*
//   term    := unary (('*' | '/') unary)*
//   unary   := ('+' | '-') unary | primary
//   primary := NUMBER | REF | FUNC '(' arg (',' arg)* ')' | '(' expr ')'
//   arg     := REF ':' REF | expr
//   FUNC    := SUM | AVERAGE | MIN | MAX | COUNT   (case-insensitive)
//   REF     := [$]COL[$]ROW within A1:Z100

export type ErrorCode =
  | '#PARSE!'
  | '#REF!'
  | '#NAME?'
  | '#CYCLE!'
  | '#DIV/0!'
  | '#VALUE!'
  | '#NUM!'
  | '#LIMIT!';
export type CellValue =
  | { kind: 'empty' }
  | { kind: 'number'; value: number }
  | { kind: 'text'; value: string }
  | { kind: 'error'; code: ErrorCode; message: string };

export const LIMITS = {
  /** Formula length in UTF-8 bytes, the same as any cell input. */
  formulaBytes: MAX_CELL_BYTES,
  /** Tokens per formula. */
  tokens: 128,
  /** Nested parentheses, unary signs and function calls per formula. */
  nesting: 32,
  /** Arguments per function call. */
  args: 30,
  /** Cell reads (dependency scan plus evaluation) per whole-sheet recalculation. */
  work: 500_000,
} as const;

export const FUNCTIONS = ['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT'] as const;
export type Fn = (typeof FUNCTIONS)[number];

export type Node =
  | { t: 'num'; v: number }
  | { t: 'ref'; a: Addr }
  | { t: 'range'; range: Range }
  | { t: 'unary'; op: '+' | '-'; e: Node }
  | { t: 'bin'; op: '+' | '-' | '*' | '/'; a: Node; b: Node }
  | { t: 'call'; fn: Fn; args: Node[] };

export type Parsed =
  | { ok: true; ast: Node; refs: Addr[]; ranges: Range[] }
  | { ok: false; code: ErrorCode; message: string };

const EMPTY: CellValue = { kind: 'empty' };
export const err = (code: ErrorCode, message: string): CellValue => ({ kind: 'error', code, message });
const num = (value: number): CellValue => ({ kind: 'number', value });

class FormulaError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// Tokens

type Op = '+' | '-' | '*' | '/' | '(' | ')' | ',' | ':';
type Tok =
  | { k: 'num'; v: number; at: number }
  | { k: 'ref'; a: Addr; at: number }
  | { k: 'fn'; name: string; at: number }
  | { k: 'op'; v: Op; at: number }
  | { k: 'end'; at: number };

const NUMBER = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/;
const WORD = /^\$?[A-Za-z]+\$?[0-9]*/;
const REF = /^\$?[A-Za-z]{1,3}\$?[0-9]{1,7}$/;

// `offset` is the column of body[0] in the whole input, for 1-based positions.
function tokenize(body: string, offset: number): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    const at = i + offset;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (out.length >= LIMITS.tokens)
      throw new FormulaError('#LIMIT!', `Formulas are limited to ${LIMITS.tokens} tokens.`);
    const rest = body.slice(i);
    const n = NUMBER.exec(rest);
    if (n) {
      const v = Number(n[0]);
      if (!Number.isFinite(v)) throw new FormulaError('#NUM!', `${n[0]} is too large.`);
      out.push({ k: 'num', v, at });
      i += n[0].length;
      continue;
    }
    const w = WORD.exec(rest);
    if (w) {
      const word = w[0];
      i += word.length;
      let j = i;
      while (body[j] === ' ') j++;
      if (body[j] === '(') {
        const name = word.toUpperCase();
        if (!(FUNCTIONS as readonly string[]).includes(name))
          throw new FormulaError(
            '#NAME?',
            `Unknown function ${word}. Use ${FUNCTIONS.join(', ')}.`,
          );
        out.push({ k: 'fn', name, at });
      } else if (REF.test(word)) {
        const a = parseAddr(word)!;
        if (!inBounds(a))
          throw new FormulaError(
            '#REF!',
            `${word.toUpperCase()} is outside the sheet (A1:${addrKey({ r: ROWS - 1, c: COLS - 1 })}).`,
          );
        out.push({ k: 'ref', a, at });
      } else if ((FUNCTIONS as readonly string[]).includes(word.toUpperCase())) {
        throw new FormulaError('#PARSE!', `${word.toUpperCase()} needs parentheses, like ${word.toUpperCase()}(A1:A5).`);
      } else {
        const hint = /^[A-Za-z]{1,2}$/.test(word) ? ` Cells need a row number, like ${word.toUpperCase()}1.` : '';
        throw new FormulaError('#NAME?', `Unknown name ${word}.${hint}`);
      }
      continue;
    }
    if ('+-*/(),:'.includes(ch)) {
      out.push({ k: 'op', v: ch as Op, at });
      i++;
      continue;
    }
    throw new FormulaError('#PARSE!', `Unexpected “${ch}” at position ${at}.`);
  }
  out.push({ k: 'end', at: body.length + offset });
  return out;
}

// Parser

const describe = (t: Tok) =>
  t.k === 'end'
    ? 'end of formula'
    : t.k === 'op'
      ? `“${t.v}” at position ${t.at}`
      : t.k === 'num'
        ? `number at position ${t.at}`
        : t.k === 'fn'
          ? `${t.name} at position ${t.at}`
          : `${addrKey(t.a)} at position ${t.at}`;

class Parser {
  private i = 0;
  private depth = 0;
  constructor(private toks: Tok[]) {}
  private peek() {
    return this.toks[this.i];
  }
  private next() {
    return this.toks[this.i++];
  }
  private isOp(v: Op) {
    const t = this.peek();
    return t.k === 'op' && t.v === v;
  }
  private expect(v: Op) {
    const t = this.next();
    if (t.k !== 'op' || t.v !== v)
      throw new FormulaError('#PARSE!', `Expected “${v}” but found ${describe(t)}.`);
  }
  private enter() {
    if (++this.depth > LIMITS.nesting)
      throw new FormulaError('#LIMIT!', `Formulas can nest at most ${LIMITS.nesting} levels.`);
  }
  formula(): Node {
    const e = this.expr();
    const t = this.peek();
    if (t.k !== 'end') {
      if (t.k === 'op' && t.v === ':')
        throw new FormulaError(
          '#PARSE!',
          `Ranges like A1:B5 only work inside ${FUNCTIONS.join(', ')}.`,
        );
      throw new FormulaError('#PARSE!', `Unexpected ${describe(t)}.`);
    }
    return e;
  }
  private expr(): Node {
    let a = this.term();
    while (this.isOp('+') || this.isOp('-')) {
      const op = (this.next() as { v: '+' | '-' }).v;
      a = { t: 'bin', op, a, b: this.term() };
    }
    return a;
  }
  private term(): Node {
    let a = this.unary();
    while (this.isOp('*') || this.isOp('/')) {
      const op = (this.next() as { v: '*' | '/' }).v;
      a = { t: 'bin', op, a, b: this.unary() };
    }
    return a;
  }
  private unary(): Node {
    if (this.isOp('+') || this.isOp('-')) {
      this.enter();
      const op = (this.next() as { v: '+' | '-' }).v;
      const e = this.unary();
      this.depth--;
      return { t: 'unary', op, e };
    }
    return this.primary();
  }
  private primary(): Node {
    const t = this.next();
    if (t.k === 'num') return { t: 'num', v: t.v };
    if (t.k === 'ref') return { t: 'ref', a: t.a };
    if (t.k === 'fn') {
      this.enter();
      this.expect('(');
      const args: Node[] = [];
      if (this.isOp(')'))
        throw new FormulaError('#PARSE!', `${t.name} needs at least one argument.`);
      for (;;) {
        if (args.length >= LIMITS.args)
          throw new FormulaError('#LIMIT!', `${t.name} takes at most ${LIMITS.args} arguments.`);
        args.push(this.arg());
        if (this.isOp(',')) {
          this.next();
          continue;
        }
        this.expect(')');
        break;
      }
      this.depth--;
      return { t: 'call', fn: t.name as Fn, args };
    }
    if (t.k === 'op' && t.v === '(') {
      this.enter();
      const e = this.expr();
      this.expect(')');
      this.depth--;
      return e;
    }
    throw new FormulaError(
      '#PARSE!',
      t.k === 'end'
        ? 'The formula ends too early.'
        : `Expected a number, cell, function or “(” but found ${describe(t)}.`,
    );
  }
  private arg(): Node {
    const t = this.peek(),
      colon = this.toks[this.i + 1];
    if (t.k === 'ref' && colon.k === 'op' && colon.v === ':') {
      this.i += 2;
      const b = this.next();
      if (b.k !== 'ref')
        throw new FormulaError('#PARSE!', `Expected a cell after “:” but found ${describe(b)}.`);
      return {
        t: 'range',
        range: {
          r0: Math.min(t.a.r, b.a.r),
          c0: Math.min(t.a.c, b.a.c),
          r1: Math.max(t.a.r, b.a.r),
          c1: Math.max(t.a.c, b.a.c),
        },
      };
    }
    return this.expr();
  }
}

function collect(node: Node, refs: Addr[], ranges: Range[]) {
  // Iterative, though nesting is already bounded.
  const stack = [node];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.t === 'ref') refs.push(n.a);
    else if (n.t === 'range') ranges.push(n.range);
    else if (n.t === 'unary') stack.push(n.e);
    else if (n.t === 'bin') stack.push(n.b, n.a);
    else if (n.t === 'call') stack.push(...[...n.args].reverse());
  }
}

/** Parses a formula. `input` may include the leading `=`. */
export function parseFormula(input: string): Parsed {
  const body = input.startsWith('=') ? input.slice(1) : input;
  const offset = input.length - body.length + 1;
  try {
    if (utf8Bytes(input) > LIMITS.formulaBytes)
      throw new FormulaError('#LIMIT!', `Formulas are limited to ${LIMITS.formulaBytes} bytes.`);
    if (!body.trim()) throw new FormulaError('#PARSE!', 'The formula is empty.');
    const ast = new Parser(tokenize(body, offset)).formula();
    const refs: Addr[] = [],
      ranges: Range[] = [];
    collect(ast, refs, ranges);
    return { ok: true, ast, refs, ranges };
  } catch (e) {
    if (e instanceof FormulaError) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

// Cell inputs

export type Input =
  | { kind: 'empty' }
  | { kind: 'number'; value: number }
  | { kind: 'text'; value: string }
  | { kind: 'formula'; parsed: Parsed };

const NUMERIC = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/**
 * Interprets what a person typed: blank, a number, `=formula`, or text. A
 * leading apostrophe forces text, so `'007` stays `007`.
 */
export function parseInput(raw: string): Input {
  const s = raw.trim();
  if (!s) return { kind: 'empty' };
  if (s.startsWith("'")) return { kind: 'text', value: raw.trimStart().slice(1) };
  if (s.startsWith('=')) return { kind: 'formula', parsed: parseFormula(s) };
  if (NUMERIC.test(s)) {
    const value = Number(s);
    if (Number.isFinite(value)) return { kind: 'number', value };
  }
  return { kind: 'text', value: raw };
}
export const isFormula = (raw: string) => raw.trim().startsWith('=');

// Evaluation

export type Lookup = (a: Addr) => CellValue;
type Budget = { left: number };

const overBudget = () =>
  err('#LIMIT!', `This sheet needs more than ${LIMITS.work.toLocaleString('en-US')} cell reads to calculate.`);

function toNumber(v: CellValue): CellValue {
  if (v.kind === 'number' || v.kind === 'error') return v;
  if (v.kind === 'empty') return num(0);
  return err('#VALUE!', `“${v.value}” is text, not a number.`);
}
function finite(n: number): CellValue {
  return Number.isFinite(n) ? num(n) : err('#NUM!', 'The result is too large.');
}

/** Evaluates one formula against `get`. Depth is bounded by `LIMITS.nesting`. */
export function evaluate(node: Node, get: Lookup, budget: Budget = { left: LIMITS.work }): CellValue {
  switch (node.t) {
    case 'num':
      return num(node.v);
    case 'ref': {
      if (--budget.left < 0) return overBudget();
      const v = get(node.a);
      return v.kind === 'empty' ? num(0) : v;
    }
    case 'range':
      return err('#VALUE!', 'A range only works inside a function.');
    case 'unary': {
      const v = toNumber(evaluate(node.e, get, budget));
      if (v.kind !== 'number') return v;
      return num(node.op === '-' ? -v.value : v.value);
    }
    case 'bin': {
      const a = toNumber(evaluate(node.a, get, budget));
      if (a.kind !== 'number') return a;
      const b = toNumber(evaluate(node.b, get, budget));
      if (b.kind !== 'number') return b;
      if (node.op === '+') return finite(a.value + b.value);
      if (node.op === '-') return finite(a.value - b.value);
      if (node.op === '*') return finite(a.value * b.value);
      if (b.value === 0) return err('#DIV/0!', 'Division by zero.');
      return finite(a.value / b.value);
    }
    case 'call':
      return call(node.fn, node.args, get, budget);
  }
}

function call(fn: Fn, args: Node[], get: Lookup, budget: Budget): CellValue {
  const count = fn === 'COUNT';
  const nums: number[] = [];
  for (const arg of args) {
    if (arg.t === 'ref' || arg.t === 'range') {
      // Cells referenced directly: numbers count, text and blanks are skipped.
      const { r0, c0, r1, c1 } =
        arg.t === 'ref' ? { r0: arg.a.r, c0: arg.a.c, r1: arg.a.r, c1: arg.a.c } : arg.range;
      for (let r = r0; r <= r1; r++)
        for (let c = c0; c <= c1; c++) {
          if (--budget.left < 0) return overBudget();
          const v = get({ r, c });
          if (v.kind === 'number') nums.push(v.value);
          else if (v.kind === 'error' && !count) return v;
        }
    } else {
      const v = evaluate(arg, get, budget);
      if (v.kind === 'number') nums.push(v.value);
      else if (count) continue;
      else if (v.kind === 'error') return v;
      else return toNumber(v);
    }
  }
  switch (fn) {
    case 'COUNT':
      return num(nums.length);
    case 'SUM':
      return finite(nums.reduce((s, n) => s + n, 0));
    case 'AVERAGE':
      return nums.length
        ? finite(nums.reduce((s, n) => s + n, 0) / nums.length)
        : err('#DIV/0!', 'AVERAGE has no numbers to average.');
    case 'MIN':
      return num(nums.length ? Math.min(...nums) : 0);
    case 'MAX':
      return num(nums.length ? Math.max(...nums) : 0);
  }
}

function literal(input: Input): CellValue {
  if (input.kind === 'number') return num(input.value);
  if (input.kind === 'text') return { kind: 'text', value: input.value };
  return EMPTY;
}

/**
 * Calculates every cell of a sheet from its raw inputs (`A1` → what was
 * typed). Keys that are not in-bounds canonical addresses are ignored. Cells
 * on a reference cycle become `#CYCLE!`; cells that depend on them see the
 * error. Work is bounded by `LIMITS.work` cell reads; formulas past it become
 * `#LIMIT!`. Blank inputs are omitted from the result.
 */
export function evaluateSheet(
  cells: ReadonlyMap<string, string> | Record<string, string>,
): Map<string, CellValue> {
  const entries = cells instanceof Map ? [...cells] : Object.entries(cells);
  const keys = entries
    .filter(([k, v]) => typeof v === 'string' && cellKey(k))
    .sort(([a], [b]) => compareKeys(a, b));
  const values = new Map<string, CellValue>();
  const parsed = new Map<string, Extract<Parsed, { ok: true }>>();
  for (const [key, raw] of keys) {
    const input = parseInput(raw);
    if (input.kind === 'empty') continue;
    if (input.kind !== 'formula') values.set(key, literal(input));
    else if (!input.parsed.ok) values.set(key, err(input.parsed.code, input.parsed.message));
    else parsed.set(key, input.parsed);
  }

  // Dependencies on other formula cells. Literals are already in `values`.
  const budget: Budget = { left: LIMITS.work };
  const deps = new Map<string, string[]>();
  for (const [key, p] of parsed) {
    const out = new Set<string>();
    let cost = p.refs.length;
    for (const range of p.ranges) cost += rangeSize(range);
    if (cost > budget.left) {
      budget.left = 0;
      values.set(key, overBudget());
      continue;
    }
    budget.left -= cost;
    for (const a of p.refs) {
      const k = addrKey(a);
      if (parsed.has(k)) out.add(k);
    }
    for (const { r0, c0, r1, c1 } of p.ranges)
      for (let r = r0; r <= r1; r++)
        for (let c = c0; c <= c1; c++) {
          const k = addrKey({ r, c });
          if (parsed.has(k)) out.add(k);
        }
    deps.set(key, [...out]);
  }
  for (const [key, list] of deps) deps.set(key, list.filter((k) => deps.has(k)));

  const get: Lookup = (a) => values.get(addrKey(a)) ?? EMPTY;
  for (const component of components(deps)) {
    const self = component.length === 1 && deps.get(component[0])!.includes(component[0]);
    if (component.length > 1 || self) {
      const members = component.sort(compareKeys);
      const message = self
        ? `${members[0]} refers to itself.`
        : `Circular reference between ${members.join(', ')}.`;
      for (const k of members) values.set(k, err('#CYCLE!', message));
      continue;
    }
    const key = component[0];
    values.set(key, evaluate(parsed.get(key)!.ast, get, budget));
  }
  return values;
}

/**
 * Strongly connected components of the dependency graph in dependency order
 * (a component comes after every component it depends on). Iterative Tarjan,
 * so a chain of thousands of references cannot overflow the stack.
 */
function components(deps: Map<string, string[]>): string[][] {
  const index = new Map<string, number>(),
    low = new Map<string, number>(),
    onStack = new Set<string>(),
    stack: string[] = [],
    out: string[][] = [];
  let next = 0;
  const visit = (v: string) => {
    index.set(v, next);
    low.set(v, next++);
    stack.push(v);
    onStack.add(v);
  };
  for (const root of deps.keys()) {
    if (index.has(root)) continue;
    visit(root);
    const work: [string, number][] = [[root, 0]];
    while (work.length) {
      const frame = work[work.length - 1];
      const v = frame[0],
        edges = deps.get(v)!;
      if (frame[1] < edges.length) {
        const w = edges[frame[1]++];
        if (!index.has(w)) {
          visit(w);
          work.push([w, 0]);
        } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
        continue;
      }
      work.pop();
      if (work.length) {
        const u = work[work.length - 1][0];
        low.set(u, Math.min(low.get(u)!, low.get(v)!));
      }
      if (low.get(v) === index.get(v)) {
        const component: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          component.push(w);
        } while (w !== v);
        out.push(component);
      }
    }
  }
  return out;
}

// Display

/** Up to 10 significant digits, so 0.1 + 0.2 shows 0.3. */
export function formatNumber(n: number) {
  if (Object.is(n, -0)) return '0';
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const rounded = Number(n.toPrecision(10));
  const abs = Math.abs(rounded);
  if (abs >= 1e15 || (abs > 0 && abs < 1e-6)) return rounded.toExponential(4).replace(/\.?0+e/, 'e');
  return String(rounded);
}
export function formatValue(v: CellValue) {
  if (v.kind === 'number') return formatNumber(v.value);
  if (v.kind === 'text') return v.value;
  if (v.kind === 'error') return v.code;
  return '';
}

/** Sum, count and average of the numbers in a range, for the status bar. */
export function rangeStats(range: Range, values: ReadonlyMap<string, CellValue>) {
  let sum = 0,
    count = 0,
    filled = 0;
  for (let r = range.r0; r <= range.r1; r++)
    for (let c = range.c0; c <= range.c1; c++) {
      const v = values.get(addrKey({ r, c }));
      if (!v) continue;
      filled++;
      if (v.kind === 'number') {
        sum += v.value;
        count++;
      }
    }
  return { sum, count, filled, average: count ? sum / count : null };
}
