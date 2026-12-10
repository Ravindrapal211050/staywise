import "dotenv/config";

const API_BASE = "https://ai-interview.azzurrohotels.com:3007/api/hotel/v1";
const MIN_REQUEST_GAP_MS = 250;
const POLL_INTERVAL_MS = 3000;
const BOOKING_REFRESH_MS = 60_000;

const state = {
  apiKey: process.env.HOTEL_API_KEY || "",
  running: false,
  hotelTime: null,
  status: null,
  rooms: [],
  bookings: [],
  events: [],
  notice: null,
  noticeTask: null,
  lastError: null,
  lastUpdated: null,
  actions: [],
  eventCursor: 0,
};

const dirtyRooms = new Set();
const dirtyRoomSince = new Map();
const heldRooms = new Set();
const repairQueue = [];
const pendingRepairs = new Map();
const eventBookings = new Map();
// room -> { at: hotel minute dispatched, seenInside: bool }. Derived against live
// /rooms each poll so a missed cleaning.finished event can never jam the cleaners.
const activeCleaning = new Map();
let maxCleaners = 2;
let repairUnavailableUntil = null;
// Bookings that currently need a room but no clean suitable room exists.
let waitingNeeds = [];
const overdueRooms = new Set();
const seenEventIds = new Set();
const seenMessageIds = new Set();
let activeRepair = null;
let lastBookingRefresh = 0;
let nextRequestAt = 0;
let requestQueue = Promise.resolve();
let pollTimer;
let pollInProgress = false;
let bookingsNeeded = true;

function logAction(text, kind = "info") {
  state.actions.unshift({ id: `${Date.now()}-${Math.random()}`, text, kind, at: state.hotelTime });
  state.actions = state.actions.slice(0, 40);
}

function setApiKey(key) {
  const nextKey = key.trim();
  if (nextKey !== state.apiKey) resetDayState();
  state.apiKey = nextKey;
  state.lastError = null;
}

function resetDayState() {
  state.running = false;
  state.hotelTime = null;
  state.status = null;
  state.rooms = [];
  state.bookings = [];
  state.events = [];
  state.notice = null;
  state.noticeTask = null;
  state.lastUpdated = null;
  state.actions = [];
  state.eventCursor = 0;
  dirtyRooms.clear();
  dirtyRoomSince.clear();
  heldRooms.clear();
  repairQueue.length = 0;
  pendingRepairs.clear();
  eventBookings.clear();
  activeCleaning.clear();
  maxCleaners = 2;
  repairUnavailableUntil = null;
  waitingNeeds = [];
  overdueRooms.clear();
  seenEventIds.clear();
  seenMessageIds.clear();
  activeRepair = null;
  lastBookingRefresh = 0;
  bookingsNeeded = true;
  clearTimeout(pollTimer);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function hotelRequest(path, options = {}) {
  if (!state.apiKey) throw new Error("Add your hotel API key to connect.");
  let release;
  const turn = requestQueue;
  requestQueue = new Promise((resolve) => { release = resolve; });
  await turn;
  const delay = Math.max(0, nextRequestAt - Date.now());
  try {
    if (delay) await wait(delay);
    nextRequestAt = Date.now() + MIN_REQUEST_GAP_MS;
  } finally {
    release();
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${state.apiKey}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(
        new Error(body.error || body.message || `Hotel API returned HTTP ${response.status}`),
        { statusCode: response.status },
      );
    }
    return body;
  } finally {
    clearTimeout(timeout);
  }
}

function unwrapArray(payload, ...keys) {
  const source = payload?.data ?? payload;
  if (Array.isArray(source)) return source;
  for (const key of keys) if (Array.isArray(source?.[key])) return source[key];
  return [];
}

function eventList(payload) {
  return unwrapArray(payload, "events", "items");
}

function getRoomNumber(value) {
  const match = String(value ?? "").match(/\b\d{3}\b/);
  return match ? Number(match[0]) : null;
}

function roomFloor(room) {
  return Number(String(room).charAt(0));
}

function roomType(room) {
  const last = Number(String(room).slice(-1));
  if (last <= 2) return "single";
  if (last <= 4) return "double";
  return "family";
}

function typeCapacity(type) {
  return ({ single: 1, double: 2, family: 4 })[String(type || "").toLowerCase()] ?? 0;
}

function commentPreferences(comment) {
  const text = String(comment || "").toLowerCase();
  const floorRequest = text.match(/\b(?:floor|level)\s*([1-4])\b/);
  const roomRequest = text.match(/\b(single|double|family)(?:\s+room)?\b/);
  return {
    stepFree: /\bstep[\s-]?free\b|\bwheelchair\b|\baccessible\b/.test(text),
    quiet: /\bquiet\b|\baway from (?:the )?(?:lift|elevator)\b|\bnot near\b/.test(text),
    floor: /\bground floor\b|\bfirst floor\b/.test(text) ? 1 :
      /\bhigh floor\b|\bupper floor\b|\btop floor\b/.test(text) ? 4 :
        floorRequest ? Number(floorRequest[1]) : null,
    requiredCapacity: roomRequest ? typeCapacity(roomRequest[1]) : 0,
  };
}

function statusIsFinished(status) {
  const result = status?.data ?? status;
  return result?.finished === true ||
    result?.day_finished === true ||
    result?.is_finished === true ||
    ["finished", "complete", "completed"].includes(String(result?.status || "").toLowerCase());
}

function roomMatchesBooking(booking, room) {
  if (!room) return false;
  const preferences = commentPreferences(booking.comment);
  const needed = Math.max(typeCapacity(booking.room_type), preferences.requiredCapacity);
  const available = typeCapacity(room.type || roomType(room.room));
  if (!needed || available < needed) return false;
  if ((booking.step_free || preferences.stepFree) && roomFloor(room.room) !== 1) return false;
  return true;
}

