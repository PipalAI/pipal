export default {
  name: 'example.clock',
  tools: [{
    name: 'current_time',
    description: 'Get the current UTC date and time.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return { output: [{ type: 'text', text: new Date().toISOString() }] };
    }
  }]
};
