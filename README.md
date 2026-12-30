<p align="center">
  <img src="https://raw.githubusercontent.com/Alanes451/homebridge-sonos-all-in-one/main/docs/icon.png" width="120" alt="Icon of Sonos All-in-One">
</p>

# Sonos All-in-One

[![npm version](https://img.shields.io/npm/v/homebridge-sonos-all-in-one)](https://www.npmjs.com/package/homebridge-sonos-all-in-one)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-sonos-all-in-one)](https://www.npmjs.com/package/homebridge-sonos-all-in-one)
[![tests](https://img.shields.io/github/actions/workflow/status/Alanes451/homebridge-sonos-all-in-one/test.yml?label=tests)](https://github.com/Alanes451/homebridge-sonos-all-in-one/actions)

A [Homebridge](https://homebridge.io) plugin that puts everything you use on your Sonos speakers and soundbars into Apple Home: **the song that plays**, volume, next and previous, TV, line-in, favourites, night sound, **speech enhancement with levels** and groups.

It finds your rooms by itself and talks to the speakers inside your home network. No cloud, no account, no second server, free.

<p align="center">
  <img src="https://raw.githubusercontent.com/Alanes451/homebridge-sonos-all-in-one/main/docs/overview.png" width="760" alt="The now playing tile with the song, next and previous track, TV and favourites, and the controls of a room">
</p>

## What you get for each room

| In Apple Home | What it does | Speakers |
| --- | --- | --- |
| **Now playing tile** | Shows the song and the artist. Tap it to choose next, previous, TV, line-in or one of your Sonos favourites. Works with the remote in Control Centre. | all |
| **Volume** | Slider for the volume. On and off is play and pause. | all |
| **Mute** | | all |
| **Night Sound** | | soundbars, Amp |
| **Speech Enhancement** | A slider with four levels on Arc Ultra and Beam Ultra, a switch on the others. | soundbars, Amp |
| **Play Along** | On: the room joins the group that plays. Off: it leaves the group. | two or more rooms |
| **Battery** | | Move, Roam, Play |
| Subwoofer, Surrounds, Shuffle, Repeat | Off until you turn them on in the settings. | where present |

All of it can be used in scenes and automations, for example *night sound on after 10 pm* or *pause everything when the last person leaves*. Changes that you make in the Sonos app, in Spotify or on the speaker show up within a second or two.

## Install

1. In Homebridge open **Plugins**, search for **Sonos** and install **Sonos All-in-One**. If it is not in the list, search for `homebridge-sonos-all-in-one`.
2. Save the settings and restart Homebridge. Your rooms appear in Apple Home.
3. Add the now playing tile, once for each room: in the Home app tap **+**, **Add Accessory**, **More options**, choose the room and enter the code of your Homebridge. Apple does not let a bridge bring such tiles along, so they are added one by one.

## Settings

Everything is in the settings form of the plugin, nothing is required.

| Setting | Default | |
| --- | --- | --- |
| Language | English | Names in Apple Home: English, Čeština, Deutsch, Español, Français, Italiano, Nederlands, Polski, Slovenčina. Used when a room is added, later you can rename everything in the Home app. |
| Volume | as a fan | Apple Home has no volume slider for other makers. As a light it looks nicer, but "Turn off the lights" pauses the music, too. |
| What to show | see above | Each control can be turned off. |
| Rooms to leave out | none | Names as in the Sonos app. |
| Keep the TV tile made by Homebridge ZP | off | Coming from Homebridge ZP? Turn off `tv` there first, then turn this on. Your tile stays in its room with its automations. |

<details>
<summary>The same in <code>config.json</code></summary>

```json
{
  "platforms": [
    {
      "platform": "SonosAllInOne",
      "name": "Sonos All-in-One",
      "language": "en",
      "tile": true,
      "songTitles": true,
      "volume": "fan",
      "mute": true,
      "nightSound": true,
      "speechEnhancement": true,
      "playAlong": true,
      "subwoofer": false,
      "surrounds": false,
      "shuffle": false,
      "repeat": false,
      "skipRooms": [],
      "hosts": [],
      "keepZpTile": false
    }
  ]
}
```

</details>

## Good to know

- **The big player with the cover art** in Apple Home is reserved for AirPlay speakers. No Homebridge plugin can make one. This plugin shows the song as the name of the chosen input instead.
- **Speech enhancement** on Arc Ultra and Beam Ultra: 25 % is low, 50 % medium, 75 % high and 100 % max.
- **TV sound cannot be paused.** While the TV plays, off means mute.
- **Play and pause work for the whole group**, as in the Sonos app. Volume and mute are for the one room.
- **A favourite playlist replaces the queue** of the room.
- **Portable surrounds:** while two Move 2 or Play are the surround speakers of a soundbar, their own rooms show "No Response". They keep their place in Apple Home and go on when they are rooms again.

## If something does not work

- **No speaker is found.** Check in the Sonos app that *Account > Privacy & Security > Connection Security > UPnP* is on (it is by default). Homebridge and the speakers must be in the same network. If they are in different ones, enter the IP address of one speaker in the settings under *Advanced*.
- **A room shows "No Response".** The speaker is off, asleep, without network or a surround speaker at the moment. It comes back by itself.
- **The song on the tile stays the same.** Apple Home needs a home hub (Apple TV or HomePod) for live changes.
- Anything else: [open an issue](https://github.com/Alanes451/homebridge-sonos-all-in-one/issues) with the model of your speaker and the lines from the Homebridge log.

## Speakers

The plugin asks each speaker what it can do, so it is not tied to a list of models. Each zone of an Amp Multi is a room of its own. It runs at the author's home with a **Beam Ultra**. Arc Ultra, Ray, Era 100 and Move 2, groups, portable surrounds and outages are tested with a simulated Sonos system. If you have another speaker, please [tell us how it works](https://github.com/Alanes451/homebridge-sonos-all-in-one/issues/new?template=speaker.yml), also when all is fine.

It needs Homebridge 1.8 or 2 and Node.js 22, 24 or 26, and it has no other dependencies.

## Privacy

The plugin talks only to your speakers. It collects and sends nothing.

## Who made it

Made by [Alanes451](https://github.com/Alanes451) together with [Claude](https://claude.com), the AI model by Anthropic, which also looks after it every week. [MIT licence](LICENSE).

This is an independent project. It is not affiliated with, endorsed or sponsored by Sonos, Inc. or Apple Inc. Sonos is a trademark of Sonos, Inc. Apple Home, HomeKit, AirPlay and Siri are trademarks of Apple Inc.
