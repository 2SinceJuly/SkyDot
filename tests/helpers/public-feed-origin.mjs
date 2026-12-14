// Route only the reserved feed fixture hostname to the test's own HTTP origin.
// Real public feed verification uses the normal DNS and TLS paths.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const host = 'updates.skydot.test';
const address = '93.184.216.34';
const origin = new URL(process.env.SKYDOT_TEST_FEED_ORIGIN);
if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1')
  throw Error('Invalid fixture origin');
const lookup = dns.lookup.bind(dns);
dns.lookup = (name, options) =>
  name === host && options?.all
    ? Promise.resolve([{ address, family: 4 }])
    : lookup(name, options);
const get = https.get.bind(https);
https.get = (options, ...rest) =>
  options?.servername === host && options.hostname === address
    ? http.get(
        { ...options, hostname: origin.hostname, port: origin.port },
        ...rest,
      )
    : get(options, ...rest);
syncBuiltinESMExports();
