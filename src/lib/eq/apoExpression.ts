/**
 * What Equalizer APO calculates: `Eval` lines, the conditions of `If`, and
 * everything between backticks.
 *
 * It follows the language Equalizer APO documents (muParserX, read for its
 * behaviour; no code is copied). A config can only calculate. There are no
 * loops, and whatever could grow without end has a limit, because a config runs
 * again at every start of the app.
 */

/** Null is the value of a name that was never given one. */
export type ApoValue = number | boolean | string | ApoValue[] | null

export interface ApoScope {
  /** Names a config can read but not change. */
  constants: Record<string, ApoValue>
  variables: Map<string, ApoValue>
}

export type ApoResult = { value: ApoValue } | { problem: string }

const MAX_DEPTH = 100
const MAX_TEXT = 1000

/** Its message is for the row of the line. */
class ExpressionError extends Error {}

function fail(message: string): never {
  throw new ExpressionError(message)
}

// ── Words and signs ─────────────────────────────────────────────────────

interface Token {
  kind: 'number' | 'text' | 'name' | 'sign' | 'end'
  /** As written. A text comes without its quotes. */
  text: string
}

const TOKEN =
  /(0x[\da-fA-F]+|0[bB][01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)|([A-Za-z_]\w*)|"((?:[^"\\]|\\.)*)"|(\((?:int|float)\)|<<|>>|[<>=!]=|&&|\|\||\/\/|[-+*/]=|[-+*/^<>=!?:&|()[\]{},;])/y

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' }

const unescaped = (text: string) =>
  text.replace(/\\(.)/g, (_, sign: string) => ESCAPES[sign] ?? fail(`Write \\\\ for a backslash, not \\${sign}.`))

function readTokens(text: string): Token[] {
  const tokens: Token[] = []
  let at = 0
  for (;;) {
    while (/\s/.test(text.charAt(at))) at++
    // The rest is a comment.
    if (at >= text.length || text[at] === '#') break
    TOKEN.lastIndex = at
    const match = TOKEN.exec(text)
    if (!match) fail(text[at] === '"' ? 'A text is not closed with a quote.' : `"${text[at]}" does not fit here.`)
    const [all, number, name, quoted, sign] = match
    if (number !== undefined) tokens.push({ kind: 'number', text: number })
    else if (name !== undefined) tokens.push({ kind: 'name', text: name })
    else if (quoted !== undefined) tokens.push({ kind: 'text', text: unescaped(quoted) })
    else tokens.push({ kind: 'sign', text: sign })
    at += all.length
  }
  return [...tokens, { kind: 'end', text: '' }]
}

// ── Values ──────────────────────────────────────────────────────────────

interface Operand {
  value: ApoValue
  /** Set when it was read from a name. */
  name?: string
  /** The name is one of the constants. */
  fixed?: boolean
}

const noValue = (name = 'This') => fail(`"${name}" has no value.`)

function inWords(value: ApoValue): string {
  if (Array.isArray(value)) return 'A list'
  return typeof value === 'string' ? `"${value}"` : textOf(value)
}

function numberOf({ value, name }: Operand): number {
  if (typeof value === 'number') return value
  if (value === null) noValue(name)
  return fail(`${inWords(value)} is not a number.`)
}

function wholeOf(operand: Operand): number {
  const value = numberOf(operand)
  return Number.isSafeInteger(value) ? value : fail(`${inWords(value)} is not a whole number.`)
}

function truthOf({ value, name }: Operand): boolean {
  if (typeof value === 'boolean') return value
  if (value === null) noValue(name)
  return fail(`${inWords(value)} is neither true nor false.`)
}

function wordsOf({ value, name }: Operand): string {
  if (typeof value === 'string') return value
  if (value === null) noValue(name)
  return fail(`${inWords(value)} is not a text.`)
}

/** Numbers are written with 15 digits, which is what Equalizer APO puts into a line. */
function textOf(value: ApoValue): string {
  if (Array.isArray(value)) return `{${value.map((v) => (typeof v === 'string' ? `"${v}"` : textOf(v))).join(', ')}}`
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) return String(value)
  const [digits, power] = value.toExponential(14).split('e')
  const exponent = Number(power)
  if (exponent >= -4 && exponent < 15) return withoutZeros(value.toFixed(14 - exponent))
  return `${withoutZeros(digits)}e${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`
}

