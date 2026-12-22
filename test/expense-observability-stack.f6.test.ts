/**
 * F6 (bdk-expense-processor#21, REQ-OBS-6): Prod alarms in a NEW stack. Contract: spec section 7a.
 *
 * Module under test: lib/stacks/expense-observability-stack.ts
 *   export interface ExpenseObservabilityStackProps extends cdk.StackProps { stage: Pick<StageConfig, 'stageName'> }
 *   export class ExpenseObservabilityStack extends cdk.Stack   // id `${stageName}-BDK-ExpenseProcessorObservabilityStack`
 * lib/create-stacks.ts: each returned element is { event, api, observability? }; `observability` is set
 * only for stages with `alarms: true` (Prod). config.ts gets `alarms?: boolean` (already added in the RED commit).
 *
 * Alarms (8 in all; thresholds PROVISIONAL per spec; namespace ExpenseProcessor; Environment = lower-cased stage;
 * TreatMissingData notBreaching; NO alarm actions; the stack holds only CloudWatch alarms and one anomaly detector):
 *   1. ledger failure rate: metric math IF(attempted >= 5, 100 * FILL(failed, 0) / attempted, 0) >= 20, Period 300, 3 of 3
 *      (LedgerWriteFailed / LedgerWriteAttempted, Sum, dims Service=event-handler, Environment=prod).
 *      FILL makes a period with attempts but no failures evaluate to an explicit 0.
 *   1b. ledger failure count: LedgerWriteFailed Sum >= 3 in a 60 min period, 1 of 1 (the low-volume case where
 *      the rate alarm's attempted >= 5 guard never opens)
 *   2-3. ParseFailure Sum >= 3 in 15 min, one alarm per LlmCall (intent, line_items), dims +LlmCall
 *   4. ModelThrottled Sum >= 5 in 5 min, dims Service=event-handler, Environment=prod (rollup set, see points test 21)
 *   5-6. ObservabilityWriteFailed Sum >= 1 in each of 3 consecutive 15 min periods, one alarm per emitting Service
 *        (event-handler and api; CloudWatch alarms cannot aggregate over a dimension)
 *   7. needs_review jump: anomaly detection band 3 (low volume, so a wider band) on BookingDecision Sum, dims Service=event-handler, Environment=prod,
 *      Action=review: an AWS::CloudWatch::AnomalyDetector plus an alarm on GreaterThanUpperThreshold;
 *      the alarm DependsOn the detector.
 */
import * as cdk from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { stages, type StageConfig } from '../config'
import { createStacks } from '../lib/create-stacks'
import { ExpenseObservabilityStack } from '../lib/stacks/expense-observability-stack'

const stageByName = (name: string): StageConfig => {
  const stage = stages.find((s) => s.stageName === name)
  if (!stage) throw new Error(`Stage ${name} not found in config.ts`)
  return stage
}

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const prodTemplate = (): Template =>
  Template.fromStack(
    new ExpenseObservabilityStack(new cdk.App(), 'TestObs', { stage: stageByName('Prod') }),
  )

interface Query {
  id?: string
  expression?: string
  namespace?: string
  metricName?: string
  dims?: Record<string, string>
  period?: number
  stat?: string
  returnData?: boolean
}
const dimMap = (ds?: { Name: string; Value: string }[]): Record<string, string> =>
  Object.fromEntries((ds ?? []).map((d) => [d.Name, d.Value]))

/** The metric queries of an alarm, whether CDK emitted the single-metric or the Metrics-array form. */
const queriesOf = (props: Json): Query[] => {
  if (Array.isArray(props.Metrics)) {
    return props.Metrics.map((m: Json) => ({
      id: m.Id,
      expression: m.Expression,
      namespace: m.MetricStat?.Metric?.Namespace,
      metricName: m.MetricStat?.Metric?.MetricName,
      dims: m.MetricStat ? dimMap(m.MetricStat.Metric.Dimensions) : undefined,
      period: m.MetricStat?.Period ?? m.Period,
      stat: m.MetricStat?.Stat,
      returnData: m.ReturnData,
    }))
  }
  return [
    {
      namespace: props.Namespace,
      metricName: props.MetricName,
      dims: dimMap(props.Dimensions),
      period: props.Period,
      stat: props.Statistic ?? props.ExtendedStatistic,
    },
  ]
}

