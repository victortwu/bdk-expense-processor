/**
 * In-memory DynamoDB table behind aws-sdk-client-mock: Get / Put / Update / Delete with a
 * small evaluator for the condition + update expressions this codebase emits, so tests
 * exercise REAL conditional semantics (races, status guards) instead of canned responses.
 */
import { AwsClientStub } from 'aws-sdk-client-mock'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'

type Item = Record<string, unknown>
type Names = Record<string, string>
type Values = Record<string, unknown>

const ccf = (): Error =>
  Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' })

/** Evaluate a ConditionExpression (OR / AND / NOT / parens / exists / IN / = / <> / <) against `item`. */
export const evalCondition = (
  expr: string,
  item: Item | undefined,
  names: Names,
  values: Values,
): boolean => {
  const tokens =
    expr.match(/attribute_not_exists|attribute_exists|NOT|AND|OR|IN|<>|[(),=<]|[#:]?[A-Za-z0-9_]+/g) ??
    []
  let i = 0
  const attr = (t: string) => item?.[names[t] ?? t]
  const operand = (t: string) => (t.startsWith(':') ? values[t] : attr(t))

  const parseOr = (): boolean => {
    let v = parseAnd()
    while (tokens[i] === 'OR') {
      i++
      const r = parseAnd()
      v = v || r
    }
    return v
  }
  const parseAnd = (): boolean => {
    let v = parseUnary()
    while (tokens[i] === 'AND') {
      i++
      const r = parseUnary()
      v = v && r
    }
    return v
  }
  const parseUnary = (): boolean => {
    const t = tokens[i++]
    if (t === 'NOT') return !parseUnary()
    if (t === '(') {
      const v = parseOr()
      i++
      return v
    }
    if (t === 'attribute_exists' || t === 'attribute_not_exists') {
      i++ // (
      const target = tokens[i++]
      i++ // )
      const present = attr(target) !== undefined
      return t === 'attribute_exists' ? present : !present
    }
    const left = operand(t)
    const op = tokens[i++]
    if (op === 'IN') {
      i++ // (
      const list: unknown[] = []
      while (tokens[i] !== ')') {
        if (tokens[i] !== ',') list.push(operand(tokens[i]))
        i++
      }
      i++
      return list.includes(left)
    }
    const right = operand(tokens[i++])
    if (op === '=') return left === right
    // DynamoDB: `<>` is TRUE for a MISSING attribute (unlike `=`, `<`), which is exactly what
    // JS `!==` gives for undefined. The repo still guards with attribute_not_exists explicitly.
    if (op === '<>') return left !== right
    return (left as string) < (right as string)
  }
  return parseOr()
}

/** Strict like DynamoDB: an unparsed SET/REMOVE clause throws (the fake must not silently skip it). */
const applyUpdate = (item: Item, expr: string, names: Names, values: Values): Item => {
  const next = { ...item }
  const parts = expr.match(/^(?:SET (.+?))?(?: ?REMOVE (.+))?$/)
  if (!parts || (!parts[1] && !parts[2])) throw new Error(`fakeTable: bad UpdateExpression: ${expr}`)
  const [, setPart = '', removePart] = parts
  const re = /(\S+) = (?:if_not_exists\((\S+), (:\w+)\)(?: \+ (:\w+))?|(:\w+))(?:, |$)/y
  while (re.lastIndex < setPart.length) {
    const m = re.exec(setPart)
    if (!m) throw new Error(`fakeTable: unsupported SET clause at: ${setPart.slice(re.lastIndex)}`)
    const field = names[m[1]] ?? m[1]
    if (m[2]) {
      const base = item[names[m[2]] ?? m[2]] ?? values[m[3]]
      next[field] = m[4] ? (base as number) + (values[m[4]] as number) : base
    } else {
      next[field] = values[m[5]]
    }
  }
  for (const f of removePart?.split(', ') ?? []) {
    if (!/^#?\w+$/.test(f.trim())) throw new Error(`fakeTable: unsupported REMOVE clause: ${f}`)
    delete next[names[f.trim()] ?? f.trim()]
  }
  return next
}

/** Real DynamoDB rejects ExpressionAttributeNames/Values that no expression references. */
const assertNoUnusedPlaceholders = (
  exprs: (string | undefined)[],
  names: Names = {},
  values: Values = {},
) => {
  const text = exprs.filter(Boolean).join(' ')
  for (const k of [...Object.keys(names), ...Object.keys(values)]) {
    if (!new RegExp(`${k}(?!\\w)`).test(text)) throw new Error(`fakeTable: unused placeholder ${k}`)
  }
}

export const installFakeTable = (
  ddbMock: AwsClientStub<DynamoDBDocumentClient>,
  seed: Item[] = [],
) => {
  const store = new Map<string, Item>()
  const keyOf = (k: { pk?: unknown; sk?: unknown }) => `${k.pk}|${k.sk}`
  for (const item of seed) store.set(keyOf(item), { ...item })

  const check = (
    cond: string | undefined,
    existing: Item | undefined,
    names?: Names,
    values?: Values,
  ) => {
    if (cond && !evalCondition(cond, existing, names ?? {}, values ?? {})) throw ccf()
  }

  const mock = ddbMock
  mock.on(GetCommand).callsFake(async (input) => {
    const item = store.get(keyOf(input.Key))
    return item ? { Item: { ...item } } : {}
  })
  mock.on(PutCommand).callsFake(async (input) => {
    const item = input.Item as Item
    check(
      input.ConditionExpression,
      store.get(keyOf(item)),
      input.ExpressionAttributeNames,
      input.ExpressionAttributeValues,
    )
    store.set(keyOf(item), { ...item })
    return {}
  })
  mock.on(UpdateCommand).callsFake(async (input) => {
    const existing = store.get(keyOf(input.Key))
    check(
      input.ConditionExpression,
      existing,
      input.ExpressionAttributeNames,
      input.ExpressionAttributeValues,
    )
    assertNoUnusedPlaceholders(
      [input.UpdateExpression, input.ConditionExpression],
      input.ExpressionAttributeNames,
      input.ExpressionAttributeValues,
    )
    const updated = applyUpdate(
      existing ?? { ...input.Key },
      input.UpdateExpression,
      input.ExpressionAttributeNames ?? {},
      input.ExpressionAttributeValues ?? {},
    )
    store.set(keyOf(input.Key), updated)
    return input.ReturnValues === 'ALL_NEW' ? { Attributes: { ...updated } } : {}
  })
  mock.on(DeleteCommand).callsFake(async (input) => {
    check(
      input.ConditionExpression,
      store.get(keyOf(input.Key)),
      input.ExpressionAttributeNames,
      input.ExpressionAttributeValues,
    )
    store.delete(keyOf(input.Key))
    return {}
  })

  return {
    store,
    get: (pk: string, sk: string) => store.get(`${pk}|${sk}`),
    put: (item: Item) => store.set(keyOf(item), { ...item }),
  }
}
