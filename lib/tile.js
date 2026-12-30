'use strict'
// The now playing tile of a room. For Apple Home it is a television: it shows the song as the name of the chosen
// input, the inputs start music, TV, line-in and Sonos favourites, and the remote in Control Centre works, too.

const { setTimeout: sleep } = require('node:timers/promises')
const { clean, fit, nameFor } = require('./text')

const [SONG, NEXT, PREVIOUS, TV, LINE_IN, FAVOURITE] = [1, 2, 3, 4, 5, 6]
const SLOTS = 30

class Tile {
  // `saved` is what the person has renamed or hidden in Apple Home.
  constructor (platform, room, saved) {
    const { api, settings: { words, zpTile } } = platform
    const { hap, platformAccessory: PlatformAccessory } = api
    const { Service, Characteristic: C, Categories, uuid, encode } = hap
    Object.assign(this, { platform, room, C, saved: Object.assign(saved, { names: {}, hidden: {}, favourites: {}, ...saved }) })
    saved.name ||= nameFor(room.name, 'Sonos')
    // This name goes through the network, which takes 63 bytes, and Homebridge adds five. With more there is no tile, and
    // Homebridge 1 even stops. Apple Home shows the full name.
    const name = fit(saved.name, 58) || 'Sonos'
    // Homebridge ZP makes its television accessory with the first word. The person can keep that one.
    const accessory = new PlatformAccessory(name, zpTile
      ? uuid.generate(`TV${room.id.slice(6)}`).toUpperCase()
      : uuid.generate(`SonosTile:${room.id}`), Categories.SPEAKER)
    platform.describe(accessory, room)

    const tv = accessory.addService(Service.Television, name, 'tv')
    tv.setPrimaryService(true)
    tv.setCharacteristic(C.SleepDiscoveryMode, C.SleepDiscoveryMode.ALWAYS_DISCOVERABLE)
      .setCharacteristic(C.ConfiguredName, saved.name)
    tv.getCharacteristic(C.ConfiguredName).onSet((value) => {
      saved.name = value
      platform.save()
    })
    const speaker = accessory.addService(Service.TelevisionSpeaker, nameFor(name, 'Speaker'), 'tvSpeaker')
    speaker.setCharacteristic(C.Active, 1).setCharacteristic(C.VolumeControlType, C.VolumeControlType.ABSOLUTE)
    tv.addLinkedService(speaker)

    this.labels = {
      [SONG]: words.music,
      [NEXT]: words.next,
      [PREVIOUS]: words.previous,
      ...(room.has('tv') && { [TV]: words.tv }),
      ...(room.has('lineIn') && { [LINE_IN]: words.lineIn })
    }
    this.inputs = {}
    for (let id = 1; id <= SLOTS; id++) this.inputs[id] = this.input(accessory, tv, id)
    // The favourites are listed in the same order as in Sonos.
    this.order = (favourites) => {
      const first = [SONG, NEXT, PREVIOUS, TV, LINE_IN, ...favourites]
      const rest = Object.keys(this.inputs).map(Number).filter((id) => !first.includes(id))
      tv.updateCharacteristic(C.DisplayOrder, encode(1, [...first, ...rest]).toString('base64'))
    }

    const { RemoteKey: key } = C
    const keys = {
      [key.PLAY_PAUSE]: () => room.power(!room.active),
      [key.SELECT]: () => room.power(!room.active),
      [key.NEXT_TRACK]: () => room.skip(true),
      [key.ARROW_RIGHT]: () => room.skip(true),
      [key.PREVIOUS_TRACK]: () => room.skip(false),
      [key.ARROW_LEFT]: () => room.skip(false),
      [key.ARROW_UP]: () => room.changeVolume(2),
      [key.ARROW_DOWN]: () => room.changeVolume(-2)
    }
    // Apple Home does not wait for the speaker, the tile then shows what really plays. Only when the speaker was not there
    // before, it has to know whether that is still so.
    const onSet = (characteristic, act) => characteristic.onSet(async (value) => {
      const away = !room.online
      const job = act(value)
      if (!job) return
      const done = this.run(job)
      if (away) await platform.soon(done)
      if (away && !room.online) throw platform.failure()
    })
    onSet(tv.getCharacteristic(key), (value) => keys[value] && keys[value]())
    onSet(speaker.getCharacteristic(C.VolumeSelector), (value) => room.changeVolume(value === C.VolumeSelector.INCREMENT ? 2 : -2))

    this.active = tv.getCharacteristic(C.Active)
      .onGet(() => {
        room.glance()
        if (!room.online || !room.sound) throw platform.failure()
        return this.busy ? this.active.value : Number(room.active)
      })
    onSet(this.active, (value) => {
      const on = value === 1
      const wish = this.wish = {}
      if (room.online && !this.busy && on === room.active) return
      if (!on || !room.online) return room.power(on)
      // A scene can turn the tile on and choose an input at the same moment. Then the input alone is enough.
      return sleep(200).then(() => this.wish === wish && Date.now() - this.chosenAt > 500 && room.power(true))
    })
    this.busy = 0
    this.chosenAt = 0
    this.chosen = tv.getCharacteristic(C.ActiveIdentifier)
    onSet(this.chosen, (value) => {
      this.chosenAt = Date.now()
      return this.choose(value)
    })
    this.playing = tv.getCharacteristic(C.CurrentMediaState)
    this.mute = speaker.getCharacteristic(C.Mute)
    onSet(this.mute, (value) => room.set({ mute: Number(value) }))
    this.volume = speaker.getCharacteristic(C.Volume)
    onSet(this.volume, (value) => room.setVolume(value))

    this.publishFavourites()
    this.publish()
    api.publishExternalAccessories(platform.plugin, [accessory])
  }

