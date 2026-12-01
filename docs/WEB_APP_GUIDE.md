# SolGrid dashboard guide

How to use the SolGrid web dashboard, page by page. For the people who run homes and chargers day
to day: office staff, technicians and the support desk. Homeowners use the phone app; the last
section shows what they see if they open the dashboard instead.

The screenshots come from a test server with made-up homes and simulated chargers, so the names
and numbers are examples. For how the site limit works inside, read
[LOAD_MANAGEMENT.md](LOAD_MANAGEMENT.md); for charging goals and tariffs, [CHARGING_GOALS.md](CHARGING_GOALS.md).

## Who sees what

Every account has one role. The menu and the buttons change with it.

| Role | Sees | Can change |
|---|---|---|
| Super admin | Everything, every home | Everything, including staff and viewer accounts and the Setup page |
| Staff (office) | Every home | Homes, chargers, cards, car profiles, site limits, start and stop charging, homeowner and technician accounts, alerts |
| Technician (field) | Only the homes assigned to them | Charger controls and settings on the charger, restart, car profiles, fix stuck sessions, alerts, hand out the homeowner sign-up code |
| Viewer (support desk, management) | Every home | Nothing |
| Homeowner | Their own home | Their own charging and car profiles |

A home is assigned to a technician on the Users page (Edit, then tick the homes).

## Signing in

Open the dashboard address in a browser and sign in with your username and password. There is no
self-service sign-up on the dashboard: a super admin or staff member makes the account on the
Users page and gives you the password. If the server has email set up, a new account's password
is emailed; otherwise it is shown once on screen to the person who made it.

![Sign-in page](images/web/sign-in.png)

The menu on the left lists the pages your role can open. **Live** at the bottom means the page
is receiving updates as they happen; when the connection drops it says so, and the page catches
up when it is back.

## Overview

The first page for staff. It answers "is anything wrong right now?" in one look.

![Operations overview](images/web/overview.png)

From the top:

- **State counts.** How many chargers are available, charging, paused, occupied, out of service,
  faulted or offline, plus the number of open alerts. Each box is a link to the Chargers page
  filtered to that state.
- **Fleet totals.** Power being drawn right now by chargers that reported recently, energy charged
  today, and sessions running now.
- **Measured charger power.** A graph of one charger's measured power over the last 1, 6 or 24
  hours. Pick the charger in the box above the graph. This is what the charger measured, not a
  limit. Gaps mean the charger sent no readings.
- **Energy over seven days.** One bar per day for all the homes you can see.
- **Meter readings.** The chosen charger's power, the home's grid import from its smart meter, and
  the charger's energy register (its lifetime counter, not the session). Voltage and current per
  phase appear when the charger reports them, with a bar against the circuit limit set for that
  charger.
- **Open alerts.** The newest open alerts, with a link to the full Alerts page.

The page refreshes itself every 15 seconds. **Refresh operations** fetches at once.

## Chargers

Every charger you can see, one row each, with the facts that decide what to do next.

![All chargers](images/web/chargers.png)

| Column | Meaning |
|---|---|
| Charger / home | Charger ID and the home it belongs to; both are links |
| State / connectors | The state SolGrid derives, and what each connector reports |
| Power reading | The last measured power, and whether it is recent or old |
| Accepted limit | The limit the charger accepted from the site limit, "Sharing off" when the home has no site limit, or "Unconfirmed / expired" |
| Session | Sessions running now, with energy and duration |
| Last contact | When the charger last sent anything, and what it was |
| Model / firmware | What the charger reported at boot |

Filter by text (ID, home, manufacturer or firmware), by state, or by home.

## Alerts

The incident queue. SolGrid checks every 30 seconds for conditions that need a person: a charger
offline, a fault, a charger drawing more than its accepted limit, a session with no power
readings, a site limit without a meter reading, and so on.

![Alerts](images/web/alerts.png)

Each alert shows its severity (critical or warning), when it was detected, the charger or site
meter and home it belongs to, and its code. Staff and technicians can:

- **Acknowledge** it, so everyone sees that someone has looked.
- **Assign** it to a technician who has that home.

An alert recovers on its own when the condition clears. Recovered alerts stay visible for seven
days: switch **Alert status** to see them. The list shows the newest 500.

## Homes

The list of homes, grouped by what needs doing.

![Homes](images/web/homes.png)

- **The four figures at the top:** homes needing attention, chargers online, chargers charging now
  with their total power, and the number of homes.
