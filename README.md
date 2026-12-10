# Staywise hotel operations

Local React dashboard and Node.js autopilot for the Azzurro Hotels practice/final day API.

## Run locally

1. Install Node.js 20 or newer.
2. Run `npm install`.
3. Run `npm run dev`.
4. Open <http://127.0.0.1:5173>, enter your hotel API key, then start a practice day on the hotel page and start Autopilot here.

The API key is held by the local Node process only; it is not saved or sent to the frontend after connection. Alternatively, copy `.env.example` to `.env`, add `HOTEL_API_KEY`, and restart the server. Keep `.env` private (it is gitignored). For a production build, run `npm run build` then `npm start`; open <http://127.0.0.1:3001>.

## Hosted dashboard (GitHub Pages)

The dashboard is also published at <https://ravindrapal211050.github.io/staywise/>. The agent itself still runs on your computer: run `npm start` in the project folder, then open the hosted page. It connects to the local agent at `http://127.0.0.1:3001`, which accepts requests only from that origin. Your API key never leaves your machine.

## What autopilot handles

- Polls hotel status, rooms, events, and the hourly booking report. All outbound requests share a serialized limiter with a 250 ms minimum gap.
- Assigns arrivals to clean, vacant rooms with enough capacity; step-free bookings stay on floor 1. It uses booking-created event details immediately because the booking report can lag, validates any preassigned room, and retries arrivals when cleaning finishes.
- Starts cleaning for checked-out rooms, prioritizes inspection rooms and the oldest dirty rooms, limits in-flight jobs to two cleaners, and warns when a room exceeds the four-hour deadline.
- Categorizes and replies to guest messages; safety concerns and refund requests are escalated, and replies never promise a refund. The inbox shows reply state and manual reply controls.
- Requests repairs for room-problem messages and serializes repair jobs for the single repair person.
- Recognizes the safety-inspection notice, reserves its rooms, moves identifiable occupants to suitable rooms, queues vacated rooms for cleaning, and tracks deadline/hold-window completion. If an occupant cannot be matched safely or no suitable room is available, the dashboard shows a blocker for operator action.
- Validates manual assignments, cleaning and repair requests, and replies. Moving an in-house guest requires a stated reason.

The notice panel and manual action controls support human intervention. Autopilot deliberately does not guess how to resolve unrecognized notices. Check the dashboard and API errors during a run. Start the final run only when ready; it is a one-time run and should not be used to test changes.
