import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';

export const clockExtension = defineExtension({
  name: 'pipal.clock',
  tools: [defineTool({
    name: 'current_time',
    description: 'Get fresh UTC time only when the request timestamp is too old.',
    parameters: obj({}),
    replay: 'safe',
    async execute() {
      return { output: [{ type: 'text', text: new Date().toISOString() }] };
    }
  })]
});