  input (accessory, tv, id) {
    const { platform, room, saved, labels, C } = this
    const { Service } = platform.api.hap
    const label = labels[id]
    const name = label ? saved.names[id] || label : `Input ${id}`
    const hidden = !label || saved.hidden[id] ? 1 : 0
    const input = accessory.addService(Service.InputSource, clean(name) || `Input ${id}`, `input-${id}`)
    input.setCharacteristic(C.Identifier, id)
      .setCharacteristic(C.ConfiguredName, name)
      .setCharacteristic(C.InputSourceType, id === TV ? C.InputSourceType.HDMI : C.InputSourceType.OTHER)
      .setCharacteristic(C.IsConfigured, label ? 1 : 0)
      .setCharacteristic(C.CurrentVisibilityState, hidden)
      .setCharacteristic(C.TargetVisibilityState, hidden)
    input.getCharacteristic(C.ConfiguredName).onSet((value) => {
      // The song and the favourites have their names from Sonos.
      if (id === SONG || !label) return room.touch('AVTransport')
      saved.names[id] = value
      platform.save()
    })
    input.getCharacteristic(C.TargetVisibilityState).onSet((value) => {
      saved.hidden[id] = value === 1
      input.updateCharacteristic(C.CurrentVisibilityState, value)
      platform.save()
    })
    tv.addLinkedService(input)
    return input
  }

  choose (id) {
    const { room } = this
    if (id === SONG) return room.playMusic()
    if (id === NEXT) return room.skip(true)
    if (id === PREVIOUS) return room.skip(false)
    if (id === TV) return room.playTv()
    if (id === LINE_IN) return room.playLineIn()
    const favourite = room.household.favourites.find((one) => this.saved.favourites[one.id] === id)
    return favourite ? room.playFavourite(favourite) : Promise.resolve()
  }

  async run (job) {
    const accepted = this.room.online
    this.busy++
    try {
      await job
    } catch (error) {
      this.platform.complain(this.room, error)
    }
    this.busy--
    this.publish(accepted)
  }

  // While something is on its way, Apple Home already shows what it has asked for. Else it would go back and forth.
  publish (always = false) {
    const { room } = this
    if (this.busy || !room.sound || !(room.online || always)) return
    const { source, playing, song } = room.leader.media
    const own = { tv: TV, lineIn: LINE_IN }[source]
    this.mute.updateValue(room.sound.mute > 0)
    this.volume.updateValue(room.sound.volume)
    if (this.labels[own] && room.isLeader) {
      this.chosen.updateValue(own)
    } else {
      // A room that plays along with the TV or the line-in of another room has no such input itself.
      this.publishSong(source === 'music' ? song : this.platform.settings.words[source])
      this.chosen.updateValue(SONG)
    }
    this.playing.updateValue(playing ? 0 : 1)
    this.active.updateValue(Number(room.active))
  }

  // Apple Home stops listening to names after a while. A description that changes with the song raises the
  // configuration number of the tile, so the home hub reads all of it again, within seconds.
  publishSong (song) {
    const { C, saved, labels, inputs: { [SONG]: input }, platform: { settings } } = this
    const name = (settings.songs && song) || saved.names[SONG] || labels[SONG]
    if (name === this.song) return
    this.song = name
    input.updateCharacteristic(C.Name, name).updateCharacteristic(C.ConfiguredName, name)
      .getCharacteristic(C.ConfiguredName).setProps({ description: name })
    input.setHiddenService(false)
  }

  // A scene in Apple Home remembers the number of an input, so a favourite keeps its number for good,
  // also when others are added, removed or moved in Sonos.
  number (favourites) {
    const { favourites: numbers, hidden } = this.saved
    const present = new Set(favourites.map(({ id }) => id))
    const news = favourites.filter(({ id }) => !numbers[id])
    for (const { id } of news) {
      const taken = new Set(Object.values(numbers))
      let free = FAVOURITE
      while (taken.has(free)) free++
      if (free > SLOTS) {
        // All numbers have been given out. One from a favourite that is gone can be used again.
        const gone = Object.keys(numbers).find((one) => !present.has(one))
        if (!gone) break
        free = numbers[gone]
        delete numbers[gone]
        delete hidden[free]
      }
      numbers[id] = free
    }
    if (news.length) this.platform.save()
  }

  publishFavourites () {
    const { C, inputs, room, saved } = this
    const { favourites } = room.household
    this.number(favourites)
    const shown = favourites.filter(({ id }) => saved.favourites[id])
    const names = Object.fromEntries(shown.map(({ id, name }) => [saved.favourites[id], name]))
    for (let id = FAVOURITE; id <= SLOTS; id++) {
      const state = names[id] && !saved.hidden[id] ? 0 : 1
      inputs[id].updateCharacteristic(C.ConfiguredName, names[id] || `Input ${id}`)
        .updateCharacteristic(C.IsConfigured, names[id] ? 1 : 0)
        .updateCharacteristic(C.CurrentVisibilityState, state)
        .updateCharacteristic(C.TargetVisibilityState, state)
    }
    this.order(shown.map(({ id }) => saved.favourites[id]))
  }
}

module.exports = { Tile }
