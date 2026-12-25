import Meting from '@meting/core';
import { createAggregateHandler } from '../lib/aggregate-handler.js';

// Vercel Node.js runtime is the default. Meting uses Node's built-in crypto APIs.
export const config = { maxDuration: 30 };
export default createAggregateHandler(Meting);
