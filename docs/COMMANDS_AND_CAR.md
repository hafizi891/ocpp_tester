# SolGrid Commands: What Happens to the Charger and the Car

Written 16 November 2026. For each command in SolGrid: what SolGrid sends, what the charger answers, and what the car does. Where a step was seen on the real charger at home 1 on 13 November 2026 (X-Miles EVL008-APP, 3-phase, 22 kW), the result is marked **Seen**.

## Three things to know first

**A limit is a ceiling, not a target.** SolGrid tells the charger the most current it may offer. The car takes whatever it wants up to that. On 13 November the car, a Proton e.MAS 7 rated for 16 A per phase (11 kW), stopped at about 14 A per phase (9.8 to 10.3 kW) even when 26.8 A was allowed, and it always stayed about 1 A under any lower limit.

**The lowest limit wins.** A charger can hold several limits at once: its safety maximum, a session limit, the site limit's floor and its live limit. The charger applies the lowest one.

**6 A is the minimum.** A car cannot charge on less than 6 A per phase. On a 3-phase charger that is 4.1 kW. SolGrid never sends a session limit below it. Below 6 A the car pauses.

| Limit | Set by | OCPP profile | Ends |
|---|---|---|---|
| Safety maximum | SolGrid, from the charger's Max kW | ChargePointMaxProfile, id 1 | Never. Re-sent at every boot. |
| Manual maximum | Set max current command | ChargePointMaxProfile, id 1 | When cleared. Re-sent at every boot. |
| Session limit | Set limit command, car profiles | TxDefaultProfile id 10 and TxProfile id 11 | When cleared. Re-sent at every boot. |
| Site limit floor | Load manager | ChargePointMaxProfile id 30, stack 1 | Never. Stays if the server stops. |
| Site limit live share | Load manager, every 30 s | ChargePointMaxProfile id 31, stack 2 | 90 s after it is sent, unless renewed |

## Commands on the charger page and in the app

### Start charging

- **Who:** staff with charger control. Homeowners start from the app with their own card.
- **SolGrid sends:** RemoteStartTransaction for connector 1, with a card ID.
- **Charger answers:** Accepted or Rejected. Rejected usually means no car is plugged in or the connector is busy.
- **Then:** if a car is plugged in, the charger sends StartTransaction. SolGrid opens a session and records 0 kW. If no car is plugged in, the charger waits for one for the time in its ConnectionTimeOut setting.
- **Car:** starts charging. With the site limit on, the car starts at the 6 A minimum within one control round (up to 30 s) and rises 1 kW every 30 s until it reaches its share or its own maximum.
- **Seen:** accepted every time. Twice the session was started again remotely after a Stop.

### Stop charging

- **Who:** staff with charger control. A homeowner can stop only a session started with their own card.
- **SolGrid sends:** RemoteStopTransaction with the session's transaction ID. Nothing is sent if there is no session.
- **Charger answers:** Accepted, then StopTransaction with the final meter reading.
- **SolGrid:** closes the session with its energy and cost, and records the charger as idle at 0 kW.
- **Car:** stops drawing current within seconds. It stays plugged in.
- **Seen:** the Stop button was pressed twice on 13 November, at 07:19:47 and 07:58:10, and the car stopped each time.

### Set limit (session limit)

- **Who:** staff with charger control.
- **You enter:** kW. SolGrid works out amps per phase: kW × 1000 ÷ (230 × phases). It refuses anything under 6 A per phase or above the charger's Max kW.
- **SolGrid sends:** two SetChargingProfile messages in amps. A TxDefaultProfile (id 10) for sessions that start later, and a TxProfile (id 11) for the session running now. A TxDefaultProfile alone does not reach a running session.
- **Charger answers:** Accepted for each.
- **Car:** follows the new ceiling within about 15 s (tested 22 October). If the site limit is lower, the site limit still wins.
- **Remember:** this limit is saved and re-sent at every boot until it is cleared.
- **Seen:** a 14.5 A limit set on 6 November was still being re-sent at each boot. It held the car at about 13 A until it was cleared on 13 November.

### Clear limit

- **Who:** staff with charger control. Three choices:
  - **Session limit:** clears profiles 10 and 11. The car can go up to the next lowest limit.
  - **Maximum:** clears the ChargePointMaxProfiles. SolGrid sends the safety maximum straight back.
  - **All:** clears every profile on the charger. SolGrid sends the safety maximum straight back.
