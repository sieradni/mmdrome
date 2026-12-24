// Pins Equalizer APO's expression language: how tightly each operator holds,
// what counts as true, how a number is written into a line, and that no
// expression can hang the app.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluate, expressionFault, fillIn, isMet, type ApoScope, type ApoValue } from '../src/lib/eq/apoExpression'

const scope = (variables: Record<string, ApoValue> = {}): ApoScope => ({
  constants: { sampleRate: 48000, stage: 'post-mix', inputChannelCount: 2, outputChannelCount: 2 },
  variables: new Map(Object.entries(variables)),
})

function value(text: string, variables?: Record<string, ApoValue>): ApoValue {
  const result = evaluate(text, scope(variables))
  if ('problem' in result) assert.fail(`${text}: ${result.problem}`)
  return result.value
}

function problem(text: string, variables?: Record<string, ApoValue>): string {
  const result = evaluate(text, scope(variables))
  if (!('problem' in result)) assert.fail(`${text} gave ${JSON.stringify(result.value)}`)
  return result.problem
}

test('arithmetic: how tightly each operator holds', () => {
  const cases: [string, ApoValue][] = [
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['10 - 4 - 3', 3],
    ['1 / 2', 0.5],
    ['2 ^ 3 ^ 2', 512],
    ['-2 ^ 2', -4],
    ['2 ^ -1 * 4', 2],
    ['2 ^ 3!', 64],
    ['-3!', -6],
    ['3 != 4', true],
    ['6 & 3 | 8', 10],
    ['1 + 1 << 2', 8],
    ['-9 >> 1', -4],
    ['(int) 2.9 + 1', 3],
    ['(int) -2.9', -2],
    ['(float) true + 1', 2],
  ]
  for (const [text, expected] of cases) assert.equal(value(text), expected, text)
})

test('conditions: comparing, joining and choosing', () => {
  const cases: [string, ApoValue][] = [
    ['sampleRate == 48000', true],
    ['sampleRate >= 44100 and stage == "post-mix"', true],
    ['not true or true', true],
    ['not (true or true)', false],
    ['true or false and false', true],
    ['true xor false and false', true],
    ['1 < 2 == true', true],
    ['"b" > "a"', true],
    ['"1" == 1', false],
    ['"1" != 1', true],
    ['true && false || true', true],
    ['sampleRate > 96000 ? "high" : sampleRate > 44100 ? "usual" : "low"', 'usual'],
  ]
  for (const [text, expected] of cases) assert.equal(value(text), expected, text)
})

test('what is not needed is not calculated', () => {
  const variables = scope()
  assert.deepEqual(evaluate('false and (x = 1) == 1 ? 1 : 2', variables), { value: 2 })
  assert.deepEqual(evaluate('true or missing', variables), { value: true })
  assert.deepEqual(evaluate('true ? 1 : (x = 2)', variables), { value: 1 })
  assert.equal(variables.variables.has('x'), false)
})

test('functions and constants', () => {
  const cases: [string, number][] = [
    ['sin(pi / 2)', 1],
    ['ln(e)', 1],
    ['log(e)', 1],
    ['log10(1000)', 3],
    ['sqrt(2) ^ 2', 2],
    ['max(1, 5, 3) - min(4, 2)', 3],
    ['sum(1, 2, 3)', 6],
    ['atan2(1, 1) * 4', Math.PI],
    ['fmod(7, 4)', 3],
    ['remainder(7, 4)', -1],
    ['remainder(6, 4)', -2],
    ['strlen("four")', 4],
    ['str2dbl("-6.5 dB")', -6.5],
    ['sizeof({1, 2, 3})', 3],
    ['{10, 20, 30}[1]', 20],
    ['0x1F + 0b101', 36],
    ['.5 + 5. + 1e-1', 5.6],
  ]
  for (const [text, expected] of cases) assert.ok(Math.abs((value(text) as number) - expected) < 1e-12, text)
})

test('texts are joined, and searched with a pattern', () => {
  assert.equal(value('"room " + 48000 / 1000 + "k.wav"'), 'room 48k.wav')
  assert.equal(value('"a" // "b"'), 'ab')
  assert.equal(value(String.raw`"C:\\eq\\\"x\""`), String.raw`C:\eq\"x"`)
  assert.equal(value('toupper("Usb") + tolower("DAC")'), 'USBdac')
  assert.deepEqual(value('regexSearch("(\\\\w+)-(mix)", stage)'), ['post-mix', 'post', 'mix'])
  assert.deepEqual(value('regexSearch("pre", stage)'), [])
  assert.equal(value('regexReplace("m.x", stage, "stage")'), 'post-stage')
})

