# SolGrid EV Charger Test Script

## Document control

| Item | Detail |
|---|---|
| Document | SolGrid EV Charger Test Script |
| Version | 1.0 |
| Date | 16 November 2026 |
| Prepared by | |
| Reviewed by | |
| Approved by | |

| Version | Date | Change |
|---|---|---|
| 1.0 | 16 November 2026 | First issue |

## 1. Purpose

This script sets out the tests to be carried out on site to confirm that an EV charger works correctly with the SolGrid charge point management system. It covers the charger's connection to SolGrid, charging sessions, charging limits, and dynamic load balancing against the building's smart meter.

Each test case gives the steps to follow, the result expected, and the evidence to keep. The completed script, together with the evidence, is the record that the charger is ready for service.

## 2. Scope

In scope:

- OCPP 1.6J communication between the charger and SolGrid
- Remote start and stop, RFID card authorisation, and meter values
- Session limits and the charger's response to them
- Dynamic load balancing using the site's smart meter
- Behaviour when meter data or communication is lost

Out of scope:

- Electrical installation, protection devices and earthing, which are covered by the installer's own test certificate
- The homeowner mobile app
- Billing and tariffs

## 3. Test environment

Record the details of the equipment under test before starting.

| Item | Detail |
|---|---|
| Site name and address | |
| SolGrid home ID | |
| Charger ID (serial number) | |
| Charger make and model | |
| Charger firmware version | |
| Charger rating (kW) and phases | |
| Supply phases at site | |
| Smart meter make and serial number | |
| FusionSolar station | |
| Vehicle make and model | |
| Vehicle on-board charger rating (A per phase) | |
| RFID card numbers used | |
| SolGrid server address | |

## 4. Roles

| Role | Responsibility | Name |
|---|---|---|
| Test lead | Runs the tests from the SolGrid web app, records results and evidence | |
| Site technician | Works on the charger, the vehicle and the network on site | |
| Witness | Confirms the results and signs the record | |

## 5. Before testing

### 5.1 Entry criteria

Testing starts only when all of the following are true:

1. The charger is installed and the installer's electrical test certificate is complete.
2. The charger has network access and is set with the SolGrid server address, its charger ID and its OCPP password.
3. The charger is added to the correct home in SolGrid and shows as online.
4. The home is linked to its FusionSolar station, and the grid meter selected on the Site limit tab is the meter at this site, installed between the grid supply and the charger.
5. A test vehicle is available that can charge for at least 60 minutes. Its battery should be below 70 % so that it charges at full rate during the tests.
6. Two RFID cards are available. One is registered to the home and one is not.
7. The test lead has a SolGrid account with the admin or technician role.

### 5.2 Safety

- Only a qualified technician may open the charger or change its wiring.
- Do not unplug the vehicle while a session is active unless a test step asks for it.
- Do not plug in large household loads above the limits in the test steps.
- Stop testing and make the charger safe if there is any sign of overheating, burning smell or damage.

### 5.3 Evidence

Keep the following for every test, named by test case number and date:

- A screenshot of the SolGrid page that shows the result
- The OCPP messages shown on the charger's page in SolGrid, where a test refers to them
- The rounds CSV from the Commissioning tab ("Download rounds CSV") for load balancing tests

### 5.4 Units used in this script

SolGrid sends limits to the charger in amps per phase. Power and current are related by:

kW = amps × 230 V × number of phases ÷ 1000

On a three-phase charger, 6 A per phase is 4.1 kW and 16 A per phase is 11 kW. 6 A is the lowest current a vehicle accepts. A vehicle draws up to the limit set, not exactly the limit, and commonly draws 0.5 to 1 A below it.

## 6. Test cases

### Section A: Connection

#### TC-01 Charger connects to SolGrid

**Objective:** Confirm the charger connects to SolGrid and is accepted.

**Preconditions:** Charger powered off. Charger added to the home in SolGrid.

**Steps:**

1. Power on the charger.
2. In SolGrid, open Chargers and find the charger.
3. Open the charger's page and look at OCPP messages.

**Expected result:**

- The charger shows as online within 2 minutes of power on.
- A BootNotification is received and answered with status Accepted.
- Heartbeat messages arrive at the interval set on the server, 60 seconds by default.
- The charger's make, model and firmware version are shown on its page.

