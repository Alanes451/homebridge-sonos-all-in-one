'use strict'
// A pretend Sonos household for the tests: several speakers on this computer, each on a port of its own, that answer
// like real ones, form groups, report their changes and can be unplugged.

const dgram = require('node:dgram')
const http = require('node:http')
const { encode, tag } = require('../lib/text')

const didl = (inner) => '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
  `xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">${inner}</DIDL-Lite>`
const stationInfo = didl('<item id="F00092020s1" parentID="F" restricted="true"><dc:title>Rádio_FM</dc:title>' +
  '<upnp:class>object.item.audioItem.audioBroadcast</upnp:class></item>')
const playlistInfo = didl('<item id="1006206c" parentID="P" restricted="true"><dc:title>Môj playlist</dc:title>' +
  '<upnp:class>object.container.playlistContainer.#x</upnp:class></item>')
const FAVOURITES = [
  ['Discover Sonos Radio', '', '', 'shortcut', 3],
  ['Rádio_FM', 'x-sonosapi-stream:s1?sid=254&flags=32', stationInfo, 'instantPlay', 7],
  ['Môj playlist ❤️', 'x-rincon-cpcontainer:1006206cspotify%3aplaylist?sid=9&flags=8300', playlistInfo, 'instantPlay', 12]
]
const TRACKS = [
  ['Amerika', 'Lucie'],
  ['Tom & Jerry <live> "x"', 'Peha'],
  ['🔥 Oheň 🔥', 'IMT Smile, Ivan Tásler'],
  ['Čerešne', 'Hana Hegerová']
]
const REPORTED = ['AVTransport', 'RenderingControl']

class Speaker {
  constructor (home, index, { name, model, tv = false, lineIn = false, eq = {}, bonded = [], battery, port = 0, id }) {
    Object.assign(this, { home, name, model, tv, lineIn, eq: { ...eq }, bonded, battery, port })
    this.id = id || `RINCON_B8E93700000${index}01400`
    this.leaderId = this.id
    Object.assign(this, { volume: 10, mute: 0, state: 'STOPPED', uri: `x-rincon-queue:${this.id}#0`, meta: '', stream: '' })
    Object.assign(this, { track: 0, tracks: TRACKS, mode: 'NORMAL', visible: true, refuses: false, slow: 0, subscriptions: [], log: [], asked: 0 })
  }

  async plugIn () {
    this.server = http.createServer((req, res) => this.receive(req, res))
    await new Promise((resolve) => this.server.listen(this.port, '127.0.0.1', resolve))
    this.port = this.server.address().port
  }

  async unplug () {
    this.subscriptions = []
    const closed = new Promise((resolve) => this.server.close(resolve))
    this.server.closeAllConnections()
    await closed
  }

  // As if somebody used the Sonos app.
  change (values) {
    for (const [key, value] of Object.entries(values)) {
      if (key in this.eq) this.eq[key] = value
      else this[key] = value
    }
    REPORTED.forEach((service) => this.report(service))
  }

  report (service) {
    const inside = {
      ZoneGroupTopology: () => `<ZoneGroupState>${encode(this.home.topology())}</ZoneGroupState>`,
      ContentDirectory: () => `<FavoritesUpdateID>${this.home.favouritesVersion}</FavoritesUpdateID>`
    }[service] || (() => '<LastChange>x</LastChange>')
    const body = `<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0"><e:property>${inside()}</e:property></e:propertyset>`
    for (const { callback, sid } of this.subscriptions.filter((one) => one.service === service)) {
      const req = http.request(callback, { method: 'NOTIFY', agent: false, headers: { NT: 'upnp:event', NTS: 'upnp:propchange', SID: sid } })
      req.on('error', () => {})
      req.on('response', (res) => res.resume())
      req.end(body)
    }
  }

  description () {
    const service = (name) => `<service><serviceType>urn:schemas-upnp-org:service:${name}:1</serviceType></service>`
    return '<?xml version="1.0" encoding="utf-8" ?><root xmlns="urn:schemas-upnp-org:device-1-0"><device>' +
      '<deviceType>urn:schemas-upnp-org:device:ZonePlayer:1</deviceType>' +
      `<friendlyName>127.0.0.1 - Sonos ${this.model} - ${this.id}</friendlyName><manufacturer>Sonos, Inc.</manufacturer>` +
      `<modelNumber>S00</modelNumber><modelName>Sonos ${this.model}</modelName><softwareVersion>92.1-58200</softwareVersion>` +
      `<displayName>${this.model}</displayName><roomName>${encode(this.name)}</roomName><UDN>uuid:${this.id}</UDN><serviceList>${service('AlarmClock')}${service('ZoneGroupTopology')}` +
      `${this.tv ? service('HTControl') : ''}${this.lineIn ? service('AudioIn') : ''}</serviceList></device></root>`
  }