test('names keep their value, and the last expression is the result', () => {
  const kept = scope()
  assert.deepEqual(evaluate('a = 3; b = a * 2', kept), { value: 6 })
  assert.deepEqual(evaluate('b += a # nine', kept), { value: 9 })
  assert.deepEqual([...kept.variables], [['a', 3], ['b', 9]])
  // Capitals make another name, and names of JavaScript are nothing special.
  assert.match(problem('A + 1', { a: 1 }), /"A" has no value/)
  assert.equal(value('constructor = 2; constructor + 1'), 3)
})

test('a wrongly written expression does nothing at all', () => {
  const kept = scope()
  assert.ok('problem' in evaluate('a = 3; b = )', kept))
  assert.equal(kept.variables.size, 0)
})

test('every problem says what is wrong', () => {
  const cases: [string, RegExp][] = [
    ['', /nothing to calculate/],
    ['1 +', /missing at the end/],
    ['(1 + 2', /missing at the end/],
    ['1 2', /"2" does not fit/],
    ['and 1', /"and" does not fit/],
    ['0,5', /decimals with a point/],
    ['`a`', /"`" does not fit/],
    ['"open', /not closed/],
    [String.raw`"C:\eq"`, /backslash/],
    ['cutoff + 1', /"cutoff" has no value/],
    ['sampleRate = 48000', /cannot be changed. Write ==/],
    ['3 = 4', /Only a name/],
    ['1 and true', /1 is neither true nor false/],
    ['"a" * 2', /"a" is not a number/],
    ['true + 1', /true is not a number/],
    ['1.5 & 1', /not a whole number/],
    ['wobble(3)', /no function "wobble"/],
    ['atan2(1)', /needs 2 values/],
    ['max()', /needs 1 value/],
    ['{1, 2}[2]', /no item 2/],
    ['connectionName == "Headphones"', /not known here/],
    ['readRegDWORD("HKLM", "x")', /registry/],
    ['regexSearch("(", "x")', /not a search pattern/],
  ]
  for (const [text, expected] of cases) assert.match(problem(text), expected, text)
})

test('checking an expression finds writing errors only', () => {
  assert.equal(expressionFault('gain = later * 2'), undefined)
  assert.match(expressionFault('you want more bass') ?? '', /does not fit/)
})

test('nothing can hang the app', () => {
  const started = performance.now()
  assert.match(problem('('.repeat(20_000)), /nested/)
  assert.match(problem('-'.repeat(20_000)), /nested/)
  assert.equal(value('1000000000!'), Infinity)
  assert.equal(value(Array(20_000).fill('1').join('+')), 20_000)
  assert.match(problem('regexSearch("(a+)+$", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!")'), /too complex/)
  assert.match(problem('regexSearch("a?a?a?a?a?a?a?a?aaaaaaaa", "aaaaaaaa")'), /too complex/)
  assert.equal(problem(`s = "x"; ${'s = s + s; '.repeat(60)}`), 'This text is too long.')
  assert.ok(performance.now() - started < 1000)
})

test('what counts as met', () => {
  for (const met of [1, -0.5, Infinity, true, 'no', [0]]) assert.equal(isMet(met), true, JSON.stringify(met))
  for (const not of [0, NaN, false, '', '0', 'false', [], null]) assert.equal(isMet(not), false, JSON.stringify(not))
})

test('results are written into a line the way Equalizer APO writes them', () => {
  const cases: [string, string][] = [
    ['`3000`', '3000'],
    ['`0.1 + 0.2`', '0.3'],
    ['`1 / 3`', '0.333333333333333'],
    ['`2 / 3 * 1000`', '666.666666666667'],
    ['`1 / 100000`', '1e-05'],
    ['`2 ^ 60`', '1.15292150460685e+18'],
    ['`-1.5`', '-1.5'],
    ['`1 == 1`', 'true'],
    ['`"L"`', 'L'],
    ['`{1, "a"}`', '{1, "a"}'],
  ]
  for (const [text, expected] of cases) assert.deepEqual(fillIn(text, scope()), { text: expected, problem: undefined }, text)
})

test('inline expressions: several in a line, with backticks that stay', () => {
  assert.deepEqual(fillIn(' ON PK Fc `f` Hz Gain `g / 2` dB', scope({ f: 100, g: 9 })), {
    text: ' ON PK Fc 100 Hz Gain 4.5 dB',
    problem: undefined,
  })
  assert.equal(fillIn(String.raw`a \`b\` \c`, scope()).text, String.raw`a ${'`b`'} \c`)
})

test('an inline expression without a result becomes nothing, and the first problem is told', () => {
  assert.deepEqual(fillIn('`f` Hz `1 +`', scope()), { text: ' Hz ', problem: '"f" has no value.' })
  assert.deepEqual(fillIn('6 `1 / 0`', scope()), { text: '6 ', problem: 'This calculation has no result.' })
  assert.deepEqual(fillIn('6 `1', scope()), { text: '6 ', problem: 'A ` is missing.' })
})
