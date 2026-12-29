# Changelog

## 0.3.4

- Show an error as the plugin's status when the router can't be reached, refuses the username and password, or doesn't take an SMS. Before, it showed _Relaying notifications_ and only the server log had the problem.
  - The router is checked whenever the plugin starts, and every minute after that until it can be reached.
- Rate limit now counts every text sent, as the README said, rather than each notification. With several recipients, or messages split into parts, far more texts than the limit could be sent.
  - If you have more than one recipient, check whether the limit, 10 an hour unless you've changed it, is still enough. Notifications of _alarm_ priority and above are always sent ( unless defaults changed in config ).

## 0.3.3

- Fix missing SMS for notifications.
  - The plugin listened for path `notifications.*`, which nothing publishes, so it showed _Relaying notifications_ but wouldn't find any on that path
- Include a notification's location, e.g. `(Engine Room)`, after its path in the SMS text (SignalK server 2.38.0+)

## 0.3.2

- Fix startup failure `Cannot find module '@signalk/server-api'` when installed on a SignalK server

## 0.3.1

- Disabling the plugin while it waits on the router no longer leaves it relaying notifications until the server restarts
- Starts on SignalK servers older than 2.28.0, as `engines` allows (no notification seeding there)
- A failure while starting is shown as the plugin's error status instead of being lost

## 0.3.0

- Optional prefix of SMS message with alarm level, e.g. CRITICAL
- Option to either truncate message to SMS max length, or break notification to multiple SMS
  - Each split SMS has a msg id and total, e.g. `2/4`

## 0.2.2

- Disable armv7 testing, not bwd compat that far back for node

## 0.2.1

- Minor UI tidy up

## 0.2.0

- Improved logging for message send
- Specific handling for Teltonika odd 422 status when SMS can't be sent immediately
- Auto default the Modem ID, and show the Modem Type in dialog
- Fix cancellation of retry loop
- Help messages clarified
- CI build fix
- Dependencies updated

## 0.1.0

Initial build: relay SignalK notifications as SMS via a Teltonika RutOS router - priority and
regex path filtering, rate limiting with an emergency bypass, retries, a self-clearing confirmation test-message toggle, and a `teltonika-sms-cli` for hands-on testing.