**Evidence:** Screenshot of the charger page and the BootNotification message.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-02 Wrong password is refused

**Objective:** Confirm SolGrid refuses a charger that gives the wrong password.

**Preconditions:** TC-01 passed.

**Steps:**

1. On the charger's own configuration tool, change the OCPP password to an incorrect value.
2. Restart the charger and wait 3 minutes.
3. Set the correct password again and restart the charger.

**Expected result:**

- With the wrong password the charger stays offline in SolGrid, and no new messages appear in its OCPP log.
- With the correct password it comes back online within 2 minutes.

**Evidence:** Screenshots of the charger page in both states.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-03 Loss of network and reconnection

**Objective:** Confirm SolGrid detects a charger that goes offline and recovers when it returns.

**Preconditions:** Charger online, no session active.

**Steps:**

1. Disconnect the charger's network (unplug the cable or switch off its Wi-Fi or SIM).
2. Watch the charger in SolGrid and on the Alerts page.
3. After 5 minutes, reconnect the network.

**Expected result:**

- The charger shows as offline within about 2 minutes and an offline alert is raised.
- After reconnection the charger shows as online within 2 minutes and the alert shows as recovered.

**Evidence:** Screenshots of the alert raised and recovered.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-04 OCPP command check

**Objective:** Confirm the charger answers every OCPP command SolGrid relies on.

**Preconditions:** Charger online, no session active.

**Steps:**

1. Open the home in SolGrid and select the Commissioning tab.
2. Under "Step 1: OCPP commands", run the check for the charger.
3. Open each row to view the charger's full reply.

**Expected result:**

- All 13 rows show Pass. A Check on DataTransfer is acceptable.
- SetChargingProfile shows Accepted. If it shows anything else, load balancing cannot control this charger and testing must stop.
- The triggered Heartbeat, StatusNotification and MeterValues arrive within 8 seconds.

**Evidence:** Screenshot of the full Step 1 table.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

### Section B: Charging sessions

#### TC-05 Start charging with a registered card

**Objective:** Confirm a registered RFID card starts a session.

**Preconditions:** Vehicle plugged in. Card 1 registered to the home with status Accepted.

**Steps:**

1. Tap card 1 on the charger.
2. Check the charger page and the home's Sessions tab.

**Expected result:**

- Authorize is answered Accepted.
- The charger status changes to Charging and a new session appears with card 1.
- The live meter on the charger page shows power within 30 seconds.

**Evidence:** Screenshot of the session and the Authorize message.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-06 Unregistered card is refused

**Objective:** Confirm a card not registered to the home cannot start a session.

**Preconditions:** No session active. The home setting that lets any card start charging is off.

**Steps:**

1. Tap card 2, which is not registered, on the charger.

**Expected result:**

- Authorize is answered Invalid.
- No session starts.

**Evidence:** Screenshot of the Authorize message and reply.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-07 Remote start and remote stop

**Objective:** Confirm a session can be started and stopped from SolGrid.

**Preconditions:** Vehicle plugged in, no session active.

**Steps:**

1. On the charger page, select Start charging.
2. Wait until the vehicle is charging.
3. Select Stop charging.

**Expected result:**

- RemoteStartTransaction is accepted and a session starts within 30 seconds.
- RemoteStopTransaction is accepted, the vehicle stops drawing current within 10 seconds, and the session closes with stop reason Remote.

**Evidence:** Screenshots of the session list and the OCPP messages.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-08 Meter values and session energy

**Objective:** Confirm the charger reports power and energy, and the session energy is recorded correctly.

**Preconditions:** Session active for at least 15 minutes.

**Steps:**

1. On the charger page, check the live meter and the MeterValues messages.
2. Stop the session.
3. Compare the session energy with the meter readings at start and stop.

**Expected result:**

- MeterValues arrive at the interval set on the charger, normally every 10 seconds.
- Each reading includes active power, energy register, and current and voltage per phase.
- The session energy equals the meter stop reading minus the meter start reading.

**Evidence:** Screenshot of the live meter and the session record.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

### Section C: Charging limits

#### TC-09 Set a session limit

**Objective:** Confirm the vehicle follows a limit set from SolGrid.

