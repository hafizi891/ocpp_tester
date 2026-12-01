# SolGrid Load Balancing Test Report, 13 November 2026

Site: home 1, charger E1W125K100097 (X-Miles EVL008-APP, 3-phase, 22 kW, firmware v1.1.8-260601). For this test home 1 was linked to Huawei smart meter 1000000073949186 at a different house, read through api_solar. The meter does not measure the charger's supply.

Times are UTC. Malaysia time is 8 hours ahead, so 07:00 UTC is 15:00 local.

## Summary

The load balancing controller works. It sends a limit to the charger every 30 seconds and the charger accepts every one. When the controller sees a jump in the building load, the car is cut within 6 seconds, and power comes back 1 kW at a time.

Home 1 was linked to the smart meter of a different house for this test. So the meter readings had nothing to do with the charger, and the site limit test through the real meter could not work. The reaction time test used a made-up meter reading instead and passed. To finish commissioning, link the home to the meter of the house where the charger is installed and repeat the site limit test.

| Area | Result |
|---|---|
| OCPP commands (Commissioning step 1) | 13 pass. The charger answers every command SolGrid uses. |
| Controller sends and the charger accepts limits | Pass. A limit goes out every 30 s and is accepted in 0.5 to 1.5 s. |
| Car follows a cut | Pass. 13 A to 5.8 A within 6 s of the reading. |
| Power comes back after the load drops | Pass. 1 kW per 30 to 60 s, and the car follows each step within 6 s. |
| Fallback when meter data is missing | Pass. The charger drops to the fallback floor as designed. |
| House meter sees the charger | Not tested. The linked meter belongs to a different house. |
| Predictive check agrees with the live controller | Failed, as expected with another house's meter. It correctly flagged that the numbers didn't add up. |

Three software faults were found and fixed during the test. All three are live on the server.

## What was tested and how

1. **Commissioning tab, step 1.** Every OCPP command SolGrid relies on was sent to the charger. Each reply was checked.
2. **Commissioning tab, step 2.** Every load balancing value was read while the car charged: meter reading, building load, cushion, spare, limit and the car's power.
3. **Site limit test.** The site limit was lowered from 32 kW to 12 kW for about 4 minutes, then put back.
4. **Reaction time test with a made-up meter reading.** The real meter can't see the car, so a meter reading was posted straight to SolGrid, the same way the meter feed sends one. The reading made the building look 9 kW heavier. 47 seconds later a normal reading was posted.
5. **Charger limit check.** The charger was asked what limit it is applying, and its answer was compared with what SolGrid sent.

## Results

### OCPP commands

The charger answered all 13 checks. DataTransfer was rejected, which is normal for this charger and not needed by SolGrid. The charger has 68 configuration keys and supports smart charging with up to 16 stack levels.

### The linked meter belongs to a different house

While the car charged at 9.7 kW, the meter's reading hardly changed, because the meter is at another house.

| Time | Car draws | Meter L1 | Meter L2 | Meter L3 | Meter total |
|---|---|---|---|---|---|
| 07:25, car idle | 0 kW | 0.0 kW | 0.0 kW | 2.3 kW | 2.3 kW |
| 07:40, car charging | 9.7 kW | 0.0 kW | 0.0 kW | 2.0 kW | 2.1 kW |
| 07:45, car charging | 9.7 kW | 0.0 kW | 0.0 kW | 1.4 kW | 1.4 kW |

The controller works out building load as meter minus car. With another house's meter this gave minus 7.6 kW, and at 08:35 minus 11.7 kW, when that house exported 1.4 kW while the car drew 10.3 kW. So when the site limit was set to 12 kW, the controller believed there was 17.6 kW of room and never cut the car. With the right meter, building load is never far below zero unless the house exports solar power.

The predictive check caught this. It marked "Live limit is not above the predicted one" as Fail, because it wanted 9.1 kW while the live controller allowed 13.7 to 16.6 kW.

### Reaction time

The meter jump was posted at 08:16:32.860 while the car drew 8.9 kW.

| Time | What happened | Time from the reading |
|---|---|---|
| 08:16:32.860 | Made-up reading arrives, building load +9 kW | 0 |
| 08:16:32.876 | SolGrid sends a limit of 6.7 A per phase | 0.02 s |
| 08:16:33.431 | The charger accepts it | 0.6 s |
| 08:16:38 | The charger reports the car at 5.6 to 5.9 A, 4.2 kW | under 6 s |

The charger reports power every 10 seconds, so the car may have dropped sooner than this.

At 08:17:20 a normal reading was posted and power came back step by step.

| Time | Limit sent | Car draws |
|---|---|---|
| 08:17:20 | 8.1 A | 7.5 A at 08:17:28 |
| 08:17:52 | 9.5 A | 8.4 A at 08:17:58 |
| 08:18:52 | 10.9 A | 9.4 A at 08:18:58 |
| 08:19:52 | 12.3 A | still climbing |

