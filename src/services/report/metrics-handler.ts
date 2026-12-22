import { Logger } from '../../logger';
import { OpsMetrics } from './ops-metrics';

const logger = Logger('report.metrics');

// Express 4 does not catch rejections from async handlers, and an unhandled
// rejection ends the Node process. A failure here must only fail the scrape.
export function metricsHandler(
  opsMetrics: Pick<OpsMetrics, 'generateMetrics' | 'store'>
) {
  return async (req: any, res: any): Promise<void> => {
    try {
      await opsMetrics.generateMetrics();
      await opsMetrics.store();
    } catch (err) {
      logger.error('Metrics generation failed: %s', err);
      res.status(500).set('Content-Type', 'text/plain');
      res.end('metrics generation failed');
      return;
    }

    res.set('Content-Type', 'text/plain');
    res.end('');
  };
}
