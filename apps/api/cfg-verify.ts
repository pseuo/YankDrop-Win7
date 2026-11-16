import { config } from './src/lib/env.js';
console.log('env =', config.env);
console.log('authRateLimitPerMin =', config.limits.authRateLimitPerMin);
console.log('globalRateLimitPerMin =', config.limits.globalRateLimitPerMin);