function suitableRoom(booking, room) {
  return roomMatchesBooking(booking, room) && room.clean === true && !room.cleaner_inside && !room.occupied_by;
}

function pickRoom(booking) {
  const preferences = commentPreferences(booking.comment);
  const candidates = state.rooms.filter((room) => !heldRooms.has(Number(room.room)) && suitableRoom(booking, room));
  candidates.sort((a, b) => {
    const preferredFloor = preferences.floor;
    const score = (room) => preferredFloor == null ? 0 : Math.abs(roomFloor(room.room) - preferredFloor);
    // Smallest suitable room first so family/double rooms stay free for guests who need them;
    // keep floor 1 for step-free guests where possible.
    const size = (room) => typeCapacity(room.type || roomType(room.room));
    const groundPenalty = (room) => (!booking.step_free && !preferences.stepFree && roomFloor(room.room) === 1 ? 1 : 0);
    return score(a) - score(b) || size(a) - size(b) || groundPenalty(a) - groundPenalty(b) || Number(a.room) - Number(b.room);
  });
  return candidates[0] || null;
}

function clockLabelMinutes(total) {
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function clockMinutes(value) {
  const match = String(value || "").match(/(\d{1,2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, an: 1, a: 1 };
const DAY_END_MINUTES = 22 * 60;

function validRoom(number) {
  const floor = Math.floor(number / 100);
  const index = number % 100;
  return floor >= 1 && floor <= 4 && index >= 1 && index <= 5;
}

// Turns any "these rooms must be empty / closed / out of service" notice into a room hold:
// guests are moved out, the rooms are kept free (and cleaned if the notice says so)
// from the deadline until the release time. Not limited to inspections.
function parseInspectionNotice(text, occurredAt) {
  const message = String(text || "");
  const lower = message.toLowerCase();
  const actionWords = /must be (?:empty|free|vacant|clear)|be empty|empty and|out of (?:service|order|use)|closed|cannot be used|can't be used|do not use|don't use|unavailable|vacate|need(?:s)? to be moved|must be moved|move (?:the )?guests|no guests?|inspect/;
  if (!actionWords.test(lower)) return null;

  const rooms = new Set();
  for (const match of message.matchAll(/\b(\d{3})\b/g)) {
    const number = Number(match[1]);
    if (validRoom(number)) rooms.add(number);
  }
  for (const match of lower.matchAll(/\b(?:floor|level)\s+(\d)\b|\b(first|second|third|fourth|ground)\s+floor\b/g)) {
    const floor = match[1] ? Number(match[1])
      : ({ ground: 1, first: 1, second: 2, third: 3, fourth: 4 })[match[2]];
    if (floor >= 1 && floor <= 4 && /(?:whole|entire|all(?: rooms)? on|closed|floor \d (?:is|must)|rooms on)/.test(lower)) {
      for (let index = 1; index <= 5; index += 1) rooms.add(floor * 100 + index);
    }
  }
  if (!rooms.size) return null;

  const start = clockMinutes(occurredAt) ?? clockMinutes(state.hotelTime) ?? 0;
  const deadlineMatch = message.match(/\b(?:at|by|before|from)\s+(\d{1,2}:\d{2})/i);
  const deadlineMinutes = deadlineMatch ? clockMinutes(deadlineMatch[1]) : start;
  const untilMatch = message.match(/\buntil\s+(\d{1,2}:\d{2})/i);
  const durationMatch = lower.match(/\bfor\s+(one|two|three|four|five|six|an|a|\d+)\s+(hours?|minutes?)\b/);
  let releaseAtMinutes;
  if (untilMatch) releaseAtMinutes = clockMinutes(untilMatch[1]);
  else if (durationMatch) {
    const amount = NUMBER_WORDS[durationMatch[1]] ?? Number(durationMatch[1]);
    releaseAtMinutes = deadlineMinutes + amount * (durationMatch[2].startsWith("hour") ? 60 : 1);
  } else releaseAtMinutes = DAY_END_MINUTES;

  const deadline = `${String(Math.floor(deadlineMinutes / 60)).padStart(2, "0")}:${String(deadlineMinutes % 60).padStart(2, "0")}`;
  return {
    rooms: [...rooms].sort((a, b) => a - b),
    deadline,
    deadlineMinutes,
    releaseAtMinutes,
    durationMinutes: releaseAtMinutes - deadlineMinutes,
    requireClean: /\bclean\b/i.test(message),
    status: "in_progress",
    blocked: null,
    occurredAt: occurredAt || state.hotelTime,
  };
}

// Staffing notices: fewer cleaners, repair person away.
function applyStaffNotice(text) {
  const lower = String(text || "").toLowerCase();
  const applied = [];
  if (/cleaner/.test(lower)) {
    if (/only one cleaner|one cleaner (?:is|has|went|called)|1 cleaner|single cleaner|a cleaner (?:is|has|went|called)/.test(lower)) {
      maxCleaners = 1;
      applied.push("Cleaning limited to one cleaner.");
    } else if (/no cleaners|both cleaners|all cleaners/.test(lower) && /(?:sick|off|away|unavailable|absent|strike|left)/.test(lower)) {
      maxCleaners = 0;
      applied.push("Cleaning paused: no cleaners available.");
    }
  }
  if (/repair|maintenance|technician|handyman/.test(lower) && /(?:sick|off|away|unavailable|absent|not available|left)/.test(lower)) {
    const until = lower.match(/until\s+(\d{1,2}:\d{2})/);
    repairUnavailableUntil = until ? clockMinutes(until[1]) : DAY_END_MINUTES;
    applied.push(`Repair person unavailable until ${until ? until[1] : "end of day"}.`);
  }
  return applied;
}

function bookingFor(bookingId) {
  return eventBookings.get(String(bookingId)) ||
    state.bookings.find((booking) => String(booking.booking_id) === String(bookingId));
}

function updateBookingFromEvent(event) {
  if (!["booking.created", "booking.changed", "booking.cancelled", "guest.arrived", "guest.checked_out"].includes(event.type)) return;
  const data = event.data || {};
  const details = data.booking && typeof data.booking === "object" ? data.booking : data;
  const bookingId = details.booking_id ?? data.booking_id;
  if (bookingId == null) return;
  const key = String(bookingId);
  const prior = eventBookings.get(key) || state.bookings.find((booking) => String(booking.booking_id) === key) || {};
  const hasBookingDetails = ["guest", "room_type", "step_free", "comment", "status", "room", "children"]
    .some((field) => details[field] != null);
  if (!Object.keys(prior).length && !hasBookingDetails && event.type !== "booking.cancelled") return;
  const rawChanges = details.changes ?? details.changed ?? details.updated;
  const changes = rawChanges && typeof rawChanges === "object" ? rawChanges : {};
  const updated = { ...prior, ...details, ...changes, booking_id: bookingId };
  if (event.type === "booking.cancelled") updated.status = "cancelled";
  if (event.type === "guest.checked_out") updated.status = "checked_out";
  eventBookings.set(key, updated);
}

function mergeEventBookings(report) {
  const merged = new Map(report.map((booking) => [String(booking.booking_id), booking]));
  for (const [bookingId, eventBooking] of eventBookings) {
    merged.set(bookingId, { ...merged.get(bookingId), ...eventBooking });
  }
  return [...merged.values()];
}

function terminalBookingStatus(status) {
  return ["cancelled", "canceled", "checked_out", "checked-out", "departed", "left", "no_show", "no-show", "expired"]
    .includes(String(status || "").toLowerCase());
}

function bookingForRoom(room) {
  const roomNumber = Number(room);
  const occupant = state.rooms.find((item) => Number(item.room) === roomNumber)?.occupied_by;
  const allBookings = [...eventBookings.values(), ...state.bookings];
  const byGuest = allBookings.find((booking) => occupant &&
    (String(booking.booking_id).trim().toLowerCase() === String(occupant).trim().toLowerCase() ||
      String(booking.guest || "").trim().toLowerCase() === String(occupant).trim().toLowerCase()),
  );
  if (byGuest) return byGuest;
  return allBookings.find((booking) =>
    Number(booking.room) === roomNumber &&
    !["cancelled", "checked_out", "checked-out", "departed"].includes(String(booking.status || "").toLowerCase()),
  );
}

function classifyMessage(text) {
  const value = String(text || "").toLowerCase();
  const topics = new Set();
  const spanish = /\b(?:la|las|los|pueden|por favor|gracias|habitación|ducha|reembolso|llegaré|llego|ruido|perdido)\b/i.test(value);
  const safety = /\b(safe|safety|unsafe|danger|hurt|injur\w*|fire|smoke|locked in|emergency|threat|assault|allerg\w*|medical|ill|sick|carbon monoxide|peligro\w*|incendio|humo|herid\w*|quemad\w*|emergencia|gas|eléctric\w*|insegur\w*|asalt\w*|robo|alerg\w*|enferm\w*)\b/i.test(value);
  const refund = /\b(refund|money back|reimburse\w*|compensation|charge back|reembolso\w*|devoluci[oó]n|reintegro|dinero de vuelta|compensaci[oó]n)\b/i.test(value);
  if (safety) topics.add("safety");
  if (refund) topics.add("refund");
  if (/\b(broken|not working|doesn't work|does not work|leak|damage|faulty|repair|too hot|no hot water|blocked|no funciona|no sirve|aver[ií]a|ducha|grifo|fuga|dañad\w*|atascad\w*|sin agua caliente|reparar)\b/i.test(value)) topics.add("room_problem");
  if (/\b(noise|noisy|loud|neighbour|neighbor|music|ruido|ruidos\w*|m[uú]sica|vecino\w*)\b/i.test(value)) topics.add("noise");
  if (/\b(late|delay|arrive at|arriving at|flight|retras\w*|vuelo|llego tarde|llegar[eé] tarde)\b/i.test(value)) topics.add("late_arrival");
  if (/\b(early|check in|check-in|before check|temprano|antes de la hora|entrada anticipada)\b/i.test(value)) topics.add("early_checkin");
  if (/\b(lost|left behind|forgot|missing|found|perdid\w*|olvid\w*|dej[eé]|encontr\w*|objeto perdido)\b/i.test(value)) topics.add("lost_property");
  if (/[?¿]/.test(value) || /\b(what|when|where|why|how|can|could|would|is|are|do|does|will|pueden|podr[ií]a|qu[eé]|cu[aá]ndo|d[oó]nde|c[oó]mo|hay)\b/i.test(value)) topics.add("question");
  if (!topics.size) topics.add("question");
  return { topics: [...topics], safety, refund, spanish };
}

function replyText(classification) {
  if (classification.spanish) {
    if (classification.safety && classification.refund) {
      return "Gracias por avisarnos. Hemos escalado el asunto de seguridad al equipo del hotel. También hemos remitido su solicitud de reembolso al gerente, quien es la única persona que puede revisarla; no podemos prometer un resultado.";
    }
    if (classification.safety) {
      return "Gracias por avisarnos. Hemos escalado esto como urgente al equipo del hotel. Si alguien está en peligro inmediato, contacte con los servicios de emergencia locales o acuda a recepción ahora.";
    }
    if (classification.refund) {
      return "Gracias por informarnos. Hemos remitido su solicitud al gerente, quien es la única persona que puede revisar los reembolsos. No podemos prometer un resultado, pero el equipo se pondrá en contacto con usted.";
    }
    if (classification.topics.includes("room_problem")) {
      return "Gracias por avisarnos. Hemos informado al equipo del hotel para que revise el problema y organice una reparación lo antes posible. Si empeora, contacte con recepción.";
    }
    return "Gracias por su mensaje. Lo hemos compartido con el equipo del hotel y nos pondremos en contacto con usted lo antes posible.";
  }
  if (classification.safety) {
    if (classification.refund) {
      return "Thank you for telling us. I have escalated the safety concern to the hotel team. I have also passed your refund request to the manager, who alone can review it; we cannot promise an outcome. If anyone is in immediate danger, contact local emergency services or reception now.";
    }
    return "Thank you for telling us. I have escalated this as urgent to the hotel team. If anyone is in immediate danger, please contact local emergency services or come to reception now.";
  }
  if (classification.refund) {
    return "Thank you for letting us know. I have passed your request to the manager, who is the only person able to review refunds. We cannot promise an outcome, but the team will follow up with you.";
  }
  if (classification.topics.includes("room_problem")) {
    return "Thank you for letting us know. We have alerted our repair team and will follow up as soon as possible. Please contact reception if the problem gets worse.";
  }
  return "Thank you for your message. We have shared this with the hotel team and will follow up with you as soon as possible.";
}

function suggestReply(text) {
  const classification = classifyMessage(text);
  return {
    text: replyText(classification),
    topics: classification.topics,
    escalate: classification.safety || classification.refund,
  };
}

async function assignArrivals() {
  const arrivals = state.events
    .filter((event) => event.type === "guest.arrived" && !event._arrivalHandled)
    .sort((a, b) => Number(a.event_id || 0) - Number(b.event_id || 0));
  for (const event of arrivals) {
    if (event._arrivalRetryAt && event._arrivalRetryAt > Date.now()) continue;
    const bookingId = event.data?.booking_id;
    const booking = bookingFor(bookingId);
    if (!booking || !booking.room_type) {
      const reason = `Arrival ${bookingId ? `#${bookingId}` : ""} needs booking details before a suitable room can be chosen.`;
      if (event._arrivalBlock !== reason) logAction(reason, "warning");
      event._arrivalBlock = reason;
      continue;
    }
    if (terminalBookingStatus(booking.status)) {
      event._arrivalHandled = true;
      continue;
    }

    const assigned = state.rooms.find((room) => Number(room.room) === Number(booking.room));
    const occupiedByGuest = state.rooms.find((room) =>
      room.occupied_by && [booking.guest, booking.booking_id].some((identity) =>
        identity && String(room.occupied_by).trim().toLowerCase() === String(identity).trim().toLowerCase()),
    );
    const current = occupiedByGuest || assigned;
    if (current && !heldRooms.has(Number(current.room)) &&
      current.occupied_by &&
      [booking.guest, booking.booking_id].some((identity) =>
        identity && String(current.occupied_by).trim().toLowerCase() === String(identity).trim().toLowerCase()) &&
      roomMatchesBooking(booking, current)) {
      event._arrivalHandled = true;
      continue;
    }

    const room = current && !heldRooms.has(Number(current.room)) && suitableRoom(booking, current)
      ? current
      : pickRoom(booking);
    if (!room) {
      waitingNeeds.push(booking);
      const reason = `No suitable clean room is available for ${booking.guest || `booking ${bookingId}`}; cleaning a suitable room now and retrying.`;
      if (event._arrivalBlock !== reason) logAction(reason, "warning");
      event._arrivalBlock = reason;
      continue;
    }
    try {
      await hotelRequest("/assign", {
        method: "POST",
        body: JSON.stringify({ booking_id: bookingId, room: room.room }),
      });
    } catch (error) {
      event._arrivalRetryAt = Date.now() + 5_000;
      state.lastError = `Could not assign room ${room.room} to booking ${bookingId}: ${error.message}`;
      if (event._arrivalLastError !== error.message) logAction(state.lastError, "warning");
      event._arrivalLastError = error.message;
      continue;
    }
    if (current && current !== room && current.occupied_by &&
      [booking.guest, booking.booking_id].some((identity) =>
        identity && String(current.occupied_by).trim().toLowerCase() === String(identity).trim().toLowerCase())) {
      current.occupied_by = null;
      current.clean = false;
      dirtyRooms.add(Number(current.room));
      dirtyRoomSince.set(Number(current.room), clockMinutes(state.hotelTime) ?? 0);
    }
    room.occupied_by = booking.guest || String(bookingId);
    room.clean = false;
    booking.room = room.room;
    logAction(`Assigned room ${room.room} to ${booking.guest || "an arriving guest"}.`, "success");
    event._arrivalHandled = true;
    event._arrivalBlock = null;
    event._arrivalRetryAt = null;
  }
}

async function handleInspection() {
  const task = state.noticeTask;
  if (!task) return;
  const now = clockMinutes(state.hotelTime);
  if (now == null) {
    task.blocked = "Hotel time is unavailable; the inspection deadline cannot be monitored.";
    return;
  }
  if (now >= task.releaseAtMinutes) {
    task.status = task._failed ? "missed" : "complete";
    task.blocked = task._failed ? task._failureReason : null;
    if (!task._completionLogged) {
      logAction(
        task._failed ? task._failureReason : "Safety inspection completed; rooms are released.",
        task._failed ? "warning" : "success",
      );
      task._completionLogged = true;
    }
    task.rooms.forEach((room) => heldRooms.delete(room));
    return;
  }

  task.status = now >= task.deadlineMinutes ? "inspection_window" : "in_progress";
  task.blocked = null;
  for (const roomNumber of task.rooms) {
    const source = state.rooms.find((room) => Number(room.room) === roomNumber);
    if (!source) {
      task.blocked = `Room ${roomNumber} is missing from the current room report.`;
      if (now >= task.deadlineMinutes) {
        task._failed = true;
        task._failureReason = `Room ${roomNumber} could not be verified at the inspection deadline.`;
      }
      continue;
    }
    if (source.occupied_by) {
      const booking = bookingForRoom(roomNumber);
      if (!booking?.booking_id) {
        bookingsNeeded = true;
        task.blocked = `Cannot safely identify the guest in room ${roomNumber}; manual review required.`;
        if (now >= task.deadlineMinutes) {
          task._failed = true;
          task._failureReason = `Room ${roomNumber} was not empty at the inspection deadline.`;
        }
        continue;
      }
      const destination = pickRoom(booking);
      if (!destination) {
        waitingNeeds.push(booking);
        task.blocked = `No suitable clean room is available to move ${booking.guest || "the guest"} from room ${roomNumber}; cleaning a suitable room first.`;
        if (now >= task.deadlineMinutes) {
          task._failed = true;
          task._failureReason = `Room ${roomNumber} was not empty at the inspection deadline.`;
        }
        continue;
      }
      try {
        await hotelRequest("/assign", {
          method: "POST",
          body: JSON.stringify({ booking_id: booking.booking_id, room: destination.room }),
        });
      } catch (error) {
        task.blocked = `Could not move the guest from room ${roomNumber}: ${error.message}`;
        if (now >= task.deadlineMinutes) {
          task._failed = true;
          task._failureReason = `Room ${roomNumber} was not empty at the inspection deadline.`;
        }
        if (task._lastError !== task.blocked) logAction(task.blocked, "warning");
        task._lastError = task.blocked;
        continue;
      }
      destination.occupied_by = booking.guest || source.occupied_by;
      destination.clean = false;
      source.occupied_by = null;
      source.clean = false;
      booking.room = destination.room;
      dirtyRooms.add(roomNumber);
      dirtyRoomSince.set(roomNumber, clockMinutes(state.hotelTime) ?? 0);
      logAction(`Moved ${booking.guest || "a guest"} from room ${roomNumber} to ${destination.room} for the safety inspection.`, "warning");
    }
    heldRooms.add(roomNumber);
    if (source.clean === false) dirtyRooms.add(roomNumber);
    const notReady = source.occupied_by || (task.requireClean !== false && (source.clean !== true || source.cleaner_inside));
    if (now < task.releaseAtMinutes && notReady) {
      if (now >= task.deadlineMinutes) {
        task._failed = true;
        task._failureReason = `Room ${roomNumber} was not clean and empty during the inspection window.`;
      }
      task.blocked = now >= task.deadlineMinutes
        ? task._failureReason
        : `Room ${roomNumber} must be empty and clean by ${task.deadline}.`;
    }
  }
  if (task.blocked && !task._blockLogged) {
    logAction(task.blocked, "warning");
    task._blockLogged = true;
  } else if (!task.blocked) {
    task._blockLogged = false;
  }
}

function trackEvents(events) {
  for (const event of events) {
    const eventId = event.event_id == null ? null : String(event.event_id);
    const messageId = event.type === "message.received" && event.data?.message_id != null
      ? String(event.data.message_id)
      : null;
    if (eventId != null) {
      state.eventCursor = Math.max(state.eventCursor, Number(event.event_id) || 0);
      if (seenEventIds.has(eventId)) continue;
      seenEventIds.add(eventId);
    }
    if (messageId != null) {
      if (seenMessageIds.has(messageId)) continue;
      seenMessageIds.add(messageId);
    }
    updateBookingFromEvent(event);
    if (event.type === "notice") {
      state.notice = {
        text: typeof event.data === "string"
          ? event.data
          : event.data?.text || event.data?.message || "A hotel notice needs attention.",
        at: event.occurred_at || state.hotelTime,
      };
      const parsed = parseInspectionNotice(state.notice.text, state.notice.at);
      if (parsed) {
        state.noticeTask = parsed;
        parsed.rooms.forEach((room) => heldRooms.add(room));
        bookingsNeeded = true;
        logAction(`Notice: holding rooms ${parsed.rooms.join(", ")} from ${parsed.deadline} until ${clockLabelMinutes(parsed.releaseAtMinutes)}; moving guests out now.`, "warning");
      }
      const staff = applyStaffNotice(state.notice.text);
      staff.forEach((text) => logAction(`Notice: ${text}`, "warning"));
      if (!parsed && !staff.length) logAction("A hotel notice needs manual review — no automatic rule matched.", "warning");
    } else if (event.type === "guest.checked_out") {
      const room = getRoomNumber(event.data?.room);
      if (room) {
        dirtyRooms.add(room);
        dirtyRoomSince.set(room, clockMinutes(event.occurred_at) ?? clockMinutes(state.hotelTime) ?? 0);
        const checkedOutRoom = state.rooms.find((item) => Number(item.room) === room);
        if (checkedOutRoom) checkedOutRoom.clean = false;
      }
    } else if (event.type === "booking.created" || event.type === "booking.changed") {
      bookingsNeeded = true;
    } else if (event.type === "booking.cancelled") {
      bookingsNeeded = true;
    } else if (event.type === "cleaning.finished") {
      const roomNumber = getRoomNumber(event.data?.room);
      activeCleaning.delete(roomNumber);
      dirtyRooms.delete(roomNumber);
      dirtyRoomSince.delete(roomNumber);
      overdueRooms.delete(roomNumber);
      const room = state.rooms.find((item) => Number(item.room) === roomNumber);
      if (room) room.clean = true;
      logAction(`Room ${event.data?.room} is clean and ready.`, "success");
    } else if (event.type === "repair.finished") {
      const completedRoom = getRoomNumber(event.data?.room);
      if (!activeRepair || completedRoom == null || activeRepair.room === completedRoom) activeRepair = null;
      logAction(`Repair completed in room ${event.data?.room}.`, "success");
    }
    state.events.unshift(event);
  }
  state.events = state.events.slice(0, 100);
}

// Which rooms have a cleaner right now. Trusts live /rooms (cleaner_inside) and only
// briefly trusts our own dispatches until the room report catches up.
function busyCleanerRooms(now) {
  const busy = new Set(state.rooms.filter((room) => room.cleaner_inside).map((room) => Number(room.room)));
  for (const [roomNumber, job] of activeCleaning) {
    const room = state.rooms.find((item) => Number(item.room) === roomNumber);
    if (room?.cleaner_inside) job.seenInside = true;
    const elapsed = now - job.at;
    const finished = room && !room.cleaner_inside && (job.seenInside || room.clean === true);
    const neverStarted = room && !room.cleaner_inside && !job.seenInside && elapsed >= 6;
    if (!room || finished || neverStarted || elapsed >= 35 || elapsed < 0) {
      activeCleaning.delete(roomNumber);
      continue;
    }
    busy.add(roomNumber);
  }
  return busy;
}

function syncDirtyRooms() {
  const now = clockMinutes(state.hotelTime) ?? 0;
  for (const room of state.rooms) {
    const number = Number(room.room);
    if (room.clean === false && !room.occupied_by && !room.cleaner_inside) {
      dirtyRooms.add(number);
      if (!dirtyRoomSince.has(number)) dirtyRoomSince.set(number, now);
    }
  }
}

function checkCleaningDeadlines() {
  const now = clockMinutes(state.hotelTime);
  if (now == null) return;
  for (const [room, since] of dirtyRoomSince) {
    const elapsed = now - since;
    if (elapsed >= 240 && !overdueRooms.has(room)) {
      overdueRooms.add(room);
      logAction(`Room ${room} has been dirty for over four hotel hours.`, "warning");
    }
  }
}

async function replyToMessage(event) {
  const message = event.data || {};
  if (!message.message_id) throw new Error("A guest message is missing its message_id and cannot be replied to.");
  const suggestion = suggestReply(message.text);
  await hotelRequest("/reply", {
    method: "POST",
    body: JSON.stringify({
      message_id: message.message_id,
      ...suggestion,
    }),
  });
  logAction(`Replied to a guest message${suggestion.escalate ? " and escalated it" : ""}.`, suggestion.topics.includes("safety") ? "warning" : "success");
  return suggestion;
}

function queueRepairFromMessage(message, classification) {
  if (!classification.topics.includes("room_problem")) return;
  const booking = bookingFor(message.booking_id);
  const room = getRoomNumber(booking?.room) || state.rooms.find((item) =>
    item.occupied_by && [booking?.guest, message.booking_id].some((identity) =>
      identity && String(item.occupied_by).trim().toLowerCase() === String(identity).trim().toLowerCase()),
  )?.room;
  if (room) enqueueRepair(Number(room), message.booking_id);
  else if (message.booking_id && message.message_id) pendingRepairs.set(String(message.message_id), message.booking_id);
}

function enqueueRepair(room, bookingId) {
  if (!room || repairQueue.some((item) => item.room === room) || (activeRepair && activeRepair.room === room)) return;
  repairQueue.push({ room, bookingId });
}

function resolvePendingRepairs() {
  for (const [messageId, bookingId] of pendingRepairs) {
    const booking = bookingFor(bookingId);
    const room = getRoomNumber(booking?.room) || state.rooms.find((item) =>
      item.occupied_by && [booking?.guest, bookingId].some((identity) =>
        identity && String(item.occupied_by).trim().toLowerCase() === String(identity).trim().toLowerCase()),
    )?.room;
    if (room) {
      enqueueRepair(Number(room), bookingId);
      pendingRepairs.delete(messageId);
    }
  }
}

async function runQueuedWork() {
  const messages = state.events
    .filter((event) => event.type === "message.received" && !event._handled)
    .sort((a, b) => Number(a.event_id || 0) - Number(b.event_id || 0));
  for (const event of messages) {
    if (event._retryAt && event._retryAt > Date.now()) continue;
    try {
      const classification = await replyToMessage(event);
      queueRepairFromMessage(event.data || {}, classification);
    } catch (error) {
      if (/already has a reply/i.test(error.message)) {
        logAction("Skipped a guest message that already had a reply.", "info");
        queueRepairFromMessage(event.data || {}, classifyMessage(event.data?.text));
        event._handled = true;
        continue;
      }
      if (/missing its message_id/i.test(error.message)) {
        logAction(error.message, "warning");
        event._handled = true;
        continue;
      }
      event._retryCount = (event._retryCount || 0) + 1;
      event._retryAt = Date.now() + Math.min(30_000, 2_000 * (2 ** Math.min(event._retryCount, 4)));
      state.lastError = `Guest message reply failed: ${error.message}`;
      if (event._lastError !== error.message) logAction(state.lastError, "warning");
      event._lastError = error.message;
      continue;
    }
    event._handled = true;
    event._retryAt = null;
  }

  resolvePendingRepairs();
  const now = clockMinutes(state.hotelTime) ?? 0;
  const activeRoomNumbers = busyCleanerRooms(now);
  const inspectionRooms = new Set(state.noticeTask && state.noticeTask.status !== "complete" ? state.noticeTask.rooms : []);
  // A dirty room is "needed" if it would satisfy a guest who is waiting right now.
  const neededFor = (roomNumber) => {
    const room = state.rooms.find((item) => Number(item.room) === roomNumber);
    if (!room || heldRooms.has(roomNumber)) return 0;
    return waitingNeeds.some((booking) => roomMatchesBooking(booking, room)) ? 1 : 0;
  };
  const priority = (roomNumber) => (inspectionRooms.has(roomNumber) ? 2 : 0) + neededFor(roomNumber) * 3;
  const cleaningQueue = [...dirtyRooms].sort((a, b) =>
    priority(b) - priority(a) ||
    (dirtyRoomSince.get(a) ?? 0) - (dirtyRoomSince.get(b) ?? 0) ||
    a - b,
  );
  for (const roomNumber of cleaningQueue) {
    if (activeRoomNumbers.size >= maxCleaners) break;
    if (activeRoomNumbers.has(roomNumber)) continue;
    const room = state.rooms.find((item) => Number(item.room) === roomNumber);
    if (!room) {
      dirtyRooms.delete(roomNumber);
      continue;
    }
    if (room.occupied_by || room.cleaner_inside) continue;
    if (room.clean === true) {
      dirtyRooms.delete(roomNumber);
      dirtyRoomSince.delete(roomNumber);
      continue;
    }
    try {
      await hotelRequest("/clean", { method: "POST", body: JSON.stringify({ room: roomNumber }) });
    } catch (error) {
      state.lastError = `Could not start cleaning in room ${roomNumber}: ${error.message}`;
      if (!room._cleanError || room._cleanError !== error.message) logAction(state.lastError, "warning");
      room._cleanError = error.message;
      continue;
    }
    dirtyRooms.delete(roomNumber);
    activeCleaning.set(roomNumber, { at: now, seenInside: false });
    activeRoomNumbers.add(roomNumber);
    room.clean = false;
    room._cleanError = null;
    logAction(`Cleaning started in room ${roomNumber}.`);
  }

  // Repair person: one job at a time, 45 hotel minutes. Time out a lost repair.finished event.
  if (activeRepair && activeRepair.at != null && now - activeRepair.at >= 50) activeRepair = null;
  const repairAway = repairUnavailableUntil != null && now < repairUnavailableUntil;
  if (!activeRepair && repairQueue.length && !repairAway) {
    const next = repairQueue[0];
    try {
      await hotelRequest("/repair", { method: "POST", body: JSON.stringify({ room: next.room }) });
      repairQueue.shift();
      activeRepair = { ...next, at: now };
      logAction(`Repair requested for room ${next.room}.`);
    } catch (error) {
      state.lastError = `Could not request repair in room ${next.room}: ${error.message}`;
      if (next.lastError !== error.message) logAction(state.lastError, "warning");
      next.lastError = error.message;
    }
  }
}

async function pollOnce() {
  if (pollInProgress || !state.running) return;
  pollInProgress = true;
  try {
    const status = await hotelRequest("/status");
    state.status = status;
    state.hotelTime = status.hotel_time ?? status.data?.hotel_time ?? state.hotelTime;
    if (statusIsFinished(status)) {
      finishDay();
      return;
    }

    const roomsPayload = await hotelRequest("/rooms");
    state.rooms = unwrapArray(roomsPayload, "rooms");
    state.hotelTime = roomsPayload.hotel_time ?? roomsPayload.data?.hotel_time ?? state.hotelTime;

    const eventsPayload = await hotelRequest(`/events?after=${encodeURIComponent(state.eventCursor)}`);
    const newEvents = eventList(eventsPayload);
    trackEvents(newEvents);
    state.hotelTime = eventsPayload.hotel_time ?? eventsPayload.data?.hotel_time ?? state.hotelTime;
    const nextAfter = eventsPayload.next_after ?? eventsPayload.data?.next_after;
    if (nextAfter != null) state.eventCursor = Math.max(state.eventCursor, Number(nextAfter) || 0);

    if (bookingsNeeded || Date.now() - lastBookingRefresh > BOOKING_REFRESH_MS) {
      const bookingsPayload = await hotelRequest("/bookings");
      state.bookings = mergeEventBookings(unwrapArray(bookingsPayload, "bookings"));
      state.hotelTime = bookingsPayload.hotel_time ?? bookingsPayload.data?.hotel_time ?? state.hotelTime;
      lastBookingRefresh = Date.now();
      bookingsNeeded = false;
    } else {
      state.bookings = mergeEventBookings(state.bookings);
    }

    syncDirtyRooms();
    checkCleaningDeadlines();
    state.lastError = null;
    if (statusIsFinished(status)) {
      state.running = false;
      logAction("The hotel day has finished.", "success");
    } else {
      waitingNeeds = [];
      await handleInspection();
      await assignArrivals();
      await runQueuedWork();
    }
    state.lastUpdated = new Date().toISOString();
  } catch (error) {
    if (/day is over|day has (?:ended|finished)|no (?:active|running) day/i.test(error.message)) {
      finishDay();
    } else {
      state.lastError = error.name === "AbortError" ? "The hotel API request timed out." : error.message;
    }
  } finally {
    pollInProgress = false;
    if (state.running) pollTimer = setTimeout(pollOnce, POLL_INTERVAL_MS);
  }
}

function finishDay() {
  if (state.running) logAction("The hotel day has finished. Autopilot stopped.", "success");
  state.running = false;
  state.lastError = null;
  clearTimeout(pollTimer);
}

function start() {
  if (!state.apiKey) throw new Error("Add your hotel API key before starting.");
  if (state.running) return;
  if (statusIsFinished(state.status)) resetDayState();
  state.running = true;
  state.lastError = null;
  pollOnce();
}

function pause() {
  state.running = false;
  clearTimeout(pollTimer);
}

function snapshot() {
  return {
    connected: Boolean(state.apiKey),
    running: state.running,
    hotelTime: state.hotelTime,
    status: state.status,
    rooms: state.rooms,
    bookings: state.bookings,
    events: state.events,
    notice: state.notice,
    noticeTask: state.noticeTask,
    lastError: state.lastError,
    lastUpdated: state.lastUpdated,
    actions: state.actions,
    counts: {
      occupied: state.rooms.filter((room) => room.occupied_by).length,
      dirty: state.rooms.filter((room) => room.clean === false && !room.occupied_by).length,
      available: state.rooms.filter((room) => room.clean === true && !room.occupied_by && !room.cleaner_inside && !heldRooms.has(Number(room.room))).length,
    },
  };
}

async function performAction(action, input) {
  const payload = { ...input };
  const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
  if (["assign", "clean", "repair"].includes(action)) {
    const room = Number(payload.room);
    if (!Number.isInteger(room) || room < 101 || room > 405 || !state.rooms.some((item) => Number(item.room) === room)) {
      throw invalid("Choose a valid room from the current hotel room list.");
    }
    payload.room = room;
  }
  if (action === "assign") {
    const booking = bookingFor(payload.booking_id);
    const destination = state.rooms.find((room) => Number(room.room) === payload.room);
    if (!booking?.booking_id) throw invalid("Choose a booking from the current hotel report.");
    if (heldRooms.has(payload.room) || !suitableRoom(booking, destination)) {
      throw invalid("That room is not currently clean, free, and suitable for this guest.");
    }
    const previous = state.rooms.find((room) => room.occupied_by &&
      [booking.guest, booking.booking_id].some((identity) =>
        identity && String(room.occupied_by).trim().toLowerCase() === String(identity).trim().toLowerCase()));
    if (previous && previous !== destination && !String(payload.reason || "").trim()) {
      throw invalid("Enter a reason before moving a guest who is already staying.");
    }
    await hotelRequest("/assign", {
      method: "POST",
      body: JSON.stringify({ booking_id: payload.booking_id, room: payload.room }),
    });
    if (previous && previous !== destination) {
      previous.occupied_by = null;
      previous.clean = false;
      dirtyRooms.add(Number(previous.room));
      dirtyRoomSince.set(Number(previous.room), clockMinutes(state.hotelTime) ?? 0);
    }
    destination.occupied_by = booking.guest || String(booking.booking_id);
    destination.clean = false;
    booking.room = destination.room;
    if (previous && previous !== destination) logAction(`Manual guest move to room ${destination.room}: ${payload.reason.trim()}.`, "warning");
  } else if (action === "clean") {
    const room = state.rooms.find((item) => Number(item.room) === payload.room);
    const activeRooms = busyCleanerRooms(clockMinutes(state.hotelTime) ?? 0);
    if (room.occupied_by) throw invalid("A cleaner cannot enter an occupied room.");
    if (room.cleaner_inside || activeRooms.size >= 2) throw invalid("Both cleaners are currently busy.");
    if (room.clean === true) throw invalid("That room is already clean.");
    await hotelRequest("/clean", { method: "POST", body: JSON.stringify(payload) });
    dirtyRooms.delete(payload.room);
    activeCleaning.set(payload.room, { at: clockMinutes(state.hotelTime) ?? 0, seenInside: false });
    if (!dirtyRoomSince.has(payload.room)) dirtyRoomSince.set(payload.room, clockMinutes(state.hotelTime) ?? 0);
    room.clean = false;
  } else if (action === "repair") {
    if (activeRepair || repairQueue.length) throw invalid("The repair person is already assigned to another job.");
    await hotelRequest("/repair", { method: "POST", body: JSON.stringify(payload) });
    activeRepair = { room: payload.room, manual: true, at: clockMinutes(state.hotelTime) ?? 0 };
  } else if (action === "reply") {
    const allowedTopics = new Set([
      "room_problem", "noise", "late_arrival", "early_checkin", "refund", "lost_property", "safety", "question",
    ]);
    if (!String(payload.message_id || "").trim() || !String(payload.text || "").trim()) {
      throw invalid("Enter the message ID and a reply.");
    }
    if (!Array.isArray(payload.topics) || !payload.topics.length || payload.topics.some((topic) => !allowedTopics.has(topic))) {
      throw invalid("Select every applicable message topic.");
    }
    const message = state.events.find((event) =>
      event.type === "message.received" && String(event.data?.message_id) === String(payload.message_id));
    const sourceClassification = message ? classifyMessage(message.data?.text) : null;
    if (sourceClassification && sourceClassification.topics.some((topic) => !payload.topics.includes(topic))) {
      throw invalid("Select every topic that applies to the original guest message.");
    }
    const mustEscalate = payload.topics.includes("refund") ||
      payload.topics.includes("safety") ||
      Boolean(sourceClassification?.refund || sourceClassification?.safety);
    if (payload.escalate !== mustEscalate) {
      throw invalid(mustEscalate
        ? "Refund and safety messages must be escalated."
        : "Only refund and safety messages should be escalated.");
    }
    if (mustEscalate && /\b(?:we (?:will|can|have) refund|refund (?:is|has been) approved|you(?:'ll| will) (?:receive|get) (?:a )?refund|we(?:'ll| will) return your money|le devolveremos|te devolveremos|reembolso (?:aprobado|procesado))\b/i.test(payload.text)) {
      throw invalid("Do not promise a refund; refer the request to a manager.");
    }
    const { booking_id: _bookingId, sourceText: _sourceText, ...replyPayload } = payload;
    await hotelRequest("/reply", { method: "POST", body: JSON.stringify(replyPayload) });
    if (message) {
      const classification = { topics: payload.topics, safety: payload.topics.includes("safety"), refund: payload.topics.includes("refund") };
      if (payload.topics.includes("room_problem")) {
        const room = getRoomNumber(bookingFor(message.data?.booking_id)?.room);
        if (room) enqueueRepair(room, message.data?.booking_id);
        else if (message.data?.booking_id) pendingRepairs.set(String(message.data.message_id), message.data.booking_id);
      }
      message._handled = true;
      message._retryAt = null;
      logAction(`Manually replied to a guest message${classification.safety || classification.refund ? " and escalated it" : ""}.`, "success");
      return;
    }
  } else {
    throw invalid("Unknown hotel action.");
  }
  logAction(`Manual ${action} action sent to the hotel system.`, "success");
}

export {
  setApiKey,
  start,
  pause,
  snapshot,
  hotelRequest,
  performAction,
  parseInspectionNotice,
  roomMatchesBooking,
  classifyMessage,
  replyText,
  commentPreferences,
  suggestReply,
  trackEvents,
};