  trackInfo () {
    if (this.uri.startsWith('x-rincon-queue')) {
      const [title, artist] = this.tracks[this.track]
      return didl('<item id="-1" parentID="-1" restricted="true"><res protocolInfo="x" duration="0:03:55">x-sonos-spotify:t?sid=9&amp;sn=1</res>' +
        `<r:streamContent></r:streamContent><dc:title>${encode(title)}</dc:title><upnp:class>object.item.audioItem.musicTrack</upnp:class>` +
        `<dc:creator>${encode(artist)}</dc:creator></item>`)
    }
    if (this.uri.startsWith('x-sonosapi-stream')) {
      return didl('<item id="-1" parentID="-1" restricted="true"><res protocolInfo="x">aac://http://x/y.aac</res>' +
        `<r:streamContent>${encode(this.stream)}</r:streamContent><dc:title>y.aac</dc:title><upnp:class>object.item</upnp:class></item>`)
    }
    return didl('<item id="-1" parentID="-1" restricted="true"><res protocolInfo="spdif">x</res><upnp:class>object.item</upnp:class></item>')
  }

  receive (req, res) {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      this.asked++
      if (this.slow) await new Promise((resolve) => setTimeout(resolve, this.slow))
      if (this.refuses) {
        res.statusCode = 403
        return res.end()
      }
      if (req.url === '/xml/device_description.xml') return res.end(this.description())
      const service = req.url.split('/').at(-2)
      if (req.method === 'SUBSCRIBE') return this.subscribe(service, req.headers, res)
      if (req.method === 'UNSUBSCRIBE') {
        this.subscriptions = this.subscriptions.filter(({ sid }) => sid !== req.headers.sid)
        return res.end()
      }
      const [, action] = /#(\w+)"/.exec(req.headers.soapaction)
      const answer = this.run(action, (name) => tag(body, name))
      if (typeof answer === 'number') {
        res.statusCode = 500
        return res.end(`<s:Fault><detail><UPnPError><errorCode>${answer}</errorCode></UPnPError></detail></s:Fault>`)
      }
      if (!/^(Get|Browse)/.test(action)) this.log.push(action)
      const fields = Object.entries(answer || {}).map(([name, value]) => `<${name}>${encode(value)}</${name}>`).join('')
      res.end('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
        `<u:${action}Response xmlns:u="x">${fields}</u:${action}Response></s:Body></s:Envelope>`)
    })
  }

  subscribe (service, { sid, callback }, res) {
    const known = this.subscriptions.find((one) => one.sid === sid)
    if (sid && !known) {
      res.statusCode = 412
      return res.end()
    }
    const one = known || { service, sid: `uuid:${this.id}_${service}_${++this.home.count}`, callback: /<(.*)>/.exec(callback)[1] }
    if (!known) {
      this.subscriptions.push(one)
      setTimeout(() => this.report(service), 20)
    }
    res.setHeader('SID', one.sid)
    res.setHeader('TIMEOUT', 'Second-900')
    res.end()
  }

  // Does what the command says and returns the fields of the answer, or the number of an error.
  run (action, field) {
    const later = (...services) => { setTimeout(() => services.forEach((service) => this.report(service)), 5) }
    const type = field('EQType')
    const desired = Number(field('DesiredValue'))
    const reads = {
      GetVolume: () => ({ CurrentVolume: this.volume }),
      GetMute: () => ({ CurrentMute: this.mute }),
      GetEQ: () => type in this.eq ? { CurrentValue: this.eq[type] } : 402,
      GetZoneGroupState: () => this.home.huge ? 501 : { ZoneGroupState: this.home.topology() },
      GetTransportInfo: () => ({ CurrentTransportState: this.state, CurrentTransportStatus: 'OK', CurrentSpeed: 1 }),
      GetTransportSettings: () => ({ PlayMode: this.mode, RecQualityMode: 'NOT_IMPLEMENTED' }),
      GetMediaInfo: () => ({ NrTracks: this.tracks.length, CurrentURI: this.uri, CurrentURIMetaData: this.meta }),
      GetPositionInfo: () => ({ Track: this.track + 1, TrackMetaData: this.trackInfo(), RelTime: '0:00:01' }),
      Browse: () => field('ObjectID') === 'FV:2' ? { Result: this.home.favourites(), NumberReturned: this.home.list.length, TotalMatches: this.home.list.length } : 701
    }
    const sound = {
      SetVolume: () => { this.volume = Number(field('DesiredVolume')) },
      SetRelativeVolume: () => { this.volume = Math.min(100, Math.max(0, this.volume + Number(field('Adjustment')))) },
      SetMute: () => { this.mute = Number(field('DesiredMute')) },
      SetEQ: () => {
        if (!(type in this.eq)) return 402
        // The Ultra soundbars take the levels 1 to 4 only.
        if (type === 'DialogLevel' && 'SpeechEnhanceEnabled' in this.eq && (desired < 1 || desired > 4)) return 402
        this.eq[type] = desired
      }
    }
    const inQueue = this.uri.startsWith('x-rincon-queue')
    const leading = {
      Play: () => {
        if (!this.uri || (inQueue && !this.tracks.length)) return 701
        this.state = 'PLAYING'
      },
      Pause: () => {
        if (this.state !== 'PLAYING') return 701
        this.state = 'PAUSED_PLAYBACK'
      },
      Stop: () => { this.state = 'STOPPED' },
      Next: () => {
        if (!inQueue || this.track >= this.tracks.length - 1) return 711
        this.track++
      },
      Previous: () => {
        if (!inQueue || this.track < 1) return 711
        this.track--
      },
      Seek: () => {},
      SetPlayMode: () => {
        if (!inQueue) return 712
        this.mode = field('NewPlayMode')
      }
    }
    const always = {
      SetAVTransportURI: () => {
        const uri = field('CurrentURI')
        const [, leaderId] = /^x-rincon:(\w+)/.exec(uri) || []
        this.home.move(this, leaderId || this.id)
        Object.assign(this, { uri, meta: field('CurrentURIMetaData'), state: 'STOPPED' })
      },
      BecomeCoordinatorOfStandaloneGroup: () => {
        this.home.move(this, this.id)
        Object.assign(this, { uri: `x-rincon-queue:${this.id}#0`, state: 'STOPPED' })
      },
      RemoveAllTracksFromQueue: () => { this.tracks = [] },
      AddURIToQueue: () => {
        this.added = { uri: field('EnqueuedURI'), meta: field('EnqueuedURIMetaData') }
        Object.assign(this, { tracks: TRACKS, track: 0 })
      }
    }
    if (reads[action]) return reads[action]()
    if (sound[action]) {
      const answer = sound[action]()
      later('RenderingControl')
      return answer
    }
    if (leading[action] && this.leaderId !== this.id) return 800
    const job = leading[action] || always[action]
    if (!job) return 401
    const answer = job()
    later('AVTransport')
    return answer
  }
}

