// Address filtering and length-prefixed frames for encrypted peer negotiation.
import { isIP } from 'node:net'
import { relayError } from './relay-transport.js'

export function isLanAddress(address) {
  if (typeof address !== 'string' || address.includes('%')) return false
  const family = isIP(address)
  return (family === 4 && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)) ||
    (family === 6 && /^f[cd]/i.test(address))
}

export function readBytes(socket, size, timeout = 4000, failure = 'pair_handshake_failed') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { done(); reject(relayError('relay_timeout', 504)) }, timeout)
    timer.unref()
    function done() {
      clearTimeout(timer)
      socket.off('readable', read)
      socket.off('close', fail)
      socket.off('end', fail)
      socket.off('error', fail)
    }
    function fail() { done(); reject(relayError(failure)) }
    function read() {
      const bytes = socket.read(size)
      if (bytes) { done(); resolve(bytes) }
      else if (socket.destroyed || socket.readableEnded) fail()
    }
    socket.on('readable', read).once('close', fail).once('end', fail).once('error', fail)
    read()
  })
}

export function offerFrame(body) {
  const length = Buffer.alloc(2)
  length.writeUInt16BE(body.length)
  return Buffer.concat([length, body])
}
