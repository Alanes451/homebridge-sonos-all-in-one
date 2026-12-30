'use strict'
const assert = require('node:assert/strict')
const { test } = require('node:test')
const labels = require('../lib/labels')
const { readSettings } = require('../lib/platform')
const { parseTopology, songName } = require('../lib/sonos')
const { attributes, clean, decode, encode, fit, nameFor, tag } = require('../lib/text')

// The rule that Homebridge checks each name against.
const ACCEPTED = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u

test('names are cleaned so that Apple Home accepts them', () => {
  const names = ['Amerika (Live)', 'Song (feat. Peha) - Lucie', '(Everything I Do) I Do It - Bryan Adams', '...Baby One More Time - Britney',
    'P!nk - So What', 'AC/DC - T.N.T.', 'Dlhý názov skladby, ktorý sa nezmestí (verzia z koncertu v Bratislave 1999) - Skupina',
    '18 (Bonus) (Live)', 'E=mc² - Big Audio', "Rock 'n' Roll - Led Zeppelin", '東京 - くるり', '🔥 Oheň 🔥 - IMT Smile', 'x']
  for (const name of names) {
    assert.match(clean(name), ACCEPTED, name)
    assert.ok(clean(name).length <= 60)
  }
  assert.equal(clean('🔥 Oheň 🔥 - IMT Smile'), 'Oheň - IMT Smile')
  assert.equal(clean('Amerika (Live)'), 'Amerika Live')
  assert.equal(clean('Song (feat. Peha) - Lucie'), 'Song (feat. Peha) - Lucie')
  assert.equal(clean('🔥'), '')
})

test('long names are cut in the right place', () => {
  assert.equal(nameFor('Kitchen', 'Volume'), 'Kitchen Volume')
  assert.equal(nameFor('🎵', 'Volume'), 'Volume')
  const long = 'The really big living room with the view of the garden and the lake'
  assert.equal(nameFor(long, 'Speech Enhancement'), 'The really big living room with the view Speech Enhancement')
  for (const name of [long, 'Гостиная и библиотека на первом этаже Sonos', '子供たちの部屋とゲストルームのスピーカー Sonos', 'Kitchen (Sonos)']) {
    assert.match(fit(name, 58), ACCEPTED)
    assert.ok(Buffer.byteLength(fit(name, 58)) <= 58)
  }
  assert.equal(fit('Obývačka Sonos', 58), 'Obývačka Sonos')
  assert.equal(fit('子供たちの部屋', 10), '子供た')
  assert.equal(fit('🎵', 58), '')
})

test('the description fits into the list of plugins', () => {
  // npm cuts it after 255 characters, in the middle of a word.
  const { description } = require('../package.json')
  assert.ok(description.length <= 255, String(description.length))
})

test('XML goes there and back', () => {
  const text = 'Tom & Jerry <live> "x" \'y\' 🔥'
  assert.equal(decode(encode(text)), text)
  assert.equal(tag(`<a>1</a><b x="2">${encode(text)}</b>`, 'b'), text)
  assert.equal(tag('<a>1</a>', 'b'), '')
  assert.equal(decode('&#1114112;&#x41;&amp;lt;'), 'A&lt;')
  assert.deepEqual(attributes(' a="1" b="x &gt; &quot;y&quot;"'), { a: '1', b: 'x > "y"' })
})

test('every language has every name', () => {
  for (const [language, names] of Object.entries(labels)) {
    assert.deepEqual(Object.keys(names), Object.keys(labels.en), language)
    for (const name of Object.values(names)) assert.match(name, ACCEPTED)
  }
})

test('the settings form offers every language', () => {
  const { schema } = require('../config.schema.json')
  assert.deepEqual(schema.properties.language.oneOf.map(({ enum: [code] }) => code).sort(), Object.keys(labels).sort())
})