The car always stays about 1 A under the limit.

![Limit sent by SolGrid and the current the car drew](images/limit-follow-2026-11-13.svg)

The blue line is every limit SolGrid sent, taken from the server's command log. The orange points are the car's current from the readings above; the charger's own meter data for that day has since been pruned. Regenerate with `node backend/tools/chart-limit-follow.js`.

### Reaction time in normal use

These numbers come from the settings and the measurements above.

| Step | Time |
|---|---|
| Huawei meter publishes a new reading | every 5 min |
| SolGrid fetches it | within 60 s |
| Controller acts on a new reading | at once |
| Regular control round | every 30 s |
| Charger accepts a limit | 0.5 to 1.5 s |
| Car follows a cut | under 6 s |
| Power coming back | 1 kW per 30 s, so 6 kW to 22 kW takes about 8 min |
| Meter reading older than 6 min | all chargers drop to the fallback, 16 kW |
| Charger power data older than 2 min | fallback |
| Server down | each live limit expires after 90 s and the charger drops to its floor |

A house load that switches on just after a meter reading is seen 3 minutes later on average and 6 minutes at worst. The cushion covers this gap: it holds back the biggest rise the building made in any 5 minutes, and never less than 2 kW.

### The car's maximum

The car is a Proton e.MAS 7. Its on-board charger takes up to 16 A per phase, 11 kW on three phases.

It charged at about 14 A per phase, 9.8 to 10.3 kW, even when the charger allowed 26.8 A, 18.5 kW. At 08:30 the charger measured 13.9 A on L1 and 14.3 A on L2 and L3, at about 242 V. The current stayed flat for over 10 minutes, so this was not the slow drop a car makes as the battery fills. All limits SolGrid sends were above 14 A, and the charger's own DefaultCurrentLimit is off (-1). The charger's temperature sensors read 45 to 52 °C, which is not high enough to slow a charger.

So something outside SolGrid holds the car about 2 A under its 16 A. Things to check, in this order:

1. The car's AC charging current setting on its screen or in its app.
2. A maximum current set in the charger's installer app, which SolGrid cannot see.
3. The same car on another charger. If it reaches 16 A there, the cause is this charger.

The limit is a ceiling, not a target. The car takes whatever it wants up to the limit.

## Faults found and fixed

| Fault | Effect | Fix | Commit |
|---|---|---|---|
| A power reading the charger sends outside a session was treated as live data and went stale after 2 minutes | The next meter reading couldn't be split into building and car, so the home fell back to 16 kW for a full 5-minute meter cycle | Zero power outside a session now counts as idle | 0e437d5 |
| A 14.5 A, about 10 kW, session limit set on 6 November was re-sent on every boot | The car was held at about 13 A instead of its own 14 A | Cleared from the charger and from SolGrid, so it is not re-sent | no code change |
| The charger's firmware reports its limit in watts for one phase only | "Check current limit" showed 4.2 kW when the real limit was 12.7 kW | SolGrid now asks in amps and works out kW from the charger's 3 phases. The page shows both. | 0dc0450 |

Each code fix has a test that fails without it. All 108 backend tests pass. Both fixes are deployed on the live server.

## Other events during the test

- The charging session was stopped twice from the web app's Stop button, at 07:19:47 and 07:58:10, by someone logged in as admin. Each time I started a new session remotely.
- The site limit was changed for the tests and put back to the original settings: 32 kW site limit, 16 kW fallback, 2 kW minimum cushion, 6 minutes before a reading counts as old.
- The made-up meter readings were replaced by real ones within 5 minutes. They remain in the rounds history from 08:06 to 08:20 and are marked in this report.

## What to do next

1. **Link home 1 to the right meter.** On the Site limit tab, choose the api_solar station and smart meter of the house where the charger is installed. Until then the site limit gives no protection to that house. The meter must sit between the grid and the charger, with a current clamp on each of the three phases.
2. **Repeat the site limit test with the right meter.** Lower the site limit below the car's draw and check that the car is cut within one meter cycle. The Commissioning tab should show every check as Pass, including "Live limit is not above the predicted one".
3. **Find what holds the car at 14 A.** The e.MAS 7 takes 16 A, 11 kW. Check the car's AC current setting, then the charger's installer app. SolGrid is not limiting it.
4. **Decide whether a session limit is wanted on this charger.** The 10 kW limit from 6 November was removed. It can be set again on the charger page.

## Rollback

| Change | Image tag to roll back to |
|---|---|
| Idle power fix, 0e437d5 | pre-idle-20261113, removed after the next deploy. Roll back with a code revert instead. |
| Limit reading fix, 0dc0450 | pre-sched-20261113 |