- **New chargers waiting.** A charger that connects with an ID SolGrid does not know yet is held
  here with what it reported (make, model, serial, where it connected from). See
  [Approving a new charger](#approving-a-new-charger).
- **Needs attention:** homes with a charger offline or in fault.
- **Not set up yet:** homes with no charger.
- **Working** (or **All homes**): the rest.

Each home shows its charger with a picture of its state, the current power while charging, and
the last charge otherwise. Click the home name for the home, or the charger for the charger page.
With more than six homes a search box appears. **Add home** opens the same form as Edit home.

### Approving a new charger

The installer sets, in the charger's own setup, the server address shown on the Setup page, the
charger's ID as the username, and a password. When the charger connects, it appears under **New
chargers waiting** on the Homes page.

1. Check the ID and serial match the charger that was installed.
2. Click **Approve**, choose the home (or type a new home's name to create it), set how it is
   wired (1 or 3 phases) and, if known, its maximum power.
3. The charger keeps the password the installer typed, so nothing needs changing on the charger.
   It reconnects within a minute and appears in the home.

**Reject** refuses that ID. A charger that connects again with a different password is flagged
and cannot be approved: someone may be using the ID. Reject it and add the charger by hand from
the home's Chargers tab.

## A home

Open a home from the Homes page. The header shows its name, address, FusionSolar station and
electricity rate, and the **homeowner sign-up code** for the phone app.

![A home: Chargers tab](images/web/home-chargers.png)

**Edit home** (super admin and staff) changes the name, address, FusionSolar station (the smart
meter the site limit reads), electricity rate, time zone and whether any card can start charging.

![Edit home](images/web/edit-home.png)

The station is picked from a search of api_solar, by name or code, so a wrong code cannot be
saved. **Any card can start charging** is on for a new home: with it off, only cards on the
home's Cards list and the homeowners' own cards work.

### Homeowner sign-up code

The code the homeowner types into the phone app to link their account to this home. **Copy** it
to send to them, **New code** replaces it (the old one stops working), **Turn off** closes
sign-up for this home, after which staff add homeowners on the Users page instead. Technicians
can see and hand out the code at installation.

### Chargers tab

The home's charger with its live state. While a car charges it shows the power, energy and
duration of the session and which card started it. **Start charging** and **Stop charging** send
the command to the charger; a start from the dashboard uses the card named GUEST. **Add charger**
registers a charger by hand (ID, maximum power, wiring) and shows the server address, username
and password to type into the charger. **Charger details and log** opens the charger page.

### Sessions tab

![Sessions](images/web/home-sessions.png)

Every charging session at the home, newest first: when it started, which charger and card,
energy, estimated cost at the home's rate, duration, and how it ended. **Mark finished** closes a
session that the charger never ended (for example after a power cut); it changes SolGrid's
record only. **Show older sessions** loads 100 more.

### Energy tab

![Energy](images/web/home-energy.png)

Energy charged today, in the last 30 days and all time, with estimated costs, and a bar per day
for the last 7, 30 or 90 days. Costs use the home's electricity rate and are estimates, not a
bill.

### Cards tab

![Cards](images/web/home-cards.png)

The RFID cards known at this home. A card can be **Allowed**, **Blocked** or given an end date,
with a note saying whose it is. Whether unlisted cards also work depends on the home's "Any card
can start charging" setting. The list is also sent to the charger, so listed cards keep working
when the charger loses its connection.

### Car profiles tab

![Car profiles](images/web/home-profiles.png)

A profile is a charging power (and, if wanted, the hours the car may charge: every day, chosen
weekdays, or one date range) saved under a name. **Apply** sends it to the home's charger as its
session limit; the charger keeps it after a restart. Homeowners can also make and apply profiles
from the app. A site limit, when on, still applies on top.

### Site limit tab

![Site limit](images/web/home-site-limit.png)

Dynamic load balancing for the home: the charger gets what the house's supply leaves, minus a
safety cushion, based on the smart meter's grid import. The tab shows what the controller is
doing now, what the predictive check would do, the limits to set, the control history, and
where the meter readings come from (the FusionSolar smart meter through api_solar, a meter key
for a gateway, or typed in for testing). The red boxes are the controller's own warnings, for
example a charger drawing more than the limit it accepted.

To turn it on: set the site limit (the house's supply in kW) and the safe fallback, tick **Keep
this home under its limit**, and save. The meter table underneath should show grid import as a
positive number while the house is drawing from the grid. [LOAD_MANAGEMENT.md](LOAD_MANAGEMENT.md)
explains the figures.

### Commissioning tab

![Commissioning](images/web/commissioning.png)

The test plan on screen, for a technician handing over a home. Step 1 sends every OCPP command
SolGrid relies on to a charger (one button per charger) and lists each reply with Pass, Check or
Fail; a test limit is set and cleared again, nothing else on the charger changes. Step 2 watches
load balancing: a list of checks (meter linked, reading fresh, building load known, each charger
online, reporting power, holding its limit, predictive state) refreshed every 10 seconds, every
number of the current round, and a button to download the control rounds as CSV. What each
check means and the values to expect are in [TEST_PLAN.md](TEST_PLAN.md).

### Activity tab

![Home activity](images/web/home-activity.png)

Everything that happened at this home: settings changed, cards saved, sessions started from the
dashboard, alerts raised and recovered, with who did it. Filter by type, person, dates or text.

## A charger

Open a charger from any page that shows its ID.

![A charger](images/web/charger.png)

From the top:

- **Header.** The home, the charger ID, make, model and firmware, and its state.
- **Now.** The picture and figures for its current state: power, energy and duration while
  charging; why it cannot take commands while offline.
- **Live meter.** The last voltage, current, power and energy register the charger reported, with
  the time.
- **Controls** (staff and technicians). Start or stop charging. **Session power limit** sets a
  limit in kW for the current and future sessions on this charger (**Check current limit** asks
  the charger what it has; **Remove limit** clears it). **Restart charger** is a soft restart: the
  charger reconnects within a minute or two.
- **Setup** (super admin and staff). The maximum power SolGrid will ever allow (the hard limit),
  how the charger is wired, whether its OCPP password is set, and its last restart. **New charger
  password** makes a new password that must then be typed into the charger; **Remove charger**
  deletes it from SolGrid.
- **Settings on the charger** (technicians change, others view). The settings stored on the
  charger itself, read live. The ones that matter day to day are grouped with explanations
  (offline behaviour, starting a charge, connection and meter); **All settings** lists every key
  the charger reports, each with a plain description. Change a value and click **Save**; the
  charger confirms or refuses.
- **OCPP messages.** The latest messages between SolGrid and the charger, newest first, for
  checking what the charger is actually saying. **Show all** opens the full log.

An offline charger shows when it was last seen and hides the controls, since commands cannot
reach it:

![An offline charger](images/web/charger-offline.png)

## Users

![Users](images/web/users.png)

Every account: username, role, charging card, and which homes it can see. **Add user** makes an
account with a role; homeowners and technicians are linked to their homes here. **Edit** changes
the role, email, card or homes. **New password** makes a new one (emailed if email is set up,
otherwise shown once). **Remove** deletes the account.

Who can manage whom: staff make and change homeowner and technician accounts; only a super
admin makes or changes staff, viewer and super admin accounts.

## Activity

![Activity](images/web/activity.png)

The same log as a home's Activity tab, across every home you can see, plus account changes and
sign-ins. Useful for "who changed this" questions. Filter by type, person, dates or text.

## Setup

![Setup](images/web/setup.png)

Super admin only. The dashboard address and the **OCPP server URL** that goes into every charger,
and whether email is set up. **Send test** sends a test email once email is configured. Server
settings themselves (database, email server, api_solar account) live in the server's
configuration file, not on this page.

## What homeowners see

A homeowner who signs in to the dashboard gets only their home: the charger, their own sessions
and the energy figures. They cannot see other homes, cards or settings. The phone app is the
intended way for homeowners, with charging windows, goals and the inbox.

![Homeowner view](images/web/homeowner.png)

## Common tasks

**A charger shows offline.** Open the charger: the header says when it was last seen and the
OCPP messages show its last words. Check the home's internet and the charger's power. If it
was just approved, wait a minute for it to reconnect. The alert recovers by itself when it is
back.

**Install a charger at a new home.** Add the home (Homes, Add home), or let the installer's
charger create it at approval. The installer sets the server address, ID and password in the
charger; approve it from the Homes page. Then send the homeowner the sign-up code from the home's
header.

**Block a lost card.** Home, Cards tab, Edit the card, set it to Blocked. The change reaches the
charger too, so it is refused even offline.

**Limit how fast a car charges.** For a one-off, use **Session power limit** on the charger page.
For something the homeowner reuses, make a car profile on the home's Car profiles tab and apply
it. For the whole house, turn on the site limit.

**Keep the house under its supply.** Link the home to its FusionSolar station (Edit home), then
on the Site limit tab set the site limit and the safe fallback and turn it on. Check the meter
table shows import as positive. Watch the Predictive check for a while before relying on it.

**A session will not end.** Home, Sessions tab, **Mark finished** on the stuck session. This
only fixes SolGrid's record; if the charger is still delivering power, stop it on the charger
page first.

**Someone left the company.** Users, **Remove**. A technician's homes go back to unassigned; the
log keeps their name on what they did.

## Good to know

- Pages update live while **Live** shows at the bottom of the menu; the Overview also refreshes
  every 15 seconds.
- Power readings on the Overview and Chargers pages are kept for 14 days; the control history
  of a site limit for 14 days; recovered alerts for 30 days (shown for 7).
- Times are shown in your browser's time zone. Daily totals use each home's own time zone, set in
  Edit home.
- Costs everywhere are estimates from the home's electricity rate, not bills.
- A start from the dashboard uses the card GUEST, so it shows as GUEST in the session list, not
  as the homeowner.