**Preconditions:** Vehicle charging at its full rate. Site limit turned off on the Site limit tab.

**Steps:**

1. Record the vehicle's current per phase from the live meter.
2. On the charger page, enter a limit of 6 kW and select Set limit.
3. Watch the live meter for 60 seconds.

**Expected result:**

- SolGrid reports the limit as 8.7 A per phase and confirms the running session is limited.
- The vehicle's current falls to 8.7 A or below within 30 seconds.

**Evidence:** Screenshots of the live meter before and after.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-10 Read back the limit

**Objective:** Confirm the limit held by the charger matches the limit SolGrid sent.

**Preconditions:** TC-09 passed, the 6 kW limit is still set.

**Steps:**

1. On the charger page, select Check current limit.

**Expected result:**

- The charger reports a limit of 6.0 kW (8.7 A per phase).

**Evidence:** Screenshot of the result.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-11 Remove the limit

**Objective:** Confirm the vehicle returns to its full rate when the limit is removed.

**Preconditions:** TC-09 passed.

**Steps:**

1. On the charger page, select Remove limit.
2. Watch the live meter for 60 seconds.

**Expected result:**

- The vehicle returns to the current recorded in TC-09 step 1 within 30 seconds.

**Evidence:** Screenshot of the live meter.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-12 Limits after a charger restart

**Objective:** Confirm the charger's safety maximum and saved limits are restored after a restart.

**Preconditions:** A session limit of 7 kW set as in TC-09. Vehicle plugged in.

**Steps:**

1. On the charger page, select Restart charger and confirm.
2. Wait for the charger to come back online.
3. Start a new session and select Check current limit.
4. Remove the limit when finished.

**Expected result:**

- After the BootNotification, SolGrid sends the safety maximum and then the saved 7 kW limit.
- The new session is held at 7 kW (10.1 A per phase) or below.

**Evidence:** Screenshot of the SetChargingProfile messages after the BootNotification.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

### Section D: Load balancing

Before this section, confirm with the site technician that the grid meter linked in SolGrid is the meter at this site. Switch a known household load on and off, such as a kettle or water heater, and check that the meter reading on the Site limit tab changes by the same amount at the next reading. Meter readings arrive about every 5 minutes.

#### TC-13 Load balancing readiness

**Objective:** Confirm load balancing has everything it needs.

**Preconditions:** Site limit turned on, set to the site's agreed import limit. Fallback, cushion and stale settings agreed with the site. Vehicle charging.

**Steps:**

1. Open the Commissioning tab and view "Step 2: Load balancing".
2. Wait for at least one new meter reading.

**Expected result:**

- Every check shows Pass.
- Building load is shown, and equals the meter reading minus the vehicle's power at the time of the reading. With no solar export it is above zero.
- The vehicle's limit is renewed every 30 seconds and the charger accepts it.

**Evidence:** Screenshot of the Step 2 checks and values.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-14 Site limit reduced below the current demand

**Objective:** Confirm SolGrid reduces the vehicle when the site would go over its limit.

**Preconditions:** TC-13 passed. Vehicle charging at its full rate. Record the building load.

**Steps:**

1. Set the site limit to the building load plus 6 kW. For example, with a building load of 2 kW, set 8 kW.
2. Save limits and watch the vehicle's current.
3. After 5 minutes, set the site limit back to its agreed value.

**Expected result:**

- Within 30 seconds the vehicle's limit falls so that building load, vehicle and cushion stay within the site limit.
- The limit is never set below 6 A per phase. If there is not enough room for 6 A, the vehicle pauses.
- After the site limit is raised again, the vehicle's limit rises by 1 kW every 30 seconds until it reaches the vehicle's full rate.

**Evidence:** Rounds CSV covering the test, and screenshots of the live meter.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-15 Household load switched on

**Objective:** Confirm SolGrid reduces the vehicle when the building load rises.

**Preconditions:** TC-13 passed. The site limit set so that the vehicle is close to the limit (building load + vehicle + cushion within about 2 kW of the site limit).

**Steps:**

1. Switch on a household load of at least 3 kW, such as a water heater or air conditioner. Record the time.
2. Wait for the next meter reading and watch the vehicle's current.
3. After 10 minutes, switch the load off and wait for the next meter reading.