class Household {
  constructor (speakers) {
    this.count = 0
    this.favouritesVersion = 'RINCON_1,1'
    this.list = FAVOURITES
    this.speakers = speakers.map((speaker, index) => new Speaker(this, index + 1, speaker))
  }

  async start () {
    for (const speaker of this.speakers) await speaker.plugIn()
    return this
  }

  async stop () {
    if (this.socket) this.socket.close()
    for (const speaker of this.speakers) if (speaker.server.listening) await speaker.unplug()
  }

  find (name) { return this.speakers.find((speaker) => speaker.name === name) }

  // Answers to a search in the network, as the first speaker does.
  announce (port) {
    const [first] = this.speakers
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    this.socket.on('message', (data, from) => {
      if (!/M-SEARCH[^]*ZonePlayer/.test(data)) return
      this.socket.send('HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age = 1800\r\nEXT:\r\n' +
        `LOCATION: http://127.0.0.1:${first.port}/xml/device_description.xml\r\nSERVER: Linux UPnP/1.0 Sonos/92.1-58200 (S45)\r\n` +
        `ST: urn:schemas-upnp-org:device:ZonePlayer:1\r\nUSN: uuid:${first.id}::urn:schemas-upnp-org:device:ZonePlayer:1\r\n` +
        'X-RINCON-HOUSEHOLD: Sonos_abc\r\n\r\n', from.port, from.address)
    })
    return new Promise((resolve) => this.socket.bind(port, resolve))
  }

  favourites () {
    return didl(this.list.map(([title, uri, meta, kind, number]) => `<item id="FV:2/${number}" parentID="FV:2" restricted="false">` +
      `<dc:title>${encode(title)}</dc:title><upnp:class>object.itemobject.item.sonos-favorite</upnp:class>` +
      `<res protocolInfo="x:*:*:*">${encode(uri)}</res><r:type>${kind}</r:type><r:resMD>${encode(meta)}</r:resMD></item>`).join(''))
  }

