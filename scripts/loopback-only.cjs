'use strict';

const net = require('node:net');
const connect = net.Socket.prototype.connect;
let blocked = 0;

// net.connect passes a normalized tuple. Direct Socket.connect calls also accept
// (port, host) or an options object. Pass the checked destination on unchanged.
net.Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const options = typeof first === 'object' ? { ...first } : { port: first, host: second };
  if (options.path != null || options.host !== '127.0.0.1') {
    blocked++;
    process.stderr.write('LOOPBACK_ONLY_BLOCKED host=' + options.host + '\n');
    throw Object.assign(new Error('Non-loopback connection blocked'), { code: 'ERR_LOOPBACK_ONLY' });
  }
  const callback = args.at(-1);
  return connect.call(this, options, typeof callback === 'function' ? callback : second);
};

process.on('exit', () => {
  if (blocked) process.stderr.write('LOOPBACK_ONLY_BLOCKED total=' + blocked + '\n');
});
