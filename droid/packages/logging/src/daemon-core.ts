import { configureDaemonCoreDeps } from '@factory/daemon-sdk';

import { logError, logException, logInfo, logWarn } from './log';
import { Metrics } from './metrics';
import { SpanName } from './tracing/enums';
import { OtelTracing } from './tracing/OtelTracing';

configureDaemonCoreDeps({
  logger: {
    error: logError,
    exception: logException,
    info: logInfo,
    warn: logWarn,
  },
  metrics: {
    addToCounter: Metrics.addToCounter,
    recordHistogram: Metrics.recordHistogram,
  },
  tracing: {
    trace(name, fn, options) {
      const spanName = Object.values(SpanName).find((value) => value === name);
      if (!spanName) {
        return fn(
          { addEvent() {}, setAttributes() {} },
          options?.parentContext ?? OtelTracing.getCurrentContext()
        );
      }
      return OtelTracing.trace(
        spanName,
        (span, context) =>
          fn(
            {
              addEvent(eventName, attributes) {
                span.addEvent(eventName, attributes);
              },
              setAttributes(attributes) {
                span.setAttributes(attributes);
              },
            },
            context
          ),
        options
      );
    },
    getCurrentContext() {
      return OtelTracing.getCurrentContext();
    },
    injectContext(carrier, context) {
      return OtelTracing.injectContext(carrier, context);
    },
    extractContext(carrier) {
      return OtelTracing.extractContext(carrier);
    },
    setActiveSpanAttributes(attributes) {
      OtelTracing.setActiveSpanAttributes(attributes);
    },
  },
});
