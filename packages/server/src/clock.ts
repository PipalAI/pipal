import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';

export const clockExtension = defineExtension({
  name: 'pipal.clock',
  tools: [defineTool({
    name: 'current_time',
    description: 'Get the current UTC date and time. Use this to establish time ranges such as the last 24 hours.',
    parameters: obj({}),
    replay: 'safe',
    async execute() {
      return { output: [{ type: 'text', text: new Date().toISOString() }] };
    }
  })]
});
