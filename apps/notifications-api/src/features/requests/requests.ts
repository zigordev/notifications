import { type ConsumerDefinition, defineConsumer } from '@zigordev/events';
import { emailRequested, pushRequested } from '@zigordev/notifications-events';
import { type AcceptDependencies, acceptRequest } from '../emails/service.ts';
import { acceptPush, type PushAcceptDependencies } from '../push/service.ts';

export const requestsGroup = 'notifications-api.requests';

export interface RequestsOptions extends AcceptDependencies {
  readonly push: PushAcceptDependencies;
  readonly group?: string;
  readonly retryDelays?: readonly number[];
}

export function requestsConsumer(options: RequestsOptions): ConsumerDefinition | undefined {
  const topics = options.producers.requestTopics;
  if (topics.length === 0) {
    return undefined;
  }
  return defineConsumer({
    group: options.group ?? requestsGroup,
    topics,
    events: [emailRequested, pushRequested],
    ...(options.retryDelays === undefined ? {} : { retryDelays: options.retryDelays }),
    handle: async (event, { tx, topic }) => {
      const producer = options.producers.byRequestTopic(topic);
      if (producer === undefined) {
        throw new Error(`No producer sends on the topic ${topic}`);
      }
      if (event.type === 'push.requested') {
        await acceptPush(tx, producer, event, options.push);
        return;
      }
      await acceptRequest(tx, producer, event, options);
    },
  });
}
