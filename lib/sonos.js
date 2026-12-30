'use strict'
// The Sonos system: finds the rooms, keeps their state up to date and sends them commands.

const { EventEmitter } = require('node:events')
const http = require('node:http')
const { attributes, clean, tag } = require('./text')
const upnp = require('./upnp')

const SECOND = 1000
const MINUTE = 60 * SECOND
const MASTER = { Channel: 'Master' }
// [shuffle][repeat: off, all, one]
const PLAY_MODES = [['NORMAL', 'REPEAT_ALL', 'REPEAT_ONE'], ['SHUFFLE_NOREPEAT', 'SHUFFLE', 'SHUFFLE_REPEAT_ONE']]
const RADIO = /^(x-rincon-mp3radio|x-sonosapi-(stream|radio|hls)|aac|hls-(aac|radio)):/

const rendering = (name) => ({
  read: (room) => room.number('RenderingControl', `Get${name}`, MASTER, `Current${name}`),
  write: (room, value) => room.call('RenderingControl', `Set${name}`, { ...MASTER, [`Desired${name}`]: value })
})
const equalizer = (type) => ({
  read: (room) => room.number('RenderingControl', 'GetEQ', { EQType: type(room) }, 'CurrentValue'),
  write: (room, value) => room.call('RenderingControl', 'SetEQ', { EQType: type(room), DesiredValue: value })
})
const SETTINGS = {
  volume: rendering('Volume'),
  mute: rendering('Mute'),
  night: equalizer(() => 'NightMode'),
  // On the Ultra soundbars DialogLevel is only the level (1 to 4) and SpeechEnhanceEnabled turns it on and off.
  // On the others DialogLevel itself is on (1) or off (0).
  speech: equalizer((room) => room.has('level') ? 'SpeechEnhanceEnabled' : 'DialogLevel'),
  level: equalizer(() => 'DialogLevel'),
  sub: equalizer(() => 'SubEnable'),
  surround: equalizer(() => 'SurroundEnable')
}

