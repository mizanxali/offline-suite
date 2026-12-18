// Pure parser and evaluator tests. No workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateSheet,
  formatNumber,
  formatValue,
  LIMITS,
  parseFormula,
  parseInput,
  rangeStats,
  type CellValue,
} from '../shared/formula';
import { parseRange } from '../shared/grid';

const calc = (cells: Record<string, string>) => evaluateSheet(cells);
const show = (cells: Record<string, string>, key: string) => formatValue(calc(cells).get(key) ?? { kind: 'empty' });
const one = (formula: string, cells: Record<string, string> = {}) => show({ ...cells, Z100: formula }, 'Z100');
const code = (v: CellValue | undefined) => (v?.kind === 'error' ? v.code : v?.kind);

test('precedence, associativity, unary signs and parentheses', () => {
  assert.equal(one('=1+2*3'), '7');
  assert.equal(one('=(1+2)*3'), '9');
  assert.equal(one('=10-4-3'), '3');
  assert.equal(one('=100/10/5'), '2');
  assert.equal(one('=2*3+4*5'), '26');
  assert.equal(one('=-2*3'), '-6');
  assert.equal(one('=--2'), '2');
  assert.equal(one('=-(1+2)*-(3)'), '9');
  assert.equal(one('=+5-+5'), '0');
  assert.equal(one('= 1.5e2 + .5 '), '150.5');
  assert.equal(one('=0.1+0.2'), '0.3');
  assert.equal(one('=1/3'), '0.3333333333');
});

test('cell references, case, $ markers, blanks and text', () => {
  const cells = { A1: '4', B2: '6', C3: 'hello' };
  assert.equal(one('=A1*b2', cells), '24');
  assert.equal(one('=$A$1+B$2', cells), '10');
  assert.equal(one('=D4+1', cells), '1', 'a blank cell is 0 in arithmetic');
  assert.equal(one('=D4', cells), '0');
  assert.equal(one('=C3', cells), 'hello', 'a bare reference shows text');
  assert.equal(code(calc({ ...cells, Z100: '=C3+1' }).get('Z100')), '#VALUE!');
});

test('ranges and functions', () => {
  const cells = { A1: '1', A2: '2', A3: '3', A4: 'note', B1: '10', B2: '', B3: '-5' };
  assert.equal(one('=SUM(A1:A4)', cells), '6', 'text in a range is skipped');
  assert.equal(one('=sum(A3:A1)', cells), '6', 'reversed corners');
  assert.equal(one('=SUM(A1:B3)', cells), '11');
  assert.equal(one('=AVERAGE(A1:A4)', cells), '2');
  assert.equal(one('=MIN(A1:B3)', cells), '-5');
  assert.equal(one('=MAX(A1:B3)', cells), '10');
  assert.equal(one('=COUNT(A1:B4)', cells), '5');
  assert.equal(one('=SUM(A1, 2*3, B1:B3)', cells), '12');
  assert.equal(one('=SUM(A4)', cells), '0', 'a referenced text cell is skipped');
  assert.equal(one('=MIN(C1:C9)', cells), '0');
  assert.equal(one('=SUM(A1:A3)/COUNT(A1:A3)', cells), '2');
  assert.equal(one('=SUM((A1+A2)*2, -A3)', cells), '3');
  assert.equal(code(calc({ Z1: '=AVERAGE(C1:C9)' }).get('Z1')), '#DIV/0!');
});

test('errors propagate, and COUNT ignores them', () => {
  const cells = { A1: '=1/0', A2: '5', A3: '=A1+1' };
  const v = calc({ ...cells, B1: '=SUM(A1:A2)', B2: '=COUNT(A1:A2)', B3: '=A2*2' });
  assert.equal(code(v.get('A1')), '#DIV/0!');
  assert.equal(code(v.get('A3')), '#DIV/0!');
  assert.equal(code(v.get('B1')), '#DIV/0!');
  assert.equal(formatValue(v.get('B2')!), '1');
  assert.equal(formatValue(v.get('B3')!), '10');
});

test('parse failures, bad references and unknown names are clear', () => {
  const cases: [string, string, RegExp][] = [
    ['=1+', '#PARSE!', /ends too early/],
    ['=(1+2', '#PARSE!', /Expected “\)”/],
    ['=1+2)', '#PARSE!', /Unexpected “\)” at position 5/],
    ['=1 # 2', '#PARSE!', /Unexpected “#” at position 4/],
    ['=', '#PARSE!', /empty/],
    ['=A1:B2', '#PARSE!', /only work inside SUM/],
    ['=A1+A1:B2', '#PARSE!', /only work inside/],
    ['=SUM()', '#PARSE!', /at least one argument/],
    ['=SUM(A1:)', '#PARSE!', /Expected a cell after “:”/],
    ['=SUM', '#PARSE!', /needs parentheses/],
    ['=AA1', '#REF!', /outside the sheet/],
    ['=A101', '#REF!', /outside the sheet \(A1:Z100\)/],
    ['=A0', '#REF!', /outside the sheet/],
    ['=SUM(A1:A500)', '#REF!', /A500 is outside/],
    ['=FOO(1)', '#NAME?', /Unknown function FOO/],
    ['=hello', '#NAME?', /Unknown name hello/],
    ['=B', '#NAME?', /like B1/],
    ['=1e999', '#NUM!', /too large/],
  ];
  for (const [input, want, message] of cases) {
    const p = parseFormula(input);
    assert.equal(p.ok, false, input);
    if (!p.ok) {
      assert.equal(p.code, want, input);
      assert.match(p.message, message, input);
    }
    const v = calc({ A1: input }).get('A1')!;
    assert.equal(code(v), want, input);
  }
});

