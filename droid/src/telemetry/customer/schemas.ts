import { z } from 'zod';

// Exit spools contain JsonMetricsSerializer output, not protobuf. Preserve
// unrelated OTLP fields, but validate every structure the privacy filter reads.
const pointSchema = z
  .object({
    attributes: z
      .array(
        z
          .object({
            key: z.string(),
            // Keep AnyValues opaque on read, including future representations.
            // Factory's write policy separately admits protected string values.
            value: z.unknown().optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();
const dataSchema: z.ZodType<
  { dataPoints?: z.output<typeof pointSchema>[] } & Record<string, unknown>
> = z.object({ dataPoints: z.array(pointSchema).optional() }).passthrough();

export const FactoryMetricRequestSchema = z
  .object({
    resourceMetrics: z.array(
      z
        .object({
          scopeMetrics: z
            .array(
              z
                .object({
                  scope: z
                    .object({ name: z.string().optional() })
                    .passthrough()
                    .optional(),
                  metrics: z
                    .array(
                      z
                        .object({
                          name: z.string(),
                          sum: dataSchema.optional(),
                          gauge: dataSchema.optional(),
                          histogram: dataSchema.optional(),
                          exponentialHistogram: dataSchema.optional(),
                        })
                        .passthrough()
                    )
                    .optional(),
                })
                .passthrough()
            )
            .optional(),
        })
        .passthrough()
    ),
  })
  .passthrough();