const withoutZeros = (digits: string) => (digits.includes('.') ? digits.replace(/\.?0+$/, '') : digits)

function isSame(a: ApoValue, b: ApoValue): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b
  return a.length === b.length && a.every((value, i) => isSame(value, b[i]))
}

function joined(a: string, b: string): string {
  return a.length + b.length > MAX_TEXT ? fail('This text is too long.') : a + b
}

/** Whether a condition with this result is met. */
export function isMet(value: ApoValue): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return !['', '0', 'false'].includes(value)
  return !!value
}

// ── Operators and functions ─────────────────────────────────────────────

/** From loose to tight. Those of one level are read from left to right, only `^` from right to left. */
const LEVELS = new Map(
  Object.entries({
    '=': 0, '+=': 0, '-=': 0, '*=': 0, '/=': 0,
    '?': 1,
    '||': 2, or: 2,
    xor: 3,
    '&&': 4, and: 4,
    '|': 5,
    '&': 6,
    '==': 7, '!=': 7,
    '<': 8, '<=': 8, '>': 8, '>=': 8,
    '<<': 9, '>>': 9,
    '+': 10, '-': 10, '//': 10,
    '*': 11, '/': 11,
    '^': 13,
  })
)
/** Looser than `^`: -2^2 is -4. */
const PREFIX_LEVEL = 12

type Calculate = (a: Operand, b: Operand) => ApoValue

const numbers = (run: (a: number, b: number) => number): Calculate => (a, b) => run(numberOf(a), numberOf(b))

/** Numbers by size, texts by the alphabet. */
const inOrder =
  (run: (a: number | string, b: number | string) => boolean): Calculate =>
  (a, b) =>
    typeof a.value === 'string' && typeof b.value === 'string' ? run(a.value, b.value) : run(numberOf(a), numberOf(b))

const isText = ({ value }: Operand) => typeof value === 'string'

const plus: Calculate = (a, b) => {
  if (!isText(a) && !isText(b)) return numberOf(a) + numberOf(b)
  return joined(inText(a), inText(b))
}

const minus = numbers((a, b) => a - b)
const times = numbers((a, b) => a * b)
const divided = numbers((a, b) => a / b)

const BINARY = new Map<string, Calculate>(
  Object.entries({
    '+': plus,
    '-': minus,
    '*': times,
    '/': divided,
    '+=': plus,
    '-=': minus,
    '*=': times,
    '/=': divided,
    '^': numbers((a, b) => a ** b),
    '//': (a: Operand, b: Operand) => joined(wordsOf(a), wordsOf(b)),
    '==': (a: Operand, b: Operand) => isSame(a.value, b.value),
    '!=': (a: Operand, b: Operand) => !isSame(a.value, b.value),
    '<': inOrder((a, b) => a < b),
    '<=': inOrder((a, b) => a <= b),
    '>': inOrder((a, b) => a > b),
    '>=': inOrder((a, b) => a >= b),
    '&': (a: Operand, b: Operand) => Number(BigInt(wholeOf(a)) & BigInt(wholeOf(b))),
    '|': (a: Operand, b: Operand) => Number(BigInt(wholeOf(a)) | BigInt(wholeOf(b))),
    '<<': (a: Operand, b: Operand) => Math.trunc(wholeOf(a) * 2 ** wholeOf(b)),
    '>>': (a: Operand, b: Operand) => Math.trunc(wholeOf(a) / 2 ** wholeOf(b)),
    xor: (a: Operand, b: Operand) => truthOf(a) !== truthOf(b),
  })
)

const castable = (x: Operand) => (typeof x.value === 'boolean' ? Number(x.value) : numberOf(x))

const PREFIXES = new Map<string, (x: Operand) => ApoValue>(
  Object.entries({
    '-': (x: Operand) => -numberOf(x),
    '+': numberOf,
    not: (x: Operand) => !truthOf(x),
    '(int)': (x: Operand) => Math.trunc(castable(x)),
    '(float)': castable,
  })
)