**Expected result:**

- At the first meter reading after the load is switched on, the vehicle's limit falls in a single step, and the vehicle follows within 10 seconds.
- The site's import never stays above the site limit after that reading.
- After the load is switched off, the vehicle's limit rises again by 1 kW every 30 seconds.

**Evidence:** Rounds CSV and the time the load was switched on and off.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-16 Meter data lost

**Objective:** Confirm the charger falls back to the safe fallback limit when meter readings stop.

**Preconditions:** TC-13 passed. Vehicle charging.

**Steps:**

1. On the Site limit tab, set "A meter reading is too old after" to 5 minutes.
2. Stop meter readings by disconnecting the FusionSolar logger from the network.
3. Wait until the reading is older than 5 minutes.
4. Reconnect the logger and set the stale setting back to its agreed value.

**Expected result:**

- When the reading is older than the setting, the mode shows stale and the vehicle is held at the safe fallback.
- An alert says load control is using the fallback.
- When readings return, normal control resumes and the alert recovers.

**Evidence:** Rounds CSV and screenshot of the alert.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-17 Charger loses its connection while charging

**Objective:** Confirm the vehicle continues to charge safely if the charger loses contact with SolGrid.

**Preconditions:** TC-13 passed. Vehicle charging.

**Steps:**

1. Record the vehicle's current.
2. Disconnect the charger's network.
3. Watch the vehicle's current on the charger's own display or the vehicle for 5 minutes.
4. Reconnect the network.

**Expected result:**

- About 90 seconds after the connection is lost, the charger falls back to the safe floor: the fallback limit divided among the home's chargers.
- The vehicle continues to charge at or below the floor. It does not charge above the floor and does not stop.
- After reconnection the charger comes back online and normal control resumes within 60 seconds.

Note: some chargers have their own offline current setting. Record the value of OfflineCurrent, or the equivalent setting, from the charger's configuration. If the vehicle stops when the connection is lost, record this as a finding.

**Evidence:** Observed current before, during and after, with times.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

#### TC-18 Site limit turned off

**Objective:** Confirm turning the site limit off removes the load balancing limits.

**Preconditions:** Site limit on, vehicle charging.

**Steps:**

1. On the Site limit tab, turn the site limit off and save.
2. Watch the vehicle's current.

**Expected result:**

- SolGrid clears the load balancing limits from the charger.
- The vehicle returns to its full rate, limited only by the charger's maximum.

**Evidence:** Screenshot of the ClearChargingProfile messages and the live meter.

| Actual result | Pass / Fail | Tested by | Date |
|---|---|---|---|
| | | | |

## 7. Defect log

Record every failed step and anything unexpected.

| No. | Test case | Description | Severity | Action | Status |
|---|---|---|---|---|---|
| 1 | | | | | |
| 2 | | | | | |
| 3 | | | | | |

Severity:

- **Critical:** the charger can exceed the site limit or charge without control, or a safety function fails. Do not put the charger into service.
- **Major:** a function does not work, but the charger stays within its limits. Fix before service unless the site accepts the risk in writing.
- **Minor:** a display or record fault with no effect on charging.

## 8. Exit criteria

The charger is ready for service when:

1. TC-01 to TC-18 have been run and recorded.
2. There are no open Critical defects.
3. Any open Major defect has a written acceptance from the site.
4. All settings changed for testing are restored: site limit, fallback, cushion, stale setting, and no session limit left on the charger unless one is agreed.

## 9. Test summary

| Section | Test cases | Passed | Failed | Not run |
|---|---|---|---|---|
| A. Connection | TC-01 to TC-04 | | | |
| B. Charging sessions | TC-05 to TC-08 | | | |
| C. Charging limits | TC-09 to TC-12 | | | |
| D. Load balancing | TC-13 to TC-18 | | | |
| Total | 18 | | | |

Final settings left on the site:

| Setting | Value |
|---|---|
| Site limit (kW) | |
| Safe fallback (kW) | |
| Smallest safety cushion (kW) | |
| Meter reading too old after (minutes) | |
| Session limit on charger | |

## 10. Sign-off

| Role | Name | Signature | Date |
|---|---|---|---|
| Test lead | | | |
| Site technician | | | |
| Witness | | | |
