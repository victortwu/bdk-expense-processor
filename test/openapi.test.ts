import * as fs from 'fs'
import * as path from 'path'
import * as cdk from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { ExpenseApiStack } from '../lib/stacks/expense-api-stack'
import { routes } from '../lambdas/api/routes'

// js-yaml is only a transitive dependency (via jest) and ships no types here.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const yaml = require('js-yaml') as { load: (text: string) => OpenApiDoc }

interface OpenApiDoc {
  openapi: string
  paths: Record<string, Record<string, { operationId?: string }>>
}

type Node = unknown

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options']

const specOperations = (spec: OpenApiDoc): string[] =>
  Object.entries(spec.paths).flatMap(([route, item]) =>
    Object.keys(item)
      .filter((key) => HTTP_METHODS.includes(key))
      .map((method) => `${method.toUpperCase()} ${route}`),
  )

describe('docs/openapi.yaml', () => {
  const spec = yaml.load(fs.readFileSync(path.join(__dirname, '../docs/openapi.yaml'), 'utf8'))

  const stack = new ExpenseApiStack(new cdk.App(), 'TestStack', { stage: { stageName: 'Beta' } })
  const routeKeys = Object.values(
    Template.fromStack(stack).findResources('AWS::ApiGatewayV2::Route'),
  ).map((r) => (r as { Properties: { RouteKey: string } }).Properties.RouteKey)

  test('is OpenAPI 3.1', () => {
    expect(spec.openapi).toMatch(/^3\.1\./)
  })

  test('documents exactly the routes of the API stack', () => {
    expect(specOperations(spec).sort()).toEqual([...routeKeys].sort())
  })

  test('the Lambda router table serves exactly the routes of the API stack and the spec', () => {
    const routerKeys = routes.map((r) => `${r.method} ${r.path}`)
    expect(new Set(routerKeys).size).toBe(routerKeys.length)
    expect(new Set(routerKeys)).toEqual(new Set(routeKeys))
    expect(new Set(routerKeys)).toEqual(new Set(specOperations(spec)))
  })

  test('every $ref resolves and every properties entry is an object', () => {
    const resolve = (ref: string): Node => {
      if (!ref.startsWith('#/')) return undefined
      return ref
        .slice(2)
        .split('/')
        .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
        .reduce<Node>(
          (node, seg) =>
            node && typeof node === 'object' ? (node as Record<string, Node>)[seg] : undefined,
          spec,
        )
    }
    const isObject = (v: Node) => v !== null && typeof v === 'object' && !Array.isArray(v)
    const badRefs: string[] = []
    const badProps: string[] = []
    const walk = (node: Node, where: string): void => {
      if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${where}/${i}`))
      if (!isObject(node)) return
      for (const [key, value] of Object.entries(node as Record<string, Node>)) {
        if (key === '$ref' && typeof value === 'string' && !isObject(resolve(value))) {
          badRefs.push(`${where}: ${value}`)
        }
        if (key === 'properties' && isObject(value)) {
          for (const [name, prop] of Object.entries(value as Record<string, Node>)) {
            if (!isObject(prop)) badProps.push(`${where}/properties/${name}`)
          }
        }
        walk(value, `${where}/${key}`)
      }
    }
    walk(spec, '#')
    expect(badRefs).toEqual([])
    expect(badProps).toEqual([])
  })

  test('every operation has a unique operationId', () => {
    const ids = Object.values(spec.paths).flatMap((item) =>
      Object.entries(item)
        .filter(([key]) => HTTP_METHODS.includes(key))
        .map(([, op]) => op.operationId),
    )
    expect(ids.every(Boolean)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