// Reads the rooms and groups of one Sonos system. `bonded` are speakers that belong to a room without being one:
// surrounds, subwoofers and the second speaker of a stereo pair. `satellites` are those of a soundbar.
function parseTopology (xml) {
  const rooms = []
  const bonded = []
  const satellites = []
  const addresses = []
  for (const [, leaderId, members] of xml.matchAll(/<ZoneGroup\s[^>]*?Coordinator="([^"]+)"[^>]*>([^]*?)<\/ZoneGroup>/g)) {
    for (const [, kind, text] of members.matchAll(/<(ZoneGroupMember|Satellite)((?:\s+[\w:.-]+="[^"]*")*)\s*\/?>/g)) {
      const member = attributes(text)
      const [, host, port] = /^http:\/\/([^:/]+):(\d+)\//.exec(member.Location) || []
      if (!host || !member.UUID) continue
      addresses.push(`${host}:${port}`)
      const satellite = kind === 'Satellite'
      if (satellite || member.Invisible === '1' || member.IsZoneBridge === '1') {
        bonded.push(member.UUID)
        if (satellite || member.HTSatChanMapSet) satellites.push(member.UUID)
        continue
      }
      const theatre = member.HTSatChanMapSet || ''
      const more = member.MoreInfo || ''
      const [, level] = /(?:^|,)BattPct:(\d+)/.exec(more) || []
      rooms.push({
        id: member.UUID,
        name: member.ZoneName || member.UUID,
        host,
        port: Number(port),
        leaderId,
        sub: /:SW/.test(`${theatre};${member.ChannelMapSet}`),
        surround: /:(LR|RR)/.test(theatre),
        battery: level ? { level: Number(level), charging: /BattChg:CHARGING/.test(more) } : null
      })
    }
  }
  return { rooms, bonded, satellites, addresses }
}

// "Song - Artist", or what a radio station says about the song, or the name of the station.
function songName (uri, track, station) {
  const artist = tag(track, 'dc:creator')
  if (!RADIO.test(uri) || artist) return clean([tag(track, 'dc:title'), artist].filter(Boolean).join(' - '))
  const stream = tag(track, 'r:streamContent').replace(/^ZPSTR_.*/, '')
  const part = (name) => (new RegExp(`${name} ([^|]+)`).exec(stream) || [])[1]
  const words = part('TITLE')
    ? [part('TITLE'), part('ARTIST')]
    : [stream.includes('|') ? '' : stream, tag(station, 'dc:title')]
  return clean(words.filter(Boolean).join(' - '))
}

class Room {
  constructor (system, { id, name, host, port, model = '', software = '', features = [] }) {
    Object.assign(this, { system, id, name, host, port, model, software, leaderId: id })
    this.features = new Set(features)
    this.household = { rooms: [this], favourites: [], readAt: 0 }
    this.media = { source: 'music', playing: false, song: '' }
    this.sound = null
    this.battery = null
    this.online = true
    this.ready = features.length > 0 || Boolean(model)
    this.described = false
    this.lookedAt = 0
    this.lostAt = 0
    this.changes = 0
    this.delays = {}
    this.queue = Promise.resolve()
    this.forget()
  }

  has (feature) { return this.features.has(feature) }
  get isLeader () { return this.leaderId === this.id }
  get leader () { return this.system.rooms.get(this.leaderId) || this }
  get group () { return this.household.rooms.filter((room) => room.leaderId === this.leaderId) }
  get bonded () { return this.system.bonded.has(this.id) }
  // TV sound cannot be paused, so there a muted room counts as off.
  get active () {
    const { source, playing } = this.leader.media
    return playing && !(source === 'tv' && this.sound && this.sound.mute > 0)
  }

  // The speaker reports its changes to us and we have already heard from it.
  get live () {
    return ['RenderingControl', 'AVTransport'].every((service) => this.subscriptions[service] && this.heard.has(service))
  }

  save () {
    const { id, name, host, port, model, software, features } = this
    return { id, name, host, port, model, software, features: [...features] }
  }

  changed () { if (this.ready) this.system.emit('change', this) }

  // ---- Commands to the speaker, one at a time ----

  call (service, action, args) {
    const asked = Date.now()
    const job = this.queue.then(() => this.send(service, action, args, asked))
    this.queue = job.catch(() => {})
    return job
  }

  async send (service, action, args, asked) {
    if (this.bonded) throw new Error('this speaker is part of another room at the moment')
    // The speaker got lost while this one was waiting.
    if (this.lostAt >= asked && !this.online) throw new Error('the speaker does not answer')
    const run = async () => {
      const answer = await upnp.command(this, service, action, args)
      this.seen()
      return answer
    }
    try {
      return await run()
    } catch (error) {
      let last = error
      if (!last.answered) {
        const { host, port } = this
        const reads = /^(Get|Browse)/.test(action)
        // Reading twice does no harm. A command runs again only when the speaker has moved to another address.
        if (!reads) await this.system.discover()
        if (reads || host !== this.host || port !== this.port) {
          try { return await run() } catch (again) { last = again }
        }
      }
      if (last.answered) this.seen()
      else this.lost()
      throw last
    }
  }

  seen () {
    if (this.online || this.bonded) return
    this.online = true
    this.system.log.info(`${this.name}: the speaker is back.`)
    this.changed()
  }

  lost () {
    this.lostAt = Date.now()
    if (this.online) {
      this.online = false
      this.system.log.info(`${this.name}: the speaker does not answer. It may be off, asleep or without network.`)
      this.forget()
      this.changed()
    }
    this.system.findAgain(this)
  }

  async number (service, action, args, field) {
    const text = tag(await this.call(service, action, args), field)
    if (!/^-?\d+$/.test(text)) throw Object.assign(new Error(`${action}: unknown answer`), { answered: true })
    return Number(text)
  }

  // ---- Reading the state ----

  // Abilities are only added. Else one bad moment of a speaker would take a control and its automations from Apple Home.
  mark (feature, present) {
    if (!present || this.has(feature)) return false
    this.features.add(feature)
    return true
  }

  // What this speaker can do. It lists its own services, so this works for models that come out later, too.
  async describe () {
    const { data } = await upnp.request(this, { path: '/xml/device_description.xml' }).catch((error) => {
      if (!error.answered) this.lost()
      throw error
    })
    this.seen()
    const has = (service) => data.includes(`:service:${service}:`)
    const probe = async (type) => {
      try {
        return await this.number('RenderingControl', 'GetEQ', { EQType: type }, 'CurrentValue')
      } catch (error) {
        if (!error.answered) throw error
        return null
      }
    }
    const tv = has('HTControl')
    const night = tv && await probe('NightMode')
    const speech = tv && await probe('DialogLevel')
    const enabled = tv && await probe('SpeechEnhanceEnabled')
    const model = tag(data, 'displayName') || tag(data, 'modelName').replace(/^Sonos /, '')
    const isNumber = (value) => typeof value === 'number'
    const changes = [
      this.mark('tv', tv),
      this.mark('lineIn', has('AudioIn')),
      this.mark('night', isNumber(night)),
      this.mark('speech', isNumber(speech)),
      this.mark('level', isNumber(enabled) && isNumber(speech) && (/ultra/i.test(model) || speech > 1)),
      model !== this.model || !this.ready
    ]
    Object.assign(this, { model, software: tag(data, 'softwareVersion'), described: true, ready: true })
    if (changes.includes(true)) this.system.emit('room', this)
  }

  async readSound () {
    const { changes } = this
    const sound = {}
    for (const key of ['volume', 'mute', 'night', 'speech', 'level', 'sub', 'surround']) {
      if (!['volume', 'mute'].includes(key) && !this.has(key)) continue
      try {
        sound[key] = await SETTINGS[key].read(this)
      } catch (error) {
        if (!error.answered) throw error
        this.system.log.debug(`${this.name}: ${key}: ${error.message}`)
      }
    }
    // A command has changed something in the meantime, so this is already old.
    if (changes !== this.changes && this.sound) return
    this.sound = sound
    this.changed()
  }

  async readMedia () {
    const transport = await this.call('AVTransport', 'GetTransportInfo')
    const info = await this.call('AVTransport', 'GetMediaInfo')
    const position = await this.call('AVTransport', 'GetPositionInfo')
    const mode = this.system.options.modes ? tag(await this.call('AVTransport', 'GetTransportSettings'), 'PlayMode') : ''
    const uri = tag(info, 'CurrentURI')
    const state = tag(transport, 'CurrentTransportState')
    const shuffle = PLAY_MODES.findIndex((row) => row.includes(mode))
    this.media = {
      source: uri.startsWith('x-sonos-htastream:') ? 'tv' : uri.startsWith('x-rincon-stream:') ? 'lineIn' : 'music',
      playing: state === 'PLAYING' || state === 'TRANSITIONING',
      song: songName(uri, tag(position, 'TrackMetaData'), tag(info, 'CurrentURIMetaData')),
      shuffle: Math.max(0, shuffle),
      repeat: shuffle < 0 ? 0 : PLAY_MODES[shuffle].indexOf(mode)
    }
    for (const room of this.group) room.changed()
  }

  async readFavourites () {
    const answer = await this.call('ContentDirectory', 'Browse', {
      ObjectID: 'FV:2',
      BrowseFlag: 'BrowseDirectChildren',
      Filter: '*',
      StartingIndex: 0,
      RequestedCount: 100,
      SortCriteria: ''
    })
    // Shortcuts, such as "Discover Sonos Radio", have no address, so there is nothing to play.
    this.household.favourites = (tag(answer, 'Result').match(/<item[ >][^]*?<\/item>/g) || [])
      .map((item) => {
        const uri = tag(item, 'res')
        return { id: attributes(item.slice(0, item.indexOf('>'))).id || uri, name: clean(tag(item, 'dc:title')), uri, meta: tag(item, 'r:resMD') }
      })
      .filter(({ name, uri }) => name && uri)
    this.system.emit('favourites', this.household)
  }

  // Apple Home is looking. It gets what we know at once, and we check whether that is still true.
  glance () {
    if (!this.bonded && Date.now() - this.lookedAt > (this.online ? 10 : 5) * SECOND) this.look()
  }

  look () {
    this.looking ||= this.readAll()
      .catch((error) => this.system.log.debug(`${this.name}: ${error.message}`))
      .finally(() => { this.looking = null })
    return this.looking
  }

  async readAll () {
    this.lookedAt = Date.now()
    if (!this.described) await this.describe()
    const state = () => JSON.stringify([this.sound, this.media])
    const before = this.live && state()
    await this.readSound()
    if (this.isLeader) await this.readMedia()
    // A change that the speaker has not reported means that its reports get lost, so we ask for them again.
    if (before && before !== state() && !Object.values(this.delays).some(Boolean)) this.forget()
    await this.subscribe()
    if (this.household.speaker === this && !this.household.asked) {
      this.household.asked = true
      await this.readFavourites()
    }
  }

  // ---- Reports of changes from the speaker ----

  forget () {
    this.subscriptions = {}
    this.heard = new Set()
  }

  // We do not want to hear from the speaker any more.
  quit () {
    Object.values(this.delays).forEach(clearTimeout)
    for (const [service, { sid }] of Object.entries(this.subscriptions)) upnp.unsubscribe(this, service, sid).catch(() => {})
    this.delays = {}
    this.forget()
  }

  subscribe () {
    this.subscribing ||= this.askForReports().finally(() => { this.subscribing = null })
    return this.subscribing
  }

  async askForReports () {
    const { system } = this
    for (const service of ['RenderingControl', 'AVTransport', 'ZoneGroupTopology', 'ContentDirectory']) {
      if (system.stopped || this.bonded || !system.server || !system.server.listening) return
      const { sid, until = 0 } = this.subscriptions[service] || {}
      const needed = ['RenderingControl', 'AVTransport'].includes(service) || this.household.speaker === this
      if (!needed || Date.now() < until) continue
      try {
        const callback = `http://${await upnp.ownAddress(this)}:${system.server.address().port}/${this.id}/${service}`
        if (!sid) this.heard.delete(service)
        const number = await upnp.subscribe(this, service, callback, sid)
        this.subscriptions[service] = { sid: number, until: Date.now() + 10 * MINUTE }
      } catch (error) {
        delete this.subscriptions[service]
        if (!error.answered) throw error
        system.log.debug(`${this.name}: reports of ${service}: ${error.message}`)
      }
    }
  }

  report (service, body) {
    this.heard.add(service)
    if (service === 'ZoneGroupTopology') {
      const state = tag(body, 'ZoneGroupState')
      if (state) this.system.update(state)
    } else if (service === 'ContentDirectory') {
      // Most of these reports are about the queue. The first one always counts.
      const { household } = this
      const version = tag(body, 'FavoritesUpdateID')
      if ('version' in household && (!version || version === household.version)) return
      household.version = version
      this.touch(service)
    } else {
      this.touch(service)
    }
  }

  // Waits a moment, since a speaker often reports several changes in a row.
  touch (service) {
    clearTimeout(this.delays[service])
    this.delays[service] = setTimeout(async () => {
      this.delays[service] = null
      try {
        if (service === 'RenderingControl') await this.readSound()
        else if (service === 'ContentDirectory') await this.readFavourites()
        else if (this.isLeader) await this.readMedia()
      } catch (error) {
        this.system.log.debug(`${this.name}: ${error.message}`)
      }
    }, 250)
  }

  // ---- What Apple Home can do ----

  async set (values) {
    this.changes++
    try {
      for (const [key, value] of Object.entries(values)) await SETTINGS[key].write(this, value)
    } finally {
      this.changes++
    }
    if (this.sound) Object.assign(this.sound, values)
    this.changed()
  }

  // While a slider moves, only the newest value counts.
  setVolume (value) {
    this.volumeWanted = value
    this.volumeJob ||= (async () => {
      try {
        let sent
        while (sent !== this.volumeWanted) {
          sent = this.volumeWanted
          await this.set({ volume: sent })
        }
      } finally {
        this.volumeJob = null
      }
    })()
    return this.volumeJob
  }

  async changeVolume (step) {
    this.changes++
    await this.call('RenderingControl', 'SetRelativeVolume', { ...MASTER, Adjustment: step })
    await this.readSound()
  }

  // Shows what really plays, a moment after a command.
  async settle () {
    await new Promise((resolve) => setTimeout(resolve, 300))
    await this.readMedia()
  }

  play () { return this.call('AVTransport', 'Play', { Speed: 1 }) }

  async pause () {
    try {
      await this.call('AVTransport', 'Pause')
    } catch (error) {
      if (!error.answered) throw error
      // A stream that cannot pause is stopped. Music that is already paused is fine as it is.
      if (this.media.playing) await this.call('AVTransport', 'Stop')
    }
  }

  // Music starts and pauses for the whole group, as in the Sonos app.
  async power (on) {
    const { leader } = this
    if (leader.media.source === 'tv') return this.set({ mute: on ? 0 : 1 })
    await (on ? leader.play() : leader.pause())
    await leader.settle()
  }

  async skip (forward) {
    const { leader } = this
    try {
      await leader.call('AVTransport', forward ? 'Next' : 'Previous')
    } catch (error) {
      if (forward || !error.answered) throw error
      // Before the first song there is nothing, so that one starts again.
      await leader.call('AVTransport', 'Seek', { Unit: 'REL_TIME', Target: '0:00:00' })
    }
    await leader.settle()
  }

  async open (uri, meta = '') {
    await this.call('AVTransport', 'SetAVTransportURI', { CurrentURI: uri, CurrentURIMetaData: meta })
    await this.play()
    await this.settle()
  }

  playTv () { return this.open(`x-sonos-htastream:${this.id}:spdif`) }
  playLineIn () { return this.open(`x-rincon-stream:${this.id}`) }

  async playMusic () {
    const { leader } = this
    if (leader.media.source !== 'music') return this.open(`x-rincon-queue:${this.id}#0`)
    try {
      await leader.play()
    } catch (error) {
      if (!error.answered) throw error
      // What played last is gone, for example AirPlay. The queue may still hold something.
      return leader.open(`x-rincon-queue:${leader.id}#0`)
    }
    await leader.settle()
  }

  async playFavourite ({ uri, meta }) {
    const { leader } = this
    // Radio and audio books play as they are. Songs, albums and playlists go into the queue, so next and previous work.
    if (RADIO.test(uri) || /^x-(sonos-http:sonos|rincon-stream|sonos-htastream)/.test(uri) || /\.audio(Book|Broadcast)\b/.test(meta)) {
      return leader.open(uri, meta)
    }
    await leader.call('AVTransport', 'RemoveAllTracksFromQueue')
    await leader.call('AVTransport', 'AddURIToQueue', {
      EnqueuedURI: uri,
      EnqueuedURIMetaData: meta,
      DesiredFirstTrackNumberEnqueued: 0,
      EnqueueAsNext: 0
    })
    await leader.open(`x-rincon-queue:${leader.id}#0`)
  }

  async setMode (change) {
    const { leader } = this
    const { shuffle, repeat } = { ...leader.media, ...change }
    await leader.call('AVTransport', 'SetPlayMode', { NewPlayMode: PLAY_MODES[shuffle][repeat] })
    await leader.settle()
  }

  // Joins the group that plays, or the biggest one of those.
  async join () {
    const others = new Set(this.household.rooms.filter((room) => room.leaderId !== this.leaderId).map((room) => room.leader))
    const [best] = [...others].filter((leader) => leader.media.playing).sort((a, b) => b.group.length - a.group.length)
    if (!best) throw new Error('no other room is playing')
    await this.call('AVTransport', 'SetAVTransportURI', { CurrentURI: `x-rincon:${best.id}`, CurrentURIMetaData: '' })
    await this.regrouped()
  }

  async leave () {
    await this.call('AVTransport', 'BecomeCoordinatorOfStandaloneGroup')
    await this.regrouped()
  }

  async regrouped () {
    try {
      await this.system.readTopology(this)
    } catch (error) {
      // The change was made. The speaker reports the new groups anyway.
      this.system.log.debug(`${this.name}: ${error.message}`)
    }
  }
}

// Events: "room" when a room is ready, back or has got new abilities, "gone" when it has become part of another room,
// "change" when its state has changed and "favourites" when the Sonos favourites of a household have changed.
class Sonos extends EventEmitter {
  constructor (log, { hosts = [], port = 0, modes = false } = {}) {
    super()
    this.log = log
    this.options = { hosts, port, modes }
    this.rooms = new Map()
    this.bonded = new Map() // Rooms that are part of another one at the moment.
    this.searchedAt = 0
    this.told = new Set()
  }

  // Trouble with one room must not stop the others, or even Homebridge.
  emit (event, ...args) {
    try {
      return super.emit(event, ...args)
    } catch (error) {
      this.log.error(`${args[0].name || event}: ${error.stack}`)
      return false
    }
  }

  // `saved` are the rooms from the last time, so that Apple Home has them right after a restart.
  async start (saved = []) {
    for (const one of saved) {
      const room = new Room(this, one)
      this.rooms.set(room.id, room)
      this.emit('room', room)
    }
    this.server = http.createServer((req, res) => this.receive(req, res))
    await new Promise((resolve) => {
      this.server.on('error', (error) => {
        this.log.warn(`Changes will show up with a delay (${error.message}).`)
        resolve()
      })
      this.server.listen(this.options.port, '0.0.0.0', resolve)
    })
    if (this.stopped) return this.stop()
    this.timer = setInterval(() => this.tick(), 30 * SECOND)
    for (const room of this.rooms.values()) room.look()
    await this.discover()
    if (!this.rooms.size) {
      this.log.warn('No Sonos speaker found, I will keep looking. The speakers must be in the same network as Homebridge ' +
        'and UPnP must be on in the Sonos app (Account > Privacy & Security > Connection Security).')
    }
  }

  stop () {
    this.stopped = true
    clearInterval(this.timer)
    for (const room of this.rooms.values()) room.quit()
    if (this.server) {
      this.server.close()
      this.server.closeAllConnections()
    }
  }

  receive (req, res) {
    const [, id, service] = req.url.split('/')
    const room = this.rooms.get(id)
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 8 * 1024 * 1024) req.destroy()
    })
    req.on('error', () => {})
    req.on('end', () => {
      res.end()
      // Only the speaker itself may report its changes.
      if (req.method === 'NOTIFY' && room && (req.socket.remoteAddress || '').endsWith(room.host)) room.report(service, body)
    })
  }

  // Looks for speakers, at most once a minute.
  discover () {
    if (this.searching) return this.searching
    if (this.stopped || Date.now() - this.searchedAt < MINUTE) return Promise.resolve()
    this.searchedAt = Date.now()
    this.searching = this.search()
      .catch((error) => this.log.debug(`search: ${error.message}`))
      .finally(() => { this.searching = null })
    return this.searching
  }

  async search () {
    const { hosts } = this.options
    // The addresses from the settings may be out of date, then the network is searched, too.
    if (!hosts.length || !await this.visit(hosts, true)) await this.visit(await upnp.search())
  }

  // Asks speakers for the rooms in their system. Returns whether one of them has answered.
  async visit (addresses, expected = false) {
    const known = new Set()
    let answered = false
    for (const address of addresses) {
      const { host, port } = address
      if (known.has(`${host}:${port}`)) continue
      try {
        const answer = await upnp.command(address, 'ZoneGroupTopology', 'GetZoneGroupState')
        this.update(tag(answer, 'ZoneGroupState')).forEach((one) => known.add(one))
        answered = true
      } catch (error) {
        const message = `${host}: ${error.message}`
        // Once is enough in the log.
        const news = (error.refused || (expected && !error.answered)) && !this.told.has(message)
        this.told.add(message)
        this.log[news ? 'warn' : 'debug'](message)
        if (!error.answered || error.refused) continue
        answered = true
        await this.meet(address).catch((error) => this.log.debug(`${host}: ${error.message}`))
      }
    }
    return answered
  }

  // A very large system cannot answer the question above, but its speakers do report their rooms.
  async meet (address) {
    const { data } = await upnp.request(address, { path: '/xml/device_description.xml' })
    const [, id] = /<UDN>uuid:(RINCON_\w+)</.exec(data) || []
    if (!id || this.rooms.has(id)) return
    const room = new Room(this, { ...address, id, name: tag(data, 'roomName') || id })
    this.rooms.set(id, room)
    room.household.speaker = room
    await room.subscribe()
  }

  // A lost speaker may have a new address. The others in the household know it, otherwise we have to search.
  findAgain (room) {
    const other = room.household.rooms.find(({ online }) => online)
    const job = other ? this.readTopology(other) : this.discover()
    job.catch((error) => this.log.debug(`${room.name}: ${error.message}`))
  }

  async readTopology (room) {
    room.household.readAt = Date.now()
    this.update(tag(await room.call('ZoneGroupTopology', 'GetZoneGroupState'), 'ZoneGroupState'))
  }

  // Takes over the rooms, groups and addresses. Returns the addresses of all speakers in this system.
  update (xml) {
    const { rooms: found, bonded, satellites, addresses } = parseTopology(xml)
    if (!found.length || this.stopped) return addresses
    for (const id of bonded) {
      const room = this.rooms.get(id)
      if (!room) continue
      this.rooms.delete(id)
      this.bonded.set(id, room)
      room.quit()
      Object.assign(room, { online: false, described: false })
      // Two Move 2 or Play are surround speakers only while they stand near the soundbar. Such a room keeps its place in
      // Apple Home, else its name, automations and scenes would be lost each time.
      const returns = satellites.includes(id) && room.has('battery')
      this.log.info(`${room.name}: the speaker is ${returns ? 'a surround speaker' : 'part of another room'} now.`)
      if (!returns) this.emit('gone', room)
    }
    const known = found.map(({ id }) => this.rooms.get(id)).find(Boolean)
    const household = known ? known.household : { favourites: [] }
    household.readAt = Date.now()
    household.rooms = found.map(({ sub, surround, ...rest }) => {
      const back = this.bonded.get(rest.id)
      const room = this.rooms.get(rest.id) || back || new Room(this, rest)
      this.rooms.set(room.id, room)
      this.bonded.delete(room.id)
      const { name, host, port, leaderId } = room
      Object.assign(room, rest, { household, battery: rest.battery || room.battery })
      const moved = host !== room.host || port !== room.port
      if (moved) room.forget()
      const news = [Boolean(back), moved, name !== room.name, room.mark('sub', sub), room.mark('surround', surround),
        room.mark('battery', Boolean(room.battery)), room.mark('group', found.length > 1)]
      if (room.ready && news.includes(true)) this.emit('room', room)
      // The new leader of a group knows what plays, so does a room that has just left one.
      if (leaderId !== room.leaderId && room.isLeader) room.touch('AVTransport')
      return room
    })
    for (const room of household.rooms) {
      if (room.described) room.changed()
      else room.look()
    }
    this.pickSpeaker(household)
    return addresses
  }

  // One speaker of each household reports its rooms, groups and favourites.
  pickSpeaker (household) {
    const { rooms, speaker } = household
    if (speaker && speaker.online && rooms.includes(speaker)) return
    household.speaker = rooms.find(({ online }) => online) || rooms[0]
    if (household.speaker.described) household.speaker.subscribe().catch((error) => this.log.debug(error.message))
  }

  tick () {
    const now = Date.now()
    const rooms = [...this.rooms.values()]
    if (!rooms.some(({ online }) => online)) this.discover()
    for (const household of new Set(rooms.map((room) => room.household))) {
      this.pickSpeaker(household)
      const { speaker, readAt } = household
      const often = speaker.heard.has('ZoneGroupTopology') ? 10 * MINUTE : MINUTE
      if (speaker.online && now - readAt > often - SECOND) {
        this.readTopology(speaker).catch((error) => this.log.debug(`${speaker.name}: ${error.message}`))
        if (!speaker.heard.has('ContentDirectory')) speaker.touch('ContentDirectory')
      }
    }
    // With reports from the speaker this is only a check that it is still there.
    for (const room of rooms) if (now - room.lookedAt > (room.live ? 2 * MINUTE : 30 * SECOND) - SECOND) room.look()
  }
}

module.exports = { PLAY_MODES, Sonos, parseTopology, songName }
