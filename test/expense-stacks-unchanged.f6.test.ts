/**
 * TEMPORARY: this guard is for the F6 PR only. Delete this file and test/fixtures/f5-stack-baseline/ after
 * the PR merges. It is brittle across aws-cdk-lib bumps by design (any synthesized-template change fails it).
 *
 * Baseline: test/fixtures/f5-stack-baseline/*.json were produced with F6_WRITE_BASELINE=1 (see below) from the
 * synthesized Beta and Prod event and api stacks, 64-hex asset hashes normalised to <asset-hash>, and verified
 * against the F5 worktree (commit 0a09624, which has no observability stack) by running this same comparison there.
 *
 * F6 (#21) guard: the event and API stacks must NOT change (alarms live in a NEW stack, spec 7a, D10).
 *
 * How: the synthesized Beta and Prod event/api templates are compared with snapshots taken at the F5
 * commit 0a09624 (test/fixtures/f5-stack-baseline/*.json; lib/, lambdas/ config and bin were identical
 * between 0a09624 and the commit the snapshots were generated on). Chosen over "assert no diff by
 * resource list" because it also catches changed properties, env vars and IAM statements, and over
 * `cdk diff` because that CLI needs AWS. The only normalisation is every 64-hex asset hash (the Lambda
 * code asset hash legitimately changes when Lambda source changes), so a template change that is not
 * a code hash fails here with a readable toEqual diff.
 *
 * Regenerate (only when a stack is changed ON PURPOSE, never for F6):
 *   F6_WRITE_BASELINE=1 jest --runInBand test/expense-stacks-unchanged.f6.test.ts
 *
 * Also pins the `alarms` stage switch (Prod true, Beta not set) and that createStacks keeps its
 * `{ event, api }` element shape for every stage, so the existing stack tests need no change.
 */
import * as fs from 'fs'
import * as path from 'path'
import * as cdk from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { stages } from '../config'
import { createStacks } from '../lib/create-stacks'

const DIR = path.join(__dirname, 'fixtures', 'f5-stack-baseline')
const norm = (t: Template): unknown =>
  JSON.parse(JSON.stringify(t.toJSON()).replace(/[0-9a-f]{64}/g, '<asset-hash>'))
const file = (stage: string, kind: string) => path.join(DIR, `${stage}-${kind}.template.json`)

describe('F6: stages config', () => {
  it('Prod has alarms: true; Beta does not set it', () => {
    const by = Object.fromEntries(stages.map((s) => [s.stageName, s]))
    expect(by.Prod.alarms).toBe(true)
    expect(by.Beta.alarms).toBeUndefined()
  })
})

describe('F6: event and API stack templates equal the F5 baseline', () => {
  let built: ReturnType<typeof createStacks>

  beforeAll(() => {
    built = createStacks(new cdk.App(), stages)
  })

  it('createStacks still returns one { event, api } element per stage, in config order', () => {
    expect(built).toHaveLength(stages.length)
    expect(built.map((b) => b.event.stackName)).toEqual(
      stages.map((s) => `${s.stageName}-BDK-ExpenseProcessorEventStack`),
    )
    expect(built.map((b) => b.api.stackName)).toEqual(
      stages.map((s) => `${s.stageName}-BDK-ExpenseProcessorApiStack`),
    )
  })

  it.each(stages.map((s) => s.stageName))(
    '%s event and api templates are identical to the F5 snapshot',
    (stageName) => {
      const i = stages.findIndex((s) => s.stageName === stageName)
      const actual = {
        event: norm(Template.fromStack(built[i].event)),
        api: norm(Template.fromStack(built[i].api)),
      }
      if (process.env.F6_WRITE_BASELINE) {
        fs.mkdirSync(DIR, { recursive: true })
        for (const kind of ['event', 'api'] as const) {
          fs.writeFileSync(file(stageName, kind), JSON.stringify(actual[kind], null, 2) + '\n')
        }
      }
      for (const kind of ['event', 'api'] as const) {
        const expected = JSON.parse(fs.readFileSync(file(stageName, kind), 'utf8'))
        expect(actual[kind]).toEqual(expected)
      }
    },
  )
})
