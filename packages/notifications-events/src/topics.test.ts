import { describe, expect, it } from 'vitest';
import { appOfRequestTopic, outcomeTopicOf, requestTopicOf } from './topics.ts';

describe('the topics of an app', () => {
  it('start with the name of the service, then say what they hold, then name the app', () => {
    expect(requestTopicOf('template-api')).toBe('notifications.requests.template-api');
    expect(outcomeTopicOf('template-api')).toBe('notifications.outcomes.template-api');
  });

  it.each(['Template', 'template api', 'template.api', '-template', ''])(
    'refuse the app name %j',
    (app) => {
      expect(() => requestTopicOf(app)).toThrow(/lower case words joined by dashes/);
      expect(() => outcomeTopicOf(app)).toThrow(/lower case words joined by dashes/);
    }
  );

  it('give the app back from a request topic, and nothing from any other topic', () => {
    expect(appOfRequestTopic('notifications.requests.template-api')).toBe('template-api');
    expect(appOfRequestTopic('notifications.outcomes.template-api')).toBeUndefined();
    expect(appOfRequestTopic('notifications.requests.template-api.dead-letter')).toBeUndefined();
  });
});