- **Car:** may draw more right away, up to its own maximum or the next limit.
- **Watch out with "All":** it also removes the site limit's floor and live share. The live share comes back at the next round, within 30 s. The floor comes back only when the charger restarts or reconnects.
- **Seen:** clearing the 14.5 A session limit let the car rise from about 13 A to its own 14 A.

### Check current limit

- **Who:** anyone who can view the charger.
- **SolGrid sends:** GetCompositeSchedule for the next hour, asked in amps.
- **Charger answers:** the lowest of all its limits as one schedule. SolGrid shows it in kW and in amps per phase.
- **Car:** nothing changes. This only reads.
- **Seen:** asked in watts, the X-Miles firmware (v1.1.8) reports a third of the real limit, because it converts as if it had one phase. It showed 4.2 kW when the real limit was 12.7 kW. Since 13 November SolGrid asks in amps and works out kW itself.

### Set maximum current

- **Who:** staff with charger control.
- **You enter:** amps, 6 to 80. Refused if it is above the charger's Max kW.
- **SolGrid sends:** SetChargingProfile, ChargePointMaxProfile id 1, in amps.
- **Car:** capped at this current for every session until it is cleared. Saved and re-sent at every boot.

### Restart (soft or hard)

- **Who:** staff who maintain chargers. Asks for confirmation first.
- **SolGrid sends:** Reset, Soft or Hard. Soft ends the session cleanly before restarting. Hard restarts the charger's hardware.
- **Car:** stops charging. A new session must be started after the charger is back.
- **Then:** the charger reconnects in a minute or two and sends BootNotification. SolGrid then sends the safety maximum, any saved limits, and the site limit floor and live share. See "When a charger starts up" below.

### Unlock connector

- **SolGrid sends:** UnlockConnector for connector 1.
- **Charger answers:** Unlocked, UnlockFailed, or NotSupported if it has no lock.
- **Car:** if a session is running, OCPP says the charger stops it first. The cable can then be removed.

### Make available or out of service

- **SolGrid sends:** ChangeAvailability, Operative or Inoperative.
- **Charger answers:** Accepted, or Scheduled if a session is running. Scheduled means the change happens when the session ends.
- **Car:** a charger that is out of service will not start a new session. A running session is not cut.

### Read settings and change a setting

- **SolGrid sends:** GetConfiguration to read, ChangeConfiguration to write one key.
- **Charger answers:** the keys and values, or Accepted, RebootRequired, Rejected or NotSupported for a change.
- **Car:** nothing, unless the key controls charging. Changing the charger password or SecurityProfile can cut the charger's connection.
- **Seen:** the charger has 68 keys.

### Ask the charger to send a message now

- **SolGrid sends:** TriggerMessage for Heartbeat, StatusNotification, MeterValues, BootNotification, DiagnosticsStatusNotification or FirmwareStatusNotification.
- **Charger answers:** Accepted, then sends that message.
- **Car:** nothing. A MeterValues reading sent outside a session is treated as idle (fixed 13 November). Before the fix it went stale after 2 minutes and pushed the home to its fallback limit.

### Reserve and cancel a reservation

- **SolGrid sends:** ReserveNow with a card and an end time (1 to 1440 minutes; homeowners 5 to 60). CancelReservation to end it.
- **Charger answers:** Accepted, Occupied, Faulted, Unavailable or Rejected.
- **Car:** only the reserved card can start a session on that connector until the reservation ends.

### Card list, and clear card cache

- **SolGrid sends:** SendLocalList with the home's cards, GetLocalListVersion to read the version, ClearCache to empty the charger's memory of cards it has seen.
- **Car:** nothing directly. The local list decides which cards can start a session when the charger is offline. SolGrid also sends the list on its own whenever the home's cards change.

### Firmware update and diagnostics

- **Firmware:** UpdateFirmware with a download address. The charger downloads, installs and restarts. A running session ends. Progress shows in the OCPP log.
- **Diagnostics:** GetDiagnostics with an upload address. The charger uploads its log file. No effect on the car.

### Data transfer and raw OCPP command

- **Data transfer:** a vendor-specific message. The X-Miles charger rejects it, which is normal. No effect on the car.
- **Raw command:** any OCPP 1.6 message with a hand-written payload, for testing. Asks for confirmation. The effect depends on the message.