function factorial(x: Operand): number {
  const n = wholeOf(x)
  if (n < 0) fail('A factorial needs a number from 0 up.')
  let result = 1
  for (let i = 2; i <= Math.min(n, 171); i++) result *= i
  return result
}

function itemOf(list: Operand, index: Operand): ApoValue {
  const items = Array.isArray(list.value) ? list.value : [list.value]
  return items[wholeOf(index)] ?? fail(`There is no item ${inWords(index.value)}.`)
}

interface ApoFunction {
  /** How many values it takes. Left out when it takes one or more. */
  values?: number
  run: (values: Operand[]) => ApoValue
}

const ofOne = (run: (x: number) => number): ApoFunction => ({ values: 1, run: ([x]) => run(numberOf(x)) })
const ofTwo = (run: (x: number, y: number) => number): ApoFunction => ({
  values: 2,
  run: ([x, y]) => run(numberOf(x), numberOf(y)),
})
const ofMany = (run: (...x: number[]) => number): ApoFunction => ({ run: (values) => run(...values.map(numberOf)) })
const ofText = (run: (text: string) => ApoValue): ApoFunction => ({ values: 1, run: ([x]) => run(wordsOf(x)) })
const registry: ApoFunction = { values: 2, run: () => fail('The Windows registry cannot be read here.') }

/** The nearest whole number, and the even one of two that are as near. */
const nearest = (x: number) => (Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x))

const FUNCTIONS = new Map<string, ApoFunction>(
  Object.entries({
    sin: ofOne(Math.sin),
    cos: ofOne(Math.cos),
    tan: ofOne(Math.tan),
    asin: ofOne(Math.asin),
    acos: ofOne(Math.acos),
    atan: ofOne(Math.atan),
    sinh: ofOne(Math.sinh),
    cosh: ofOne(Math.cosh),
    tanh: ofOne(Math.tanh),
    asinh: ofOne(Math.asinh),
    acosh: ofOne(Math.acosh),
    atanh: ofOne(Math.atanh),
    // Both are the natural logarithm.
    ln: ofOne(Math.log),
    log: ofOne(Math.log),
    log2: ofOne(Math.log2),
    log10: ofOne(Math.log10),
    exp: ofOne(Math.exp),
    sqrt: ofOne(Math.sqrt),
    cbrt: ofOne(Math.cbrt),
    abs: ofOne(Math.abs),
    pow: ofTwo((x, y) => x ** y),
    hypot: ofTwo(Math.hypot),
    atan2: ofTwo(Math.atan2),
    fmod: ofTwo((x, y) => x % y),
    remainder: ofTwo((x, y) => x - y * nearest(x / y)),
    min: ofMany(Math.min),
    max: ofMany(Math.max),
    sum: ofMany((...x) => x.reduce((a, b) => a + b, 0)),
    sizeof: { values: 1, run: ([{ value }]) => (Array.isArray(value) ? value.length : 1) },
    strlen: ofText((text) => text.length),
    toupper: ofText((text) => text.toUpperCase()),
    tolower: ofText((text) => text.toLowerCase()),
    str2dbl: ofText((text) => numberOf({ value: Number.isNaN(Number.parseFloat(text)) ? text : Number.parseFloat(text) })),
    regexSearch: {
      values: 2,
      run: ([pattern, text]) =>
        (searchFor(wordsOf(pattern), wordsOf(text)).exec(wordsOf(text)) ?? []).map((part) => part ?? ''),
    },
    regexReplace: {
      values: 3,
      run: ([pattern, text, by]) => joined(wordsOf(text).replace(searchFor(wordsOf(pattern), wordsOf(text)), wordsOf(by)), ''),
    },
    readRegString: registry,
    readRegDWORD: registry,
  } satisfies Record<string, ApoFunction>)
)

