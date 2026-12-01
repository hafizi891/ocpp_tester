# How the SolGrid backend works

Drawn from the current standalone project on 8 November 2026.

For worked examples, outage timelines, operator procedures and configuration details, read the [system guide](SYSTEM_GUIDE.md).

Open the interactive diagram while the local service is running: [Backend logic](http://localhost:3001/backend-logic.html). The standalone HTML and its validation evidence are in `.archify/architecture-solgrid-backend-20261108-180258/`. The copy under `frontend/dist` is a convenience preview and is removed by a future frontend rebuild; the original diagram remains in `.archify`.

## Follow the measurement

1. The charger sends OCPP messages to the server. The OCPP hub checks the charger's identity and password; an unknown charger waits for approval.
2. MeterValues contains readings such as power, energy, phase current and voltage. The hub normalises supported units, updates session energy, keeps the newest live power reading and emits a timestamped power sample.
3. The load controller keeps timestamped EV power history. A delayed building reading comes from api_solar when configured, or from an authorised meter-key/staff request.
4. To find background load, the controller subtracts EV consumption **at the building reading's timestamp**, not today's latest charger value. Missing matching history uses fallback rather than pretending a newer sample was historical data.
5. Each enabled home's controller calculates available EV power, reserves for offline chargers and shares the result between active cars. Waiting cars rotate into priority. Optional phase constraints also apply when configured.
6. It asks the OCPP hub to send SetChargingProfile. The charger applies the limit. Accepted replies record accepted allocations; rejected or unanswered requests become warnings. Later measured power is checked separately.

```text
background = grid import at meter time - EV power at meter time
available  = max(0, site limit - estimated background - cushion)
online EV budget = max(0, available - offline reservations)
```

Downward changes are applied first; upward changes rise gradually. Live profiles normally expire after 90 seconds at the default 30-second interval, leaving the commissioned static fallback. Unknown data and delayed readings do not provide a hard guarantee against an unseen building-load jump.

## Follow the dashboard

Dashboard requests pass through login, permission and home-scope checks. Read requests gather charger state, sessions, load-controller status and PostgreSQL records. Authorised control requests go through the same OCPP command queue used by automatic load control.

The hub emits charger, session and command events through Socket.IO to permitted viewers. The operations page separately polls HTTP every 15 seconds. Operations records fresh graph samples and reconciles incidents every 30 seconds or on an operations refresh. PostgreSQL stores sessions, commands/logs, meter samples, load history and incident state.

Electricity flows through the physical charger and cable. The backend handles measurements and instructions. The current in amps shown on the dashboard comes from the charger's meter readings, while the displayed limits are requested/accepted controls.

## Five-minute Huawei readings and internet loss

Huawei grid readings can be five minutes behind the current time. For example, a reading downloaded at 14:05 but measured at 14:00 must have the EV power recorded at 14:00 subtracted. The resulting background estimate is used with a cushion, offline reservations and optional upward-trend reserve. Polling more frequently does not remove the measurement delay.

| Failure | Behaviour |
|---|---|
| Charger loses its OCPP connection to SolGrid | Detection follows a socket close or failed heartbeat and may take time. Live readings and remote commands stop. The charger can keep following its last accepted live profile until that profile's remaining schedule expires, normally within its 90-second window at default settings. The intended next profile is the previously accepted permanent fallback. A floor below minimum charging current pauses charging. Whether expiry/fallback works, charging is allowed offline, RFID cards work and the floor survives an offline reboot depends on the charger and its settings. |
| Only Huawei/api_solar updates stop, while OCPP still works | The controller can continue sending limits. It uses the last usable building reading only while its measurement age is within the configured threshold, default 15 minutes. Once stale, or if matching EV history is missing, it selects the fallback budget. |
| Server itself stops or loses the charger link | It cannot send a fresh stop command. The same charger-side expiring-profile/fallback mechanism is the intended protection, provided the charger accepted and implements those profiles. |
| Internet returns | Reconnection or boot triggers a control round and reinstalls the floor. On boot, remembered live acceptance is cleared. The controller checks sessions and readings, calculates a new budget and requests an expiring live limit. Missing data keeps control restricted; rejected commands create warnings. |

While a charger is offline, the server reserves the larger of its known floor and last unexpired allocation instead of immediately giving that allowance to other cars. With an active disconnected charger, the combined budget is first restricted to fallback and then reduced by offline reservations. The operations service records an offline incident; a dashboard that also lost contact cannot receive it until reconnecting.

If the charger and server remain connected on a local network, losing the site's external internet does not itself break OCPP. Treat that as a meter-feed outage if Huawei data becomes unavailable. In the intended remote-server deployment, loss of the home's internet normally breaks its charger-to-server link too.

The configured fallback is a commissioned allowance. It cannot guarantee that unknown background loads stay below the site's limit. This diagram documents implemented control logic and intended charger behaviour, rather than a hardware-validated guarantee.

## Diagram checks

Architecture specification, delivery, provenance and real-browser gates passed. Light/dark desktop captures were inspected. The automatic routes retain three visible crossover bridges; these are crossing arrows, not extra connections. The verified source snapshot includes the recent uncommitted project changes and excludes `.env` and credentials. No commit was made in the project repository.

The diagram HTML includes theme controls, zoom, explanatory cards and export controls. The JSON specification and receipts beside it record the captured source revision and exact artifact digest.
