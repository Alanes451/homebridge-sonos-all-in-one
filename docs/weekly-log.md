# Weekly log

The newest week is at the top. Each entry: what people reported, what is new at Sonos and Homebridge, what was changed, ideas for later.

## 29 December 2026

- **People.** No issues, no pull requests, no comments. On the web only GitHub itself and copies of the npm page mention the plugin.
- **Downloads.** 582 since the start: 525 on 26, 21 on 27, 13 on 28 and 23 on 29 December. Nearly all are probably robots that fetch each new package, because the placeholder `0.0.0-stage`, which nobody can use, has almost as many (182) as 1.0.0 (194). This is the first count, so compare the next one with 13 to 23 a day.
- **Search.** The owner typed "sonos" in Homebridge and did not find the plugin. npm has not given it a place in its search yet, and the Homebridge UI before 5.31.0 shows only what npm finds. 5.31.0 also looks for the keyword and shows it in eighth place, right after the seven verified ones. 1.0.1 should bring the place for all, so look at this first next week.
- **1.0.0 from npm** is the same code as `main` and passes all tests in a clean Homebridge 2.6.0.
- **Sonos.** App 27.6 (15 December) shows night sound and speech enhancement on the playing screen. Speaker software 98.1 (2 December) has only corrections. Nothing changed for local control. New speakers of 2026: Amp Multi, Play, Era 100 SL and Beam Ultra. New in Sonos 27: portable surrounds, and presets, which cannot be reached locally as far as we know.
- **Homebridge.** 2.6.0 (20 December) needs Node.js 22.20, 24 or 26 and can show new warnings about plugins. There are none about this one. "Verified by Homebridge" has become "Certified by Homebridge" in these days: automatic checks for each version and one look at the code, and only the owner can ask for it. All checks that can be tried without their computer pass with 1.0.1.
- **Changed, prepared as 1.0.1.** Portable surrounds keep their place in Apple Home. A room that comes back does not stop Homebridge 1 and its tile goes on. Long names do not stop Homebridge 1 or hide the tile. Commands wait for 2.5 seconds at most and never look as if they had worked when they have not. Switches do not go back and forth while music starts. Songs with an `x-sonosapi-hls-static` address go into the queue. An error with one room does not stop the others. The description fits into the 255 characters of npm. Most of this was found by many random taps and failures at once, which is now `test/stress.js`.
- Tested on Homebridge 1.8.5, 1.11.4 and 2.6.0 and Node.js 22, 24 and 26. The update from 1.0.0 keeps all identities and names. Not tried with real speakers: portable surrounds and Amp Multi.
- **Access.** The scheduled task was made without this repository, so it could read it but not write to it. This version was uploaded on 30 December through the browser of the owner, who had agreed to it.
- Ideas for later: say in the log why a speaker is away (asleep, Bluetooth, off), which `VanishedDevices` in the list of rooms tells. Ask for the certification after 1.0.1.

## 25 December 2026

- First public version prepared. Tested with a simulated household on Homebridge 1.8.5, 1.11.4 and 2.6.0 and Node.js 22, 24 and 26.
- Tried at the owner's home with a Beam Ultra (software 98.1) on a Raspberry Pi with Homebridge 2.6.0 and Node.js 24. It was found by itself and reports its changes. Volume, mute, night sound, speech enhancement and its level were changed and compared with what the soundbar says. Not tried there yet: groups, battery, line-in, favourites.
- Night sound, speech enhancement, mute and the tile of an earlier private version kept their names and places in Apple Home.
- 2026-12-26: 1.0.0 is on npm. The owner published the release and GitHub sent it to npm. 1.0.0-beta.1 only took the name and set up trusted publishing, so it has no release on GitHub.
- Ideas for later: favourites as switches for automations, sleep timer, a switch that brings all rooms together.
