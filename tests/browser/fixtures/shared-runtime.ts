import { mock } from 'node:test';
import { Harness } from '@earendil-works/pi-durable';

// A duplicate, bundled Pi would open its own harness without ever calling this one.
const open = mock.method(Harness, 'open');
export default { name: 'probe', fetch: () => Response.json(open.mock.callCount()) };
