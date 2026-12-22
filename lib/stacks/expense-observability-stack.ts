import * as cdk from 'aws-cdk-lib'
import * as cw from 'aws-cdk-lib/aws-cloudwatch'
import { Construct } from 'constructs'
import { StageConfig } from '../../config'

export interface ExpenseObservabilityStackProps extends cdk.StackProps {
  stage: Pick<StageConfig, 'stageName'>
}

/**
 * F6 (REQ-OBS-6) alarms on the `ExpenseProcessor` metrics. Own stack so the event and API stacks do not
 * change. Created for Prod only (`createStacks`). Metric names and dimension sets: spec section 7a.
 *
 * PROVISIONAL: every threshold below is a first guess, to be tuned from Beta and early Prod data (Victor).
 * Each alarm has a minimum-volume guard (a Sum threshold, or the `attempted >= 5` guard). The rate alarm
 * needs about 15 attempts in 15 minutes to open, so `LedgerFailureCount` (3 failures in 60 minutes)
 * covers low volume. The anomaly alarm stays INSUFFICIENT_DATA while the detector trains (about two weeks).
 * No alarm action: no notification target exists yet, so alarms only change state.
 */
export class ExpenseObservabilityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ExpenseObservabilityStackProps) {
    super(scope, id, props)
    const { stageName } = props.stage
    const Environment = stageName.toLowerCase()

    const sum = (
      metricName: string,
      minutes: number,
      dimensionsMap: Record<string, string> = {},
      Service = 'event-handler',
    ) =>
      new cw.Metric({
        namespace: 'ExpenseProcessor',
        metricName,
        dimensionsMap: { Service, Environment, ...dimensionsMap },
        statistic: 'Sum',
        period: cdk.Duration.minutes(minutes),
      })

    /** Fires when the metric is >= threshold in `datapoints` of `periods` consecutive periods. */
    const alarm = (name: string, metric: cw.IMetric, threshold: number, periods = 1) =>
      new cw.Alarm(this, name, {
        alarmName: `${stageName}-BDK-ExpenseProcessor-${name}`,
        metric,
        threshold,
        evaluationPeriods: periods,
        datapointsToAlarm: periods,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      })

    alarm(
      'LedgerFailureRate',
      new cw.MathExpression({
        expression: 'IF(attempted >= 5, 100 * FILL(failed, 0) / attempted, 0)',
        usingMetrics: {
          attempted: sum('LedgerWriteAttempted', 5),
          failed: sum('LedgerWriteFailed', 5),
        },
        period: cdk.Duration.minutes(5),
      }),
      20,
      3,
    )
    // Low volume: the rate alarm needs attempted >= 5 in each of 3 periods (about 15 attempts in 15 minutes).
    alarm('LedgerFailureCount', sum('LedgerWriteFailed', 60), 3)
    for (const LlmCall of ['intent', 'line_items']) {
      alarm(`ParseFailure-${LlmCall}`, sum('ParseFailure', 15, { LlmCall }), 3)
    }
    alarm('ModelThrottled', sum('ModelThrottled', 5), 5)
    // Alarms cannot aggregate over a dimension, so one per emitting Service.
    for (const service of ['event-handler', 'api']) {
      alarm(
        `ObservabilityWriteFailed-${service}`,
        sum('ObservabilityWriteFailed', 15, {}, service),
        1,
        3,
      )
    }

    // needs_review jump: anomaly band 3 (low volume, so a wider band) on BookingDecision{Action=review}.
    const review = sum('BookingDecision', 60, { Action: 'review' })
    const detector = new cw.CfnAnomalyDetector(this, 'NeedsReviewDetector', {
      namespace: 'ExpenseProcessor',
      metricName: 'BookingDecision',
      stat: 'Sum',
      dimensions: Object.entries(review.dimensions ?? {}).map(([name, value]) => ({
        name,
        value: String(value),
      })),
    })
    const jump = new cw.AnomalyDetectionAlarm(this, 'NeedsReviewJump', {
      alarmName: `${stageName}-BDK-ExpenseProcessor-NeedsReviewJump`,
      metric: review,
      stdDevs: 3,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_UPPER_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    })
    jump.node.addDependency(detector) // the band must exist before the alarm evaluates
  }
}
