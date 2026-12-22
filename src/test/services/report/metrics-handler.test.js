import express from 'express';
import http from 'http';

jest.mock('../../../services/report/ops-metrics', () => ({}));

const { metricsHandler } = require('../../../services/report/metrics-handler');

const scrape = async (opsMetrics) => {
  const app = express();
  app.get('/metrics', metricsHandler(opsMetrics));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    return await new Promise((resolve, reject) => {
      http
        .get(
          { host: '127.0.0.1', port: server.address().port, path: '/metrics' },
          (res) => {
            let body = '';
            res.on('data', (chunk) => (body += chunk));
            res.on('end', () => resolve({ status: res.statusCode, body }));
          }
        )
        .on('error', reject);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

describe('metricsHandler', () => {
  it('stores the metrics and returns an empty 200', async () => {
    const opsMetrics = {
      generateMetrics: jest.fn().mockResolvedValue(undefined),
      store: jest.fn().mockResolvedValue(undefined),
    };

    expect(await scrape(opsMetrics)).toEqual({ status: 200, body: '' });
    expect(opsMetrics.store).toHaveBeenCalledTimes(1);
  });

  it('returns a 500 without storing when generating metrics fails', async () => {
    const opsMetrics = {
      generateMetrics: jest
        .fn()
        .mockRejectedValue(new Error('unauthorized_client')),
      store: jest.fn(),
    };

    expect(await scrape(opsMetrics)).toEqual({
      status: 500,
      body: 'metrics generation failed',
    });
    expect(opsMetrics.store).not.toHaveBeenCalled();
  });

  it('returns a 500 when storing metrics fails', async () => {
    const opsMetrics = {
      generateMetrics: jest.fn().mockResolvedValue(undefined),
      store: jest.fn().mockRejectedValue(new Error('database unavailable')),
    };

    expect((await scrape(opsMetrics)).status).toBe(500);
  });
});