### Force close a session

- **SolGrid sends:** nothing. It marks a session as finished in SolGrid only, for a session left open after the charger lost power or its connection.
- **Car:** nothing.

## What SolGrid does on its own

### When a charger starts up

1. The charger sends BootNotification. SolGrid answers Accepted with the heartbeat interval.
2. At once, SolGrid sends the **safety maximum** (id 1) from the charger's Max kW.
3. 2 seconds later, SolGrid re-sends every limit a person saved: a session limit, a manual maximum or a car profile. A saved maximum above Max kW is skipped.
4. The load manager sends the **floor** (id 30) and runs a control round, which sends the **live share** (id 31).

The car can start a session as soon as the charger is ready.

### Every 30 seconds while the site limit is on

1. The load manager works out the building load: the meter reading minus what the chargers drew at the moment of that reading.
2. Spare = site limit − building load − cushion. The cushion holds back the biggest rise the building made in any 5 minutes, and never less than 2 kW.
3. The spare is shared between the cars that are charging.
4. Each charger gets SetChargingProfile, id 31, stack 2, in amps, lasting 90 s.

What the car does:

- **Going down:** the cut is sent at once. **Seen:** limit accepted 0.6 s after the reading; car down from 13 A to about 5.8 A within 6 s.
- **Going up:** at most 1 kW more per round. **Seen:** 8.1 A, 9.5 A, 10.9 A, 12.3 A over about 2.5 minutes, with the car about 1 A under each step.
- **Charger with no session:** gets 0 A, so no power is set aside for it. A new session starts at the 6 A minimum at the next round.
- **Not enough spare for every car:** the car with the oldest session keeps its minimum. The others pause and take turns.

### When a new meter reading arrives

A control round runs at once, so a rise in the building load is answered within seconds of SolGrid getting the reading. Huawei meters publish every 5 minutes and SolGrid fetches within 60 s, so a house load that switches on just after a reading is seen about 3 minutes later on average and 6 minutes at worst. The cushion covers this gap.

### When data is missing or old

| What happens | SolGrid does | Car |
|---|---|---|
| Meter reading older than the stale limit (15 min by default, 6 min on home 1) | All chargers share the fallback (home 1: 16 kW) | Charges at its fallback share |
| A charging car has sent no power reading for 2 min | That home uses the fallback | Charges at its fallback share |
| Server stops or loses internet | Nothing can be sent. Each live share ends 90 s after it was last sent | Drops to the floor, its fallback share, and keeps charging |
| Charger loses its connection | Its last share stays reserved for it until it expires | Keeps the last limit until it expires, then the floor |

## Commissioning step 1: the 10 checks

The Commissioning tab sends these one after another and gives a verdict for each. Nothing stays changed: the test limit is cleared and the heartbeat is set to the value it already had.

| # | SolGrid sends | Pass when | Car |
|---|---|---|---|
| 1 | GetConfiguration, all keys | Keys come back | Nothing |
| 2 | ChangeConfiguration, HeartbeatInterval, same value | Accepted | Nothing |
| 3 | TriggerMessage, Heartbeat | Accepted and the Heartbeat arrives | Nothing |
| 4 | TriggerMessage, StatusNotification | Accepted and it arrives | Nothing |
| 5 | TriggerMessage, MeterValues | Accepted and it arrives | Nothing |
| 6 | GetLocalListVersion | A version comes back | Nothing |
| 7 | SetChargingProfile, test limit id 99 at the charger's maximum | Accepted | Nothing; the limit is at the maximum |
| 8 | GetCompositeSchedule, next 60 s | Accepted | Nothing |
| 9 | ClearChargingProfile, id 99 | Accepted | Nothing |
| 10 | DataTransfer, SolGrid/Ping | Any answer | Nothing |

**Seen:** 13 of 13 checks pass (the 10 above plus the 3 triggered messages arriving). DataTransfer was rejected, which counts as a pass.

## Reaction times seen on 13 November

| Step | Time |
|---|---|
| Reading arrives to limit sent | 0.02 s |
| Limit sent to charger accepts | 0.5 to 1.5 s |
| Limit accepted to car at the new current | under 6 s; the charger reports power every 10 s |
| Power coming back | 1 kW per 30 s, so 6 kW to 22 kW takes about 8 minutes |
