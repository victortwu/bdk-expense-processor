/**
 * F6 test helper: capture the CloudWatch Embedded Metric Format lines that Powertools writes on every
 * flush. Powertools 2.35 writes each line through an internal node Console bound to `process.stdout`, so the
 * helper taps `process.stdout.write` (and, as a fallback, `console.log`). It must NOT set POWERTOOLS_DEV:
 * verified on 2.35.0 that dev mode DISABLES metric output. Synthetic only; nothing here talks to AWS.
 */
delete process.env.POWERTOOLS_DEV
delete process.env.POWERTOOLS_METRICS_DISABLED

export interface EmfLine {
  namespace: string
  /** The `Dimensions` array of arrays, as emitted. */
  dimensionSets: string[][]
  metrics: { Name: string; Unit?: string }[]
  /** Top-level dimension values (every top-level string key). */
  dims: Record<string, string>
  /** Metric values by name (a number, or an array when several values were stored). */
  values: Record<string, number | number[]>
  raw: Record<string, unknown>
}

/** One flattened metric of one line: its dimension keys (in order), dimension values, unit, summed value. */
export interface EmittedMetric {
  name: string
  unit?: string
  value: number
  dimKeys: string[]
  dims: Record<string, string>
  line: EmfLine
}

const parseLine = (text: string): EmfLine | undefined => {
  if (!text.includes('_aws')) return undefined
  try {
    const raw = JSON.parse(text.trim()) as Record<string, unknown>
    const aws = raw._aws as { CloudWatchMetrics: Record<string, unknown>[] } | undefined
    const directive = aws?.CloudWatchMetrics?.[0]
    if (!directive) return undefined
    const names = (directive.Metrics as { Name: string }[]).map((m) => m.Name)
    const dims: Record<string, string> = {}
    const values: Record<string, number | number[]> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (k === '_aws') continue
      if (names.includes(k)) values[k] = v as number | number[]
      else if (typeof v === 'string') dims[k] = v
    }
    return {
      namespace: directive.Namespace as string,
      dimensionSets: directive.Dimensions as string[][],
      metrics: directive.Metrics as { Name: string; Unit?: string }[],
      dims,
      values,
      raw,
    }
  } catch {
    return undefined
  }
}

export interface EmfCapture {
  lines: () => EmfLine[]
  /** Every metric of every line, flattened. */
  metrics: (name?: string) => EmittedMetric[]
  /** The raw text of every captured EMF line, joined (for "this text never appears" checks). */
  text: () => string
  clear: () => void
  stop: () => void
}

export const captureEmf = (): EmfCapture => {
  const texts: string[] = []
  const originalLog = console.log.bind(console)
  const logSpy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    const t = args.map(String).join(' ')
    if (parseLine(t)) texts.push(t)
    else originalLog(...args)
  })
  const originalWrite = process.stdout.write.bind(process.stdout)
  const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    ...rest: unknown[]
  ) => {
    const t = String(chunk)
    if (parseLine(t)) {
      texts.push(t)
      return true
    }
    return (originalWrite as (...a: unknown[]) => boolean)(chunk, ...rest)
  }) as never)

  const lines = () => texts.map(parseLine).filter((l): l is EmfLine => !!l)
  return {
    lines,
    metrics: (name?: string) =>
      lines()
        .flatMap((line) =>
          line.metrics.map((m) => {
            const v = line.values[m.Name]
            return {
              name: m.Name,
              unit: m.Unit,
              value: Array.isArray(v) ? v.reduce((a, b) => a + b, 0) : (v as number),
              dimKeys: line.dimensionSets[0] ?? [],
              dims: line.dims,
              line,
            }
          }),
        )
        .filter((m) => name === undefined || m.name === name),
    text: () => texts.join('\n'),
    clear: () => {
      texts.length = 0
    },
    stop: () => {
      logSpy.mockRestore()
      writeSpy.mockRestore()
    },
  }
}

/** `Service,Environment,Action` style key for a metric's dimension set. */
export const setKey = (m: EmittedMetric): string => m.dimKeys.join(',')
