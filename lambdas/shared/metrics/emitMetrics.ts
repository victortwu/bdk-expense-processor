import { Metrics, MetricUnit as PowertoolsUnit } from '@aws-lambda-powertools/metrics'
import { errorNameOf } from '../utils/errorName'
import { logger } from '../utils/logger'

export type MetricService = 'event-handler' | 'api'
export type MetricUnit = 'Count' | 'Milliseconds'
export interface MetricPoint {
  name: string
  unit: MetricUnit
  value: number
  dimensions?: Record<string, string>
}

const NAMESPACE = 'ExpenseProcessor'
/** CloudWatch allows at most 100 values per EMF record. */
const MAX_PER_FLUSH = 100
const UNITS = { Count: PowertoolsUnit.Count, Milliseconds: PowertoolsUnit.Milliseconds } as const

/** `Beta-BDK-ExpenseProcessor-Api` gives `beta`. Only `beta` and `prod` are known stages. */
export const environmentOf = (functionName: string | undefined): 'beta' | 'prod' | 'unknown' => {
  const stage = /^([^-]+)-/.exec(functionName ?? '')?.[1].toLowerCase()
  return stage === 'beta' || stage === 'prod' ? stage : 'unknown'
}

/** The emitting service, from the Lambda function name (`...-EventHandler` or `...-Api`). */
export const serviceFromEnv = (): MetricService | undefined => {
  const fn = process.env.AWS_LAMBDA_FUNCTION_NAME ?? ''
  if (fn.endsWith('-EventHandler')) return 'event-handler'
  if (fn.endsWith('-Api')) return 'api'
  return undefined
}

const isValid = (p: MetricPoint): boolean =>
  !!p &&
  typeof p.name === 'string' &&
  p.name !== '' &&
  typeof p.unit === 'string' &&
  Object.hasOwn(UNITS, p.unit) &&
  Number.isFinite(p.value) &&
  p.value >= 0 &&
  Object.values(p.dimensions ?? {}).every((v) => typeof v === 'string' && v !== '')

const flush = (service: MetricService, points: MetricPoint[]): void => {
  const metrics = new Metrics({ namespace: NAMESPACE })
  // Powertools always adds a lowercase `service` default dimension; replace it (never use singleMetric).
  metrics.clearDefaultDimensions()
  metrics.setDefaultDimensions({
    Service: service,
    Environment: environmentOf(process.env.AWS_LAMBDA_FUNCTION_NAME),
  })
  metrics.addDimensions(points[0].dimensions ?? {})
  for (const p of points) metrics.addMetric(p.name, UNITS[p.unit], p.value)
  metrics.publishStoredMetrics()
}

/**
 * Emit EMF metrics, one flush per dimension set (all metrics of a flush share one set). Never throws:
 * invalid points are dropped, and a failure is logged once at WARN with the error name only.
 */
export const emitMetrics = (service: MetricService, points: readonly MetricPoint[]): void => {
  let failure: string | undefined
  try {
    const bySet = new Map<string, MetricPoint[]>()
    for (const p of Array.isArray(points) ? points : []) {
      if (!isValid(p)) continue
      const key = JSON.stringify(Object.entries(p.dimensions ?? {}))
      bySet.set(key, [...(bySet.get(key) ?? []), p])
    }
    for (const group of bySet.values()) {
      for (let i = 0; i < group.length; i += MAX_PER_FLUSH) {
        try {
          flush(service, group.slice(i, i + MAX_PER_FLUSH))
        } catch (err) {
          failure ??= errorNameOf(err)
        }
      }
    }
  } catch (err) {
    failure ??= errorNameOf(err)
  }
  if (!failure) return
  try {
    logger.warn('Metrics emission failed', { errorName: failure })
  } catch {
    // nothing left to report to
  }
}
