import { getDaemonCoreDeps } from './deps';

import type { MetricLabels, MetricOptions } from './types';

export class Metrics {
  static addToCounter(
    metric: string,
    value: number,
    labels?: MetricLabels,
    options?: MetricOptions
  ): void {
    getDaemonCoreDeps().metrics.addToCounter(metric, value, labels, options);
  }

  static recordHistogram(
    metric: string,
    value: number,
    labels?: MetricLabels,
    options?: MetricOptions
  ): void {
    getDaemonCoreDeps().metrics.recordHistogram(metric, value, labels, options);
  }
}
