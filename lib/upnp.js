'use strict'
// The local network side: finding speakers, sending them commands and listening for changes.
// Everything stays in the home network, nothing goes through the internet.

const dgram = require('node:dgram')
const http = require('node:http')
const os = require('node:os')
const { encode, tag } = require('./text')

const DEVICES = { AVTransport: '/MediaRenderer', RenderingControl: '/MediaRenderer', ContentDirectory: '/MediaServer' }
const LIMIT = 8 * 1024 * 1024
const REASONS = {
  701: 'nothing to play',
  711: 'no other track in that direction',
  712: 'not possible with the music that is playing',
  714: 'Sonos cannot play this',
  716: 'Sonos cannot find this music',
  800: 'the group of this room has just changed, try again'
}

const path = (service, end) => `${DEVICES[service] || ''}/${service}/${end}`

// `answered` on an error means that the speaker is there, but said no.
function failure (status, body) {
  const code = Number(tag(body, 'errorCode'))
  const refused = status === 401 || status === 403
  const message = refused
    ? 'the speaker refuses local control, turn on UPnP in the Sonos app: Account > Privacy & Security > Connection Security'
    : REASONS[code] || `HTTP ${status}${code ? `, UPnP ${code}` : ''}`
  return Object.assign(new Error(message), { answered: true, refused, code })
}

// `timeout` is for the answer. A speaker that cannot even be reached is given up after 4 seconds.
function request ({ host, port }, { method = 'GET', path, headers, body, timeout = 4000 }) {
  return new Promise((resolve, reject) => {
    const reach = Math.min(timeout, 4000)
    const req = http.request({ host, port, method, path, headers, timeout: reach, agent: false }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        data += chunk
        if (data.length > LIMIT) req.destroy(new Error('answer is too long'))
      })
      res.on('error', reject)
      res.on('end', () => res.statusCode === 200 ? resolve({ data, headers: res.headers }) : reject(failure(res.statusCode, data)))
    })
    req.on('socket', (socket) => socket.once('connect', () => req.setTimeout(timeout)))
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })))
    req.on('error', ({ code, message }) => reject(new Error(`the speaker does not answer (${code || message})`)))
    req.end(body)
  })
}

// Runs one command on a speaker and returns its answer as XML text.
async function command (speaker, service, action, args = {}) {
  const urn = `urn:schemas-upnp-org:service:${service}:1`
  const all = DEVICES[service] === '/MediaRenderer' ? { InstanceID: 0, ...args } : args
  const fields = Object.entries(all).map(([name, value]) => `<${name}>${encode(value)}</${name}>`).join('')
  const body = '<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    `<u:${action} xmlns:u="${urn}">${fields}</u:${action}></s:Body></s:Envelope>`
  const headers = {
    'Content-Type': 'text/xml; charset="utf-8"',
    'Content-Length': Buffer.byteLength(body),
    SOAPAction: `"${urn}#${action}"`
  }
  // A long playlist or a radio station takes the speaker a while.
  const timeout = ['AddURIToQueue', 'SetAVTransportURI', 'Play'].includes(action) ? 20000 : 4000
  return (await request(speaker, { method: 'POST', path: path(service, 'Control'), headers, body, timeout })).data
}

// Asks a speaker to report changes to our address, or renews that. Returns the number of the subscription.
async function subscribe (speaker, service, callback, sid) {
  const headers = { TIMEOUT: 'Second-900', ...(sid ? { SID: sid } : { CALLBACK: `<${callback}>`, NT: 'upnp:event' }) }
  return (await request(speaker, { method: 'SUBSCRIBE', path: path(service, 'Event'), headers })).headers.sid
}

const unsubscribe = (speaker, service, sid) =>
  request(speaker, { method: 'UNSUBSCRIBE', path: path(service, 'Event'), headers: { SID: sid }, timeout: 1000 })

// Our own address, as the speaker sees it.
function ownAddress ({ host, port }) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4')
    const done = (error) => {
      const { address } = error ? {} : socket.address()
      socket.close()
      if (error) reject(error)
      else resolve(address)
    }
    socket.once('error', done)
    socket.connect(port, host, done)
  })
}

// Finds speakers in the local network. Returns the addresses of all that answer, the quickest first.
function search (time = 3000, target = { host: '239.255.255.250', port: 1900 }) {
  const query = `M-SEARCH * HTTP/1.1\r\nHOST: ${target.host}:${target.port}\r\nMAN: "ssdp:discover"\r\nMX: 1\r\n` +
    'ST: urn:schemas-upnp-org:device:ZonePlayer:1\r\n\r\n'
  const own = Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal)
  const found = new Map()
  return new Promise((resolve) => {
    const sockets = own.map(({ address }) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      const send = () => socket.send(query, target.port, target.host, () => {})
      socket.on('error', () => {}) // This network has no multicast, another one may have it.
      socket.on('message', (data) => {
        const text = data.toString()
        const [, host, port] = /^LOCATION:\s*http:\/\/([\d.]+):(\d+)\/xml\/device_description/im.exec(text) || []
        if (host) found.set(`${host}:${port}`, { host, port: Number(port) })
      })
      socket.bind(0, address, () => {
        try { socket.setMulticastInterface(address) } catch {}
        send()
        socket.repeat = setInterval(send, 800)
      })
      return socket
    })
    setTimeout(() => {
      for (const socket of sockets) {
        clearInterval(socket.repeat)
        try { socket.close() } catch {}
      }
      resolve([...found.values()])
    }, time)
  })
}

module.exports = { command, ownAddress, request, search, subscribe, unsubscribe }