test('wrong settings fall back to safe ones', () => {
  const none = readSettings({})
  assert.equal(none.volume, 'fan')
  assert.equal(none.words.music, 'Music')
  assert.deepEqual([none.tile, none.mute, none.sub, none.port], [true, true, false, 0])
  const odd = readSettings({ language: 'constructor', volume: 7, hosts: 'x', skipRooms: [1, ' Kitchen ', ''], port: '80' })
  assert.equal(odd.words.music, 'Music')
  assert.deepEqual([...odd.skip], ['kitchen'])
  assert.deepEqual([odd.volume, odd.hosts, odd.port], ['fan', [], 0])
  assert.deepEqual(readSettings({ hosts: ['192.168.1.20', 'http://10.0.0.5:1500/xml'] }).hosts,
    [{ host: '192.168.1.20', port: 1400 }, { host: '10.0.0.5', port: 1500 }])
  assert.equal(readSettings({ language: 'sk' }).words.next, 'Ďalšia skladba')
})

test('rooms, groups, surrounds, stereo pairs and batteries are recognised', () => {
  const member = (id, name, more = '') =>
    `<ZoneGroupMember UUID="${id}" Location="http://192.168.1.${id.slice(-1)}:1400/xml/device_description.xml" ZoneName="${name}"${more}`
  const { rooms, bonded, satellites, addresses } = parseTopology('<ZoneGroupState><ZoneGroups>' +
    '<ZoneGroup ID="A1:7" Coordinator="A1">' +
    member('A1', 'TV &amp; &gt; more', ' HTSatChanMapSet="A1:LF,RF;B2:LR;B3:RR;B4:SW">') +
    '<Satellite UUID="B2" Location="http://192.168.1.2:1400/xml/device_description.xml" ZoneName="TV" Invisible="1"/></ZoneGroupMember>' +
    member('A5', 'Kitchen', ' ChannelMapSet="A5:LF,LF;B6:RF,RF"/>') + member('B6', 'Kitchen', ' Invisible="1"/>') + '</ZoneGroup>' +
    '<ZoneGroup Coordinator="A7" ID="A7:1">' + member('A7', 'Move', ' MoreInfo="RawBattPct:40,BattPct:42,BattChg:CHARGING,BattTmp:27"/>') +
    '</ZoneGroup><ZoneGroup Coordinator="A8" ID="A8:1">' + member('A8', 'BRIDGE', ' IsZoneBridge="1" Invisible="1"/>') +
    '</ZoneGroup></ZoneGroups></ZoneGroupState>')
  assert.deepEqual(rooms.map(({ id, name, leaderId }) => [id, name, leaderId]),
    [['A1', 'TV & > more', 'A1'], ['A5', 'Kitchen', 'A1'], ['A7', 'Move', 'A7']])
  assert.deepEqual(rooms.map(({ sub, surround }) => [sub, surround]), [[true, true], [false, false], [false, false]])
  assert.deepEqual(rooms[2].battery, { level: 42, charging: true })
  assert.deepEqual([bonded, satellites], [['B2', 'B6', 'A8'], ['B2']])
  assert.equal(addresses.length, 6)
  assert.deepEqual(parseTopology(''), { rooms: [], bonded: [], satellites: [], addresses: [] })
})

test('song names', () => {
  const track = (title, artist = '', stream = '') => `<item><dc:title>${encode(title)}</dc:title>` +
    `<r:streamContent>${encode(stream)}</r:streamContent>${artist && `<dc:creator>${encode(artist)}</dc:creator>`}</item>`
  const station = '<dc:title>Rádio_FM</dc:title>'
  assert.equal(songName('x-rincon-queue:A#0', track('Amerika', 'Lucie'), ''), 'Amerika - Lucie')
  assert.equal(songName('x-sonosapi-stream:s1', track('y.aac', '', 'Láska - Elán'), station), 'Láska - Elán - Rádio_FM')
  assert.equal(songName('x-sonosapi-stream:s1', track('y.aac', '', 'TYPE=SNG|TITLE Láska|ARTIST Elán|ALBUM x'), station), 'Láska - Elán')
  assert.equal(songName('x-sonosapi-stream:s1', track('y.aac', '', 'ZPSTR_BUFFERING'), station), 'Rádio_FM')
  assert.equal(songName('', '', ''), '')
})