/** Some patterns branch so often that they never come to an end. Few and short ones are allowed. */
function searchFor(pattern: string, text: string): RegExp {
  const branches = pattern.match(/[*+?{|]/g)?.length ?? 0
  if (branches > 3 || /\)[*+?{]|\\\d/.test(pattern) || text.length > 100) fail('This search is too complex.')
  try {
    return new RegExp(pattern, 'g')
  } catch {
    return fail(`"${pattern}" is not a search pattern.`)
  }
}

/** Equalizer APO knows these about the Windows device it runs on. */
const DEVICE_NAMES = ['deviceName', 'connectionName', 'deviceGuid']

const CONSTANTS: Record<string, ApoValue> = { pi: Math.PI, e: Math.E }

// ── Calculating ─────────────────────────────────────────────────────────

/** Reads the tokens once and calculates on the way. Without a scope it only checks how they are written. */
class Calculation {
  private readonly tokens: Token[]
  private readonly scope: ApoScope | null
  private at = 0
  private depth = 0
  /** False while something is read that is not needed, like the other side of `?`. */
  private live: boolean

  constructor(tokens: Token[], scope: ApoScope | null) {
    this.tokens = tokens
    this.scope = scope
    this.live = scope !== null
  }

  /** Several expressions are separated by semicolons. The last one is the result. */
  run(): ApoValue {
    if (this.tokens.length === 1) fail('There is nothing to calculate.')
    let last = this.expression(0)
    while (this.accept(';') && this.next.kind !== 'end') last = this.expression(0)
    if (this.next.kind !== 'end') this.unexpected()
    return last.value
  }

  private get next(): Token {
    return this.tokens[this.at]
  }

  private accept(sign: string): boolean {
    if (this.next.kind !== 'sign' || this.next.text !== sign) return false
    this.at++
    return true
  }

  private expect(sign: string): void {
    if (!this.accept(sign)) this.unexpected()
  }

  private unexpected(): never {
    const { kind, text } = this.next
    if (kind === 'end') fail('Something is missing at the end.')
    if (text === ',') fail('Write decimals with a point, like 0.5.')
    fail(`"${text}" does not fit here.`)
  }

  private result(calculate: () => ApoValue): Operand {
    return { value: this.live ? calculate() : null }
  }

  /** Everything that holds together at least as tightly as `loosest`. */
  private expression(loosest: number): Operand {
    if (++this.depth > MAX_DEPTH) fail('This is nested too deeply.')
    let left = this.operand()
    for (;;) {
      const { kind, text } = this.next
      const level = kind === 'sign' || kind === 'name' ? LEVELS.get(text) : undefined
      if (level === undefined || level < loosest) break
      this.at++
      left = this.combine(left, text, level)
    }
    this.depth--
    return left
  }

  /** Read an expression that only counts if `needed`. */
  private branch(needed: boolean, loosest: number): Operand {
    const before = this.live
    this.live &&= needed
    const operand = this.expression(loosest)
    this.live = before
    return operand
  }

  private combine(left: Operand, sign: string, level: number): Operand {
    if (sign === '?') {
      const met = this.live && truthOf(left)
      const yes = this.branch(met, 0)
      this.expect(':')
      const no = this.branch(!met, level)
      return met ? yes : no
    }
    if (level === LEVELS.get('=')) return this.assign(left, sign, this.expression(level + 1))
    if (level === LEVELS.get('and') || level === LEVELS.get('or')) {
      const decides = level === LEVELS.get('or')
      const first = this.live && truthOf(left)
      const second = this.branch(first !== decides, level + 1)
      return this.result(() => (first === decides ? first : truthOf(second)))
    }
    const right = this.expression(sign === '^' ? level : level + 1)
    return this.result(() => BINARY.get(sign)!(left, right))
  }

  private assign(target: Operand, sign: string, right: Operand): Operand {
    const { name } = target
    if (name === undefined) fail('Only a name can be given a value.')
    return this.result(() => {
      if (target.fixed) fail(`"${name}" cannot be changed. Write == to compare.`)
      if (right.value === null) noValue(right.name)
      const value = sign === '=' ? right.value : BINARY.get(sign)!(target, right)
      this.scope!.variables.set(name, value)
      return value
    })
  }

  /** One value, with what stands right behind it. */
  private operand(): Operand {
    let operand = this.primary()
    for (;;) {
      const before = operand
      if (this.accept('!')) operand = this.result(() => factorial(before))
      else if (this.accept('[')) {
        const index = this.expression(0)
        this.expect(']')
        operand = this.result(() => itemOf(before, index))
      } else return operand
    }
  }

  private primary(): Operand {
    const { kind, text } = this.next
    if (kind === 'end' || (kind === 'name' && LEVELS.has(text))) this.unexpected()
    this.at++
    if (kind === 'number') return { value: Number(text) }
    if (kind === 'text') return { value: text }
    const prefix = PREFIXES.get(text)
    if (prefix) {
      const operand = this.expression(PREFIX_LEVEL)
      return this.result(() => prefix(operand))
    }
    if (kind === 'name') return this.named(text)
    if (text === '(') {
      const inner = this.expression(0)
      this.expect(')')
      return inner
    }
    if (text === '{') return { value: this.list('}').map(({ value }) => value) }
    this.at--
    return this.unexpected()
  }

  private list(end: string): Operand[] {
    const items: Operand[] = []
    if (this.accept(end)) return items
    do items.push(this.expression(0))
    while (this.accept(','))
    this.expect(end)
    return items
  }

  private named(name: string): Operand {
    if (name === 'true' || name === 'false') return { value: name === 'true' }
    if (this.accept('(')) return this.call(name)
    if (!this.live) return { value: null, name }
    if (DEVICE_NAMES.includes(name)) fail(`"${name}" is about a Windows device and is not known here.`)
    const constants = { ...CONSTANTS, ...this.scope!.constants }
    if (Object.hasOwn(constants, name)) return { value: constants[name], name, fixed: true }
    return { value: this.scope!.variables.get(name) ?? null, name }
  }

  private call(name: string): Operand {
    const values = this.list(')')
    const known = FUNCTIONS.get(name)
    if (!known) fail(`There is no function "${name}".`)
    const wanted = known.values ?? Math.max(1, values.length)
    if (values.length !== wanted) fail(`"${name}" needs ${wanted} ${wanted === 1 ? 'value' : 'values'}.`)
    return this.result(() => known.run(values))
  }
}

function attempt<T>(run: () => T): T | { problem: string } {
  try {
    return run()
  } catch (err) {
    if (err instanceof ExpressionError) return { problem: err.message }
    throw err
  }
}

/** What is wrong with the way an expression is written. */
export function expressionFault(text: string): string | undefined {
  const checked = attempt(() => void new Calculation(readTokens(text), null).run())
  return checked?.problem
}

/** Calculate an expression. It may give the variables of the scope new values. */
export function evaluate(text: string, scope: ApoScope): ApoResult {
  return attempt(() => {
    const tokens = readTokens(text)
    // Checked first: one that is written wrongly must not do half of its work.
    new Calculation(tokens, null).run()
    return { value: new Calculation(tokens, scope).run() }
  })
}

function inText({ value, name }: Operand): string {
  if (value === null) noValue(name)
  if (typeof value === 'number' && !Number.isFinite(value)) fail('This calculation has no result.')
  return textOf(value)
}

/**
 * Put the results of all `expressions` into a line. As in Equalizer APO, one
 * without a result becomes nothing, and the line may be good without it.
 */
export function fillIn(text: string, scope: ApoScope): { text: string; problem?: string } {
  let filled = ''
  let expression: string | null = null
  let problem: string | undefined
  for (let i = 0; i < text.length; i++) {
    const literal = text.startsWith('\\`', i)
    if (literal) i++
    if (text[i] !== '`' || literal) {
      if (expression === null) filled += text[i]
      else expression += text[i]
    } else if (expression === null) {
      expression = ''
    } else {
      const inner: string = expression
      const result = attempt(() => {
        const calculated = evaluate(inner, scope)
        return 'problem' in calculated ? calculated : { text: inText({ ...calculated, name: inner.trim() }) }
      })
      if ('problem' in result) problem ??= result.problem
      else filled += result.text
      expression = null
    }
  }
  if (expression !== null) problem ??= 'A ` is missing.'
  return { text: filled, problem }
}
