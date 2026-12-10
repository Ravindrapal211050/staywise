import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyMessage,
  commentPreferences,
  hotelRequest,
  parseInspectionNotice,
  roomMatchesBooking,
  setApiKey,
  snapshot,
  suggestReply,
  trackEvents,
} from "./hotel-agent.js";

test("parses the inspector deadline and one-hour room hold", () => {
  const task = parseInspectionNotice(
    "A safety inspector is coming. Rooms 204 and 304 must be empty and clean at 17:19 and stay that way for one hour. Guests in those rooms need to be moved.",
    "14:19",
  );
  assert.deepEqual(task.rooms, [204, 304]);
  assert.equal(task.deadline, "17:19");
  assert.equal(task.releaseAtMinutes, 18 * 60 + 19);
});

test("does not interpret an unrelated notice as a room inspection", () => {
  assert.equal(parseInspectionNotice("Please inspect the guest feedback today.", "14:19"), null);
});

test("room suitability allows an upgrade but never a smaller or non-ground step-free room", () => {
  const booking = { room_type: "double" };
  assert.equal(roomMatchesBooking(booking, { room: 205, type: "family" }), true);
  assert.equal(roomMatchesBooking(booking, { room: 201, type: "single" }), false);
  assert.equal(roomMatchesBooking({ room_type: "penthouse" }, { room: 205, type: "family" }), false);
  assert.equal(
    roomMatchesBooking({ room_type: "single", step_free: true }, { room: 202, type: "double" }),
    false,
  );
  assert.equal(
    roomMatchesBooking({ room_type: "single", step_free: true }, { room: 102, type: "single" }),
    true,
  );
});

test("booking comments contribute room capacity, floor, and accessibility requirements", () => {
  const comment = "A family room on floor 2, please; one guest needs step-free access.";
  assert.deepEqual(commentPreferences(comment), {
    stepFree: true,
    quiet: false,
    floor: 2,
    requiredCapacity: 4,
  });
  assert.equal(
    roomMatchesBooking({ room_type: "double", comment }, { room: 202, type: "family" }),
    false,
  );
  assert.equal(
    roomMatchesBooking({ room_type: "double", comment }, { room: 105, type: "family" }),
    true,
  );
});

test("message classification keeps multiple topics and escalates safety or refunds", () => {
  const shower = classifyMessage("La ducha no funciona, ¿pueden ayudarme?");
  assert.ok(shower.topics.includes("room_problem"));
  assert.ok(shower.topics.includes("question"));
  assert.equal(shower.spanish, true);

  const safetyRefund = suggestReply("I feel unsafe in this room and want my money back.");
  assert.ok(safetyRefund.topics.includes("safety"));
  assert.ok(safetyRefund.topics.includes("refund"));
  assert.equal(safetyRefund.escalate, true);
  assert.doesNotMatch(safetyRefund.text, /\brefund (?:is|has been) approved\b/i);
});

test("event polling ignores replayed event IDs and duplicate guest message IDs", () => {
  setApiKey("");
  trackEvents([
    { event_id: 1, type: "message.received", data: { message_id: "M1", text: "First" } },
    { event_id: 1, type: "message.received", data: { message_id: "M1", text: "Replayed event" } },
    { event_id: 2, type: "message.received", data: { message_id: "M1", text: "Duplicate message" } },
  ]);
  assert.equal(snapshot().events.filter((event) => event.type === "message.received").length, 1);
});

test("concurrent hotel requests obey the API request interval", async () => {
  const originalFetch = globalThis.fetch;
  const requestTimes = [];
  globalThis.fetch = async () => {
    requestTimes.push(Date.now());
    return { ok: true, json: async () => ({ hotel_time: "06:00" }) };
  };
  setApiKey("test-only-key");
  try {
    await Promise.all(Array.from({ length: 5 }, () => hotelRequest("/status")));
    assert.equal(requestTimes.length, 5);
    for (let index = 1; index < requestTimes.length; index += 1) {
      assert.ok(requestTimes[index] - requestTimes[index - 1] >= 220);
    }
  } finally {
    globalThis.fetch = originalFetch;
    setApiKey("");
  }
});

test("generic notices: closed floor, no deadline, until-time release", () => {
  const leak = parseInspectionNotice("Water leak: room 303 is out of service until 15:00. Move the guest.", "12:00");
  assert.deepEqual(leak.rooms, [303]);
  assert.equal(leak.deadlineMinutes, 12 * 60);
  assert.equal(leak.releaseAtMinutes, 15 * 60);
  assert.equal(leak.requireClean, false);

  const floor = parseInspectionNotice("Floor 4 is closed for painting by 14:00. All guests on floor 4 must be moved.", "11:00");
  assert.deepEqual(floor.rooms, [401, 402, 403, 404, 405]);
  assert.equal(floor.deadline, "14:00");

  const practice = parseInspectionNotice("A safety inspector is coming. Rooms 202 and 301 must be empty and clean at 17:01 and stay that way for one hour. Guests in those rooms need to be moved.", "14:00");
  assert.deepEqual(practice.rooms, [202, 301]);
  assert.equal(practice.releaseAtMinutes, 18 * 60 + 1);
  assert.equal(practice.requireClean, true);
});