  // Puts a speaker into the group of another one, or into its own.
  move (speaker, leaderId) {
    const rest = this.speakers.filter((one) => one !== speaker && one.leaderId === speaker.id)
    if (speaker.leaderId === leaderId && !rest.length) return
    // Who leaves as the leader hands the music over to the next one.
    if (rest.length) {
      const [heir] = rest
      Object.assign(heir, { uri: `x-rincon-queue:${heir.id}#0`, state: speaker.state, track: speaker.track })
      rest.forEach((one) => { one.leaderId = heir.id })
    }
    speaker.leaderId = leaderId
    this.reportTopology()
  }

  // As if a portable speaker was put down behind the sofa, where it is a surround speaker of the soundbar, or taken away again.
  serve (speaker, soundbar = null) {
    speaker.serves = soundbar && soundbar.id
    this.move(speaker, soundbar ? soundbar.id : speaker.id)
    this.reportTopology()
  }

  reportTopology () {
    setTimeout(() => this.speakers.forEach((speaker) => speaker.server.listening && speaker.report('ZoneGroupTopology')), 10)
  }

  // As if somebody had changed the favourites in the Sonos app.
  setFavourites (list) {
    this.list = list
    this.favouritesVersion = `RINCON_1,${++this.count}`
    this.speakers.forEach((speaker) => speaker.server.listening && speaker.report('ContentDirectory'))
  }

  topology () {
    const attribute = (values) => Object.entries(values).map(([name, value]) => ` ${name}="${encode(value)}"`).join('')
    const location = (port) => `http://127.0.0.1:${port}/xml/device_description.xml`
    const more = ({ battery }) => battery
      ? `RawBattPct:${battery.level},BattPct:${battery.level},BattChg:${battery.charging ? 'CHARGING' : 'NOT_CHARGING'},BattTmp:27`
      : ''
    const plugged = this.speakers.filter(({ server }) => server && server.listening)
    const present = plugged.filter(({ serves }) => !serves)
    const member = (speaker) => {
      const { id, name, port, bonded, visible } = speaker
      const guests = plugged.filter(({ serves }) => serves === id)
      const satellites = [
        ...bonded.map((channel, index) => ({ channel, id: `${id.slice(0, 16)}${index}F01400`, at: 'http://127.0.0.9:1400/xml/device_description.xml' })),
        ...guests.map((one, index) => ({ channel: ['LR', 'RR'][index], id: one.id, at: location(one.port), more: more(one) }))
      ]
      const map = [`${id}:LF,RF`, ...satellites.map((one) => `${one.id}:${one.channel}`)].join(';')
      const values = {
        UUID: id,
        Location: location(port),
        ZoneName: name,
        ...(visible ? {} : { Invisible: 1 }),
        ...(satellites.length && { HTSatChanMapSet: map }),
        SoftwareVersion: '92.1-58200',
        MoreInfo: more(speaker)
      }
      const inside = satellites.map((one) => `<Satellite${attribute({ UUID: one.id, Location: one.at, ZoneName: name, Invisible: 1, HTSatChanMapSet: map, MoreInfo: one.more || '' })}/>`)
      return `<ZoneGroupMember${attribute(values)}>${inside.join('')}</ZoneGroupMember>`
    }
    const groups = [...new Set(present.map(({ leaderId }) => leaderId))].map((leaderId) =>
      `<ZoneGroup Coordinator="${leaderId}" ID="${leaderId}:${this.count}">` +
      `${present.filter((speaker) => speaker.leaderId === leaderId).map(member).join('')}</ZoneGroup>`)
    return `<ZoneGroupState><ZoneGroups>${groups.join('')}</ZoneGroups><VanishedDevices></VanishedDevices></ZoneGroupState>`
  }
}

// A home with one of each kind.
const HOME = [
  {
    name: 'Living Room',
    model: 'Arc Ultra',
    tv: true,
    eq: { NightMode: 0, DialogLevel: 2, SpeechEnhanceEnabled: 0, SubEnable: 1, SurroundEnable: 1 },
    bonded: ['LR', 'RR', 'SW']
  },
  { name: 'Kitchen', model: 'Era 100', lineIn: true },
  { name: 'Bedroom', model: 'Ray', tv: true, eq: { NightMode: 0, DialogLevel: 0 } },
  { name: 'Garden & Pool', model: 'Move 2', lineIn: true, battery: { level: 85, charging: false } }
]

module.exports = { FAVOURITES, HOME, Household }