test('cycles are reported, and only the cycle members are #CYCLE!', () => {
  const v = calc({
    A1: '=B1+1',
    B1: '=C1+1',
    C1: '=A1+1',
    D1: '=D1',
    E1: '=A1*2',
    F1: '=COUNT(A1:C1)',
    G1: '=SUM(G1:G2)',
    H1: '5',
    H2: '=H1*2',
  });
  for (const k of ['A1', 'B1', 'C1']) {
    const x = v.get(k)!;
    assert.equal(code(x), '#CYCLE!', k);
    assert.match((x as { message: string }).message, /Circular reference between A1, B1, C1/);
  }
  assert.match((v.get('D1') as { message: string }).message, /D1 refers to itself/);
  assert.equal(code(v.get('G1')), '#CYCLE!', 'a range that includes its own cell');
  assert.equal(code(v.get('E1')), '#CYCLE!', 'a dependent sees the error');
  assert.equal(formatValue(v.get('F1')!), '0', 'COUNT skips errors');
  assert.equal(formatValue(v.get('H2')!), '10', 'unrelated cells still calculate');
});

test('a 2,000-cell reference chain evaluates without recursion', () => {
  const cells: Record<string, string> = { A1: '1' };
  const cols = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  // Walk the grid column by column: A2 = A1+1, …, A100 = A99+1, B1 = A100+1, …
  let prev = 'A1';
  let count = 1;
  for (let c = 0; c < 20; c++)
    for (let r = 1; r <= 100; r++) {
      const key = cols[c] + r;
      if (key === 'A1') continue;
      cells[key] = `=${prev}+1`;
      prev = key;
      count++;
    }
  // The reverse direction, so the evaluator meets the longest chain first.
  const v = evaluateSheet(new Map(Object.entries(cells).reverse()));
  assert.equal(formatValue(v.get(prev)!), String(count));
});

test('limits: formula length, tokens, nesting, arguments and work', () => {
  const long = '=' + '1+'.repeat(200) + '1';
  let p = parseFormula(long);
  assert.equal(!p.ok && p.code, '#LIMIT!');
  assert.match(!p.ok ? p.message : '', /256 bytes/);

  p = parseFormula('=' + Array(70).fill('1').join('+'));
  assert.equal(!p.ok && p.code, '#LIMIT!');
  assert.match(!p.ok ? p.message : '', /tokens/);

  const nested = '='.concat('('.repeat(LIMITS.nesting + 1), '1', ')'.repeat(LIMITS.nesting + 1));
  p = parseFormula(nested);
  assert.equal(!p.ok && p.code, '#LIMIT!');
  assert.match(!p.ok ? p.message : '', /nest/);
  assert.equal(parseFormula('='.concat('('.repeat(20), '1', ')'.repeat(20))).ok, true);
  assert.equal(!parseFormula('=' + '-'.repeat(40) + '1').ok, true, 'unary chains count as nesting');

  p = parseFormula('=SUM(' + Array(31).fill('1').join(',') + ')');
  assert.equal(!p.ok && p.code, '#LIMIT!');

  // 200 sums over A1:X100 cost 200 × 2,400 reads to scan plus as many to evaluate: past 500,000.
  const heavy: Record<string, string> = {};
  for (let i = 1; i <= 100; i++) heavy['Y' + i] = '=SUM(A1:X100)';
  for (let i = 1; i <= 100; i++) heavy['Z' + i] = '=SUM(A1:X100)';
  const v = evaluateSheet(heavy);
  assert.equal(formatValue(v.get('Y1')!), '0');
  assert.equal(code(v.get('Z100')), '#LIMIT!');
  assert.match((v.get('Z100') as { message: string }).message, /500,000 cell reads/);
  // Deterministic: the same inputs limit the same cells.
  assert.deepEqual([...evaluateSheet(heavy)], [...v]);
});

test('inputs: numbers, text, apostrophes, blanks and formulas', () => {
  assert.deepEqual(parseInput(''), { kind: 'empty' });
  assert.deepEqual(parseInput('   '), { kind: 'empty' });
  assert.deepEqual(parseInput(' 42 '), { kind: 'number', value: 42 });
  assert.deepEqual(parseInput('-1.5e3'), { kind: 'number', value: -1500 });
  assert.deepEqual(parseInput("'007"), { kind: 'text', value: '007' });
  assert.deepEqual(parseInput('12 apples'), { kind: 'text', value: '12 apples' });
  assert.equal(parseInput('=A1').kind, 'formula');
  assert.equal(show({ A1: "'5", A2: '=SUM(A1)' }, 'A2'), '0');
  // Keys that are not canonical in-bounds addresses are ignored.
  assert.deepEqual([...evaluateSheet({ a1: '1', AA1: '2', A0: '3', A1: '4' }).keys()], ['A1']);
});

test('number display and range stats', () => {
  assert.equal(formatNumber(-0), '0');
  assert.equal(formatNumber(1234567), '1234567');
  assert.equal(formatNumber(2 / 3), '0.6666666667');
  assert.equal(formatNumber(1e20), '1e+20');
  assert.equal(formatNumber(1.5e-9), '1.5e-9');
  const values = evaluateSheet({ A1: '2', A2: '4', A3: 'x', B1: '=A1*3' });
  assert.deepEqual(rangeStats(parseRange('A1:B3')!, values), {
    sum: 12,
    count: 3,
    filled: 4,
    average: 4,
  });
});
