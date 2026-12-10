import { strict as assert } from 'assert';

import { deleteRecord, deleteRecords } from '../keystone';
import { Logger } from '../../logger';
import { BatchService } from '../keystone/batch-service';
import { GatewayPlugin, GatewayRoute } from '../keystone/types';

const logger = Logger('wf.DeleteGatewayConfig');

export const DeleteGatewayConfig = async (
  context: any,
  operation: any,
  keys: any
) => {
  logger.debug('Deleting config for %j', keys);

  const batchService = new BatchService(context);

  if ('service' in keys) {
    const recordReferences = await batchService.list(
      'allGatewayServices',
      'id',
      keys.service,
      ['extForeignKey', 'extRecordHash', 'plugins { id }', 'routes { id }']
    );

    await batchService.removeAll(
      'GatewayRoute',
      recordReferences[0].routes.map((gr: GatewayRoute) => gr.id)
    );

    await batchService.removeAll(
      'GatewayPlugin',
      recordReferences[0].plugins.map((pg: GatewayPlugin) => pg.id)
    );

    // cleanup the Consumer related plugins for this service
    const consumerPlugins = await batchService.listRelated(
      'allGatewayPlugins',
      'service',
      keys.service,
      []
    );
    await batchService.removeAll(
      'GatewayPlugin',
      consumerPlugins.map((pg: GatewayPlugin) => pg.id)
    );
  } else {
    const recordReferences = await batchService.list(
      'allGatewayRoutes',
      'id',
      keys.route,
      ['extForeignKey', 'extRecordHash', 'plugins { id }']
    );

    await batchService.removeAll(
      'GatewayPlugin',
      recordReferences[0].plugins.map((pg: GatewayPlugin) => pg.id)
    );

    // cleanup the Consumer related plugins for this route
    const consumerPlugins = await batchService.listRelated(
      'allGatewayPlugins',
      'route',
      keys.route,
      []
    );
    await batchService.removeAll(
      'GatewayPlugin',
      consumerPlugins.map((pg: GatewayPlugin) => pg.id)
    );
  }
};

/**
 * Delete a consumer's plugins, as Kong does when the consumer is deleted.
 * This includes consumer controls (per-consumer rate limits), which also
 * reference a service or route.
 */
export const DeleteGatewayConsumerPlugins = async (
  context: any,
  consumerId: string
) => {
  const batchService = new BatchService(context);

  const consumers = await batchService.list(
    'allGatewayConsumers',
    'id',
    consumerId,
    ['plugins { id }']
  );

  const pluginIds: string[] = (consumers[0]?.plugins ?? []).map(
    (pg: GatewayPlugin) => pg.id
  );
  if (pluginIds.length == 0) {
    return;
  }

  logger.debug('Deleting plugins %j of consumer %s', pluginIds, consumerId);
  // removeAll logs a failure and returns null rather than throwing. Throw here
  // so the consumer is not deleted: its link to the plugins cascades on
  // delete, so the plugin rows (and their config) would be left as orphans.
  // The consumer stays, and the next feeder sync retries the delete.
  const result = await batchService.removeAll('GatewayPlugin', pluginIds);
  if (result == null) {
    throw new Error(`Failed to delete the plugins of consumer ${consumerId}`);
  }
};