const alarms = (t: Template): Json[] => Object.values(t.findResources('AWS::CloudWatch::Alarm'))
const findPlain = (t: Template, metricName: string, dims: Record<string, string>): Json => {
  const sorted = (o: Record<string, string>) =>
    JSON.stringify(Object.fromEntries(Object.entries(o).sort()))
  const hit = alarms(t).filter(
    (a) =>
      !Array.isArray(a.Properties.Metrics) &&
      a.Properties.MetricName === metricName &&
      sorted(dimMap(a.Properties.Dimensions)) === sorted(dims),
  )
  expect(hit).toHaveLength(1)
  return hit[0].Properties
}

const BASE = { Service: 'event-handler', Environment: 'prod' }

describe('F6 ExpenseObservabilityStack (Prod)', () => {
  let t: Template
  beforeAll(() => {
    t = prodTemplate()
  })

  it('1. holds only CloudWatch alarms and anomaly detectors: no IAM, no Lambda, no SNS, no other resource', () => {
    const types = new Set(Object.values(t.toJSON().Resources as Json).map((r: Json) => r.Type))
    expect([...types].sort()).toEqual([
      'AWS::CloudWatch::Alarm',
      'AWS::CloudWatch::AnomalyDetector',
    ])
    t.resourceCountIs('AWS::IAM::Role', 0)
    t.resourceCountIs('AWS::IAM::Policy', 0)
    t.resourceCountIs('AWS::Lambda::Function', 0)
    t.resourceCountIs('AWS::SNS::Topic', 0)
  })

  it('2. exactly 8 alarms and 1 anomaly detector', () => {
    t.resourceCountIs('AWS::CloudWatch::Alarm', 8)
    t.resourceCountIs('AWS::CloudWatch::AnomalyDetector', 1)
  })

  it('3. every alarm: TreatMissingData notBreaching, NO alarm / ok / insufficient-data actions, a unique name without an em dash', () => {
    const names = new Set<string>()
    for (const a of alarms(t)) {
      expect(a.Properties.TreatMissingData).toBe('notBreaching')
      expect(a.Properties.AlarmActions).toBeUndefined()
      expect(a.Properties.OKActions).toBeUndefined()
      expect(a.Properties.InsufficientDataActions).toBeUndefined()
      expect(typeof a.Properties.AlarmName).toBe('string')
      expect(a.Properties.AlarmName).not.toContain('\u2014')
      names.add(a.Properties.AlarmName)
    }
    expect(names.size).toBe(8)
  })

  it('4. every metric of every alarm is in namespace ExpenseProcessor, Environment prod, Service event-handler or api, dims start Service, Environment', () => {
    for (const a of alarms(t)) {
      for (const q of queriesOf(a.Properties).filter((q) => q.metricName)) {
        expect(q.namespace).toBe('ExpenseProcessor')
        expect(q.dims?.Environment).toBe('prod')
        expect(['event-handler', 'api']).toContain(q.dims?.Service)
        expect(Object.keys(q.dims ?? {})).not.toContain('service')
      }
    }
  })

  it('5. ledger failure rate: IF(attempted >= 5, 100 * FILL(failed, 0) / attempted, 0) >= 20, 5 min periods, 3 of 3', () => {
    const rate = alarms(t).filter(
      (a) =>
        Array.isArray(a.Properties.Metrics) &&
        a.Properties.Metrics.some((m: Json) => /LedgerWriteFailed/.test(JSON.stringify(m))),
    )
    expect(rate).toHaveLength(1)
    const p = rate[0].Properties
    expect(p.ComparisonOperator).toBe('GreaterThanOrEqualToThreshold')
    expect(p.Threshold).toBe(20)
    expect(p.EvaluationPeriods).toBe(3)
    expect(p.DatapointsToAlarm).toBe(3)

    const qs = queriesOf(p)
    const attempted = qs.find((q) => q.metricName === 'LedgerWriteAttempted')!
    const failed = qs.find((q) => q.metricName === 'LedgerWriteFailed')!
    for (const q of [attempted, failed]) {
      expect(q.namespace).toBe('ExpenseProcessor')
      expect(q.dims).toEqual(BASE)
      expect(q.period).toBe(300)
      expect(q.stat).toBe('Sum')
    }
    const expr = qs.find((q) => q.expression && /IF\(/.test(q.expression))!
    expect(expr).toBeDefined()
    // Assertion changed for the FILL decision: the numerator is FILL(failed, 0), not the bare series, so a
    // period with attempts but no LedgerWriteFailed datapoint evaluates to an explicit 0.
    const m =
      /IF\(\s*(\w+)\s*>=\s*5\s*,\s*100\s*\*\s*FILL\(\s*(\w+)\s*,\s*0\s*\)\s*\/\s*(\w+)\s*,\s*0\s*\)/.exec(
        expr.expression!,
      )
    expect(expr.expression).toContain('FILL(')
    expect(m).not.toBeNull()
    expect(m![1]).toBe(attempted.id)
    expect(m![3]).toBe(attempted.id)
    expect(m![2]).toBe(failed.id)
    expect(expr.returnData).not.toBe(false) // the expression is the alarmed series
    expect(qs.filter((q) => q.id !== expr.id).every((q) => q.returnData === false)).toBe(true)
  })

  it('5b. ledger failure count: LedgerWriteFailed Sum >= 3 in one 60 min period, 1 of 1, notBreaching (low-volume catch)', () => {
    const p = findPlain(t, 'LedgerWriteFailed', BASE)
    expect(p.Namespace).toBe('ExpenseProcessor')
    expect(p.Statistic).toBe('Sum')
    expect(p.Period).toBe(3600)
    expect(p.EvaluationPeriods).toBe(1)
    expect(p.DatapointsToAlarm).toBe(1)
    expect(p.Threshold).toBe(3)
    expect(p.ComparisonOperator).toBe('GreaterThanOrEqualToThreshold')
    expect(p.TreatMissingData).toBe('notBreaching')
  })

  it.each(['intent', 'line_items'])(
    '6. ParseFailure %s: Sum >= 3 in one 15 min period',
    (llmCall) => {
      const p = findPlain(t, 'ParseFailure', { ...BASE, LlmCall: llmCall })
      expect(p.Namespace).toBe('ExpenseProcessor')
      expect(p.Statistic).toBe('Sum')
      expect(p.Period).toBe(900)
      expect(p.EvaluationPeriods).toBe(1)
      expect(p.Threshold).toBe(3)
      expect(p.ComparisonOperator).toBe('GreaterThanOrEqualToThreshold')
    },
  )

  it('7. ModelThrottled: Sum >= 5 in 5 min on [Service, Environment]', () => {
    const p = findPlain(t, 'ModelThrottled', BASE)
    expect(p.Statistic).toBe('Sum')
    expect(p.Period).toBe(300)
    expect(p.EvaluationPeriods).toBe(1)
    expect(p.Threshold).toBe(5)
    expect(p.ComparisonOperator).toBe('GreaterThanOrEqualToThreshold')
  })

  it.each(['event-handler', 'api'])(
    '8. ObservabilityWriteFailed (%s): Sum >= 1 in each of 3 consecutive 15 min periods',
    (service) => {
      const p = findPlain(t, 'ObservabilityWriteFailed', { Service: service, Environment: 'prod' })
      expect(p.Statistic).toBe('Sum')
      expect(p.Period).toBe(900)
      expect(p.EvaluationPeriods).toBe(3)
      expect(p.DatapointsToAlarm).toBe(3)
      expect(p.Threshold).toBe(1)
      expect(p.ComparisonOperator).toBe('GreaterThanOrEqualToThreshold')
    },
  )

  it('9. needs_review jump: anomaly detector on BookingDecision{Action=review} Sum, plus an alarm on the upper band (3)', () => {
    const dets = Object.values(t.findResources('AWS::CloudWatch::AnomalyDetector')) as Json[]
    const d = dets[0].Properties
    expect(d.Namespace).toBe('ExpenseProcessor')
    expect(d.MetricName).toBe('BookingDecision')
    expect(d.Stat).toBe('Sum')
    expect(dimMap(d.Dimensions)).toEqual({ ...BASE, Action: 'review' })

    const band = alarms(t).filter((a) =>
      JSON.stringify(a.Properties).includes('ANOMALY_DETECTION_BAND'),
    )
    expect(band).toHaveLength(1)
    const p = band[0].Properties
    expect(p.ComparisonOperator).toBe('GreaterThanUpperThreshold')
    const qs = queriesOf(p)
    const metric = qs.find((q) => q.metricName === 'BookingDecision')!
    expect(metric.dims).toEqual({ ...BASE, Action: 'review' })
    expect(metric.stat).toBe('Sum')
    const bandExpr = qs.find((q) => q.expression?.includes('ANOMALY_DETECTION_BAND'))!
    // Band 3, not 2: BookingDecision{review} is low volume, so a wider band avoids noise (decision of the F6 review).
    expect(bandExpr.expression).toMatch(/ANOMALY_DETECTION_BAND\(\s*\w+\s*,\s*3\s*\)/)
    expect(p.ThresholdMetricId).toBe(bandExpr.id)
  })

  it('9b. the anomaly alarm DependsOn the AnomalyDetector (the band exists before the alarm evaluates)', () => {
    const detectorIds = Object.keys(t.findResources('AWS::CloudWatch::AnomalyDetector'))
    expect(detectorIds).toHaveLength(1)
    const band = alarms(t).filter((a) =>
      JSON.stringify(a.Properties).includes('ANOMALY_DETECTION_BAND'),
    )
    expect(band).toHaveLength(1)
    const dependsOn = ([] as string[]).concat(band[0].DependsOn ?? [])
    expect(dependsOn).toContain(detectorIds[0])
  })

  it('10. only the BookingDecision, ledger, ParseFailure, ModelThrottled and ObservabilityWriteFailed metrics are alarmed (no per-reason or per-vendor alarm)', () => {
    const metricNames = new Set<string>()
    for (const a of alarms(t)) {
      for (const q of queriesOf(a.Properties)) if (q.metricName) metricNames.add(q.metricName)
    }
    expect([...metricNames].sort()).toEqual([
      'BookingDecision',
      'LedgerWriteAttempted',
      'LedgerWriteFailed',
      'ModelThrottled',
      'ObservabilityWriteFailed',
      'ParseFailure',
    ])
    for (const a of alarms(t)) {
      for (const q of queriesOf(a.Properties)) {
        expect(Object.keys(q.dims ?? {})).not.toContain('Vendor')
        expect(Object.keys(q.dims ?? {})).not.toContain('ReasonCode')
      }
    }
  })

  it('11. nothing in the template is an Fn::ImportValue or a cross-stack reference (the stack is self-contained)', () => {
    expect(JSON.stringify(t.toJSON())).not.toContain('Fn::ImportValue')
  })
})

describe('F6 createStacks: the alarms stack exists for Prod only', () => {
  let built: ReturnType<typeof createStacks>
  beforeAll(() => {
    built = createStacks(new cdk.App(), stages)
  })

  it('12. Prod gets an ExpenseObservabilityStack named Prod-BDK-ExpenseProcessorObservabilityStack in the Prod account and region', () => {
    const prod = built.find((b) => b.event.stackName === 'Prod-BDK-ExpenseProcessorEventStack')!
    expect(prod.observability).toBeInstanceOf(ExpenseObservabilityStack)
    expect(prod.observability!.stackName).toBe('Prod-BDK-ExpenseProcessorObservabilityStack')
    expect(prod.observability!.account).toBe('639914975031')
    expect(prod.observability!.region).toBe('us-west-2')
  })

  it('13. Beta gets no observability stack; its event and api stacks are still there', () => {
    const beta = built.find((b) => b.event.stackName === 'Beta-BDK-ExpenseProcessorEventStack')!
    expect(beta.observability).toBeUndefined()
    expect(beta.api.stackName).toBe('Beta-BDK-ExpenseProcessorApiStack')
  })

  it('14. exactly one observability stack across all stages', () => {
    expect(built.filter((b) => b.observability)).toHaveLength(1)
  })

  it('15. a stage with alarms false or unset gets none (Prod config with alarms switched off)', () => {
    const off = createStacks(new cdk.App(), [{ ...stageByName('Prod'), alarms: false }])
    expect(off[0].observability).toBeUndefined()
    const unset = { ...stageByName('Prod') } as Partial<StageConfig>
    delete unset.alarms
    expect(createStacks(new cdk.App(), [unset as StageConfig])[0].observability).toBeUndefined()
  })

  it('16. the alarms follow the stage: Environment is the lower-cased stage name (a stage named Gamma with alarms gets gamma)', () => {
    const gamma = createStacks(new cdk.App(), [
      { ...stageByName('Prod'), stageName: 'Gamma', alarms: true, env: undefined },
    ])[0].observability!
    const json = JSON.stringify(Template.fromStack(gamma).toJSON())
    expect(json).toContain('"gamma"')
    expect(json).not.toContain('"prod"')
  })
})
