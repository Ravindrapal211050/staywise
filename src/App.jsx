import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity, ArrowDownToLine, ArrowUpRight, BedDouble, Bell, Check,
  CircleHelp, Clock3, DoorOpen, KeyRound, LoaderCircle, LockKeyhole, MessageSquare,
  Pause, Play, RefreshCw, ShieldAlert, Sparkles, Wrench, X,
} from "lucide-react";

const initialState = {
  connected: false, running: false, hotelTime: null, status: null, rooms: [],
  bookings: [], events: [], notice: null, lastError: null, actions: [],
  counts: { occupied: 0, dirty: 0, available: 0 },
};

// Served locally, the dashboard talks to its own server. Served from GitHub Pages,
// it talks to the agent running on this computer (npm start → port 3001).
const LOCAL_HOSTS = ["localhost", "127.0.0.1"];
const API_BASE = LOCAL_HOSTS.includes(window.location.hostname) ? "" : "http://127.0.0.1:3001";

async function request(path, options) {
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: { "Content-Type": "application/json", ...options?.headers },
    });
  } catch {
    throw new Error(API_BASE
      ? "Cannot reach the local agent. Run `npm start` in the project folder, then refresh."
      : "Cannot reach the local server.");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Something went wrong.");
  return result;
}

function displayTime(value) {
  if (!value) return "--:--";
  const match = String(value).match(/(\d{1,2}:\d{2})/);
  return match ? match[1] : value;
}

function clockLabel(totalMinutes) {
  if (totalMinutes == null) return "";
  return `${String(Math.floor(totalMinutes / 60) % 24).padStart(2, "0")}:${String(totalMinutes % 60).padStart(2, "0")}`;
}

function roomStatus(room) {
  if (room.cleaner_inside) return { text: "Being cleaned", className: "cleaning" };
  if (room.occupied_by) return { text: room.occupied_by, className: "occupied" };
  if (room.clean === false) return { text: "Needs cleaning", className: "dirty" };
  return { text: "Ready", className: "ready" };
}

function eventTitle(event) {
  const data = event.data || {};
  const names = {
    "booking.created": `New booking${data.guest ? ` · ${data.guest}` : ""}`,
    "booking.changed": `Booking updated${data.booking_id ? ` · #${data.booking_id}` : ""}`,
    "booking.cancelled": `Booking cancelled${data.booking_id ? ` · #${data.booking_id}` : ""}`,
    "guest.arrived": `Guest arrived${data.guest ? ` · ${data.guest}` : ""}`,
    "guest.checked_out": `Guest checked out${data.room ? ` · room ${data.room}` : ""}`,
    "message.received": "New guest message",
    "cleaning.finished": `Room ${data.room} cleaned`,
    "repair.finished": `Room ${data.room} repair completed`,
    notice: data.text || "Hotel notice",
  };
  return names[event.type] || event.type?.replaceAll(".", " ") || "Hotel update";
}

function App() {
  const [data, setData] = useState(initialState);
  const [apiKey, setApiKey] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [modal, setModal] = useState("");
  const [actionForm, setActionForm] = useState({});

  const refresh = useCallback(async () => {
    try {
      const fresh = await request("/api/local/state");
      setData(fresh);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [refresh]);

  const orderedRooms = useMemo(
    () => [...data.rooms].sort((a, b) => Number(b.room) - Number(a.room)),
    [data.rooms],
  );
  const pendingArrivals = data.bookings.filter((booking) =>
    ["arriving", "confirmed", "booked"].includes(String(booking.status || "").toLowerCase()) &&
    !booking.room,
  ).length;
  const guestMessages = useMemo(
    () => {
      const seen = new Set();
      return data.events
        .filter((event) => event.type === "message.received")
        .filter((event) => {
          const messageId = event.data?.message_id;
          if (messageId == null) return true;
          if (seen.has(String(messageId))) return false;
          seen.add(String(messageId));
          return true;
        })
        .slice(0, 20);
    },
    [data.events],
  );
  const unansweredMessages = guestMessages.filter((event) => !event._handled).length;

  async function connect(event) {
    event.preventDefault();
    setConnecting(true);
    setError("");
    try {
      await request("/api/local/connect", {
        method: "POST",
        body: JSON.stringify({ apiKey }),
      });
      setApiKey("");
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setConnecting(false);
    }
  }

  async function toggleRun() {
    setBusy(true);
    setError("");
    try {
      await request(`/api/local/${data.running ? "pause" : "start"}`, { method: "POST" });
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function submitAction(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await request(`/api/local/action/${modal}`, {
        method: "POST",
        body: JSON.stringify(actionForm),
      });
      setActionForm({});
      setModal("");
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function openReply(messageEvent) {
    const message = messageEvent?.data || {};
    setBusy(true);
    setError("");
    try {
      const suggestion = message.text
        ? await request("/api/local/suggest-reply", {
          method: "POST",
          body: JSON.stringify({ text: message.text }),
        })
        : { text: "", topics: ["question"], escalate: false };
      setActionForm({
        message_id: message.message_id || "",
        booking_id: message.booking_id || "",
        sourceText: message.text || "",
        text: suggestion.text,
        topics: suggestion.topics,
        escalate: suggestion.escalate,
      });
      setModal("reply");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function toggleReplyTopic(topic, checked) {
    const topics = checked
      ? [...new Set([...(actionForm.topics || []), topic])]
      : (actionForm.topics || []).filter((item) => item !== topic);
    if (!topics.length) topics.push("question");
    setActionForm({
      ...actionForm,
      topics,
      escalate: topics.includes("safety") || topics.includes("refund"),
    });
  }

  const eventIcons = {
    "guest.arrived": DoorOpen,
    "guest.checked_out": ArrowDownToLine,
    "message.received": MessageSquare,
    "booking.created": BedDouble,
    notice: ShieldAlert,
    "cleaning.finished": Sparkles,
    "repair.finished": Wrench,
  };
  const topicOptions = [
    ["room_problem", "Room problem"],
    ["noise", "Noise"],
    ["late_arrival", "Late arrival"],
    ["early_checkin", "Early check-in"],
    ["refund", "Refund"],
    ["lost_property", "Lost property"],
    ["safety", "Safety"],
    ["question", "Question"],
  ];
  const modalTitles = {
    notice: "Review hotel notice",
    assign: "Assign a room",
    clean: "Request room cleaning",
    repair: "Request a repair",
    reply: "Reply to guest",
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Staywise home">
          <span className="brand-mark"><BedDouble size={20} strokeWidth={2.2} /></span>
          <span>staywise<span className="brand-dot">.</span></span>
        </a>
        <div className="topbar-right">
          <span className={`connection-pill ${data.connected ? "is-connected" : ""}`}>
            <span className="connection-dot" />{data.connected ? "System connected" : "Not connected"}
          </span>
          <button className="icon-button" aria-label="Refresh dashboard" onClick={refresh}><RefreshCw size={17} /></button>
          <div className="avatar">OP</div>
        </div>
      </header>

      <div className="page-content">
        <section className="page-heading">
          <div>
            <div className="eyebrow"><span className="eyebrow-line" />HOTEL OPERATIONS</div>
            <h1>Good morning, operator<span className="heading-period">.</span></h1>
            <p className="page-subtitle">A clear view of your hotel, and everything that needs doing.</p>
          </div>
          <div className="heading-date"><span className="live-dot" />LIVE DAY <span className="date-divider" /> {new Date().toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}</div>
        </section>

        {error && <div className="error-banner"><CircleHelp size={17} /><span>{error}</span><button onClick={() => setError("")} aria-label="Dismiss error"><X size={15} /></button></div>}
        {data.lastError && <div className="error-banner"><CircleHelp size={17} /><span>{data.lastError}</span><button onClick={refresh} aria-label="Refresh"><RefreshCw size={15} /></button></div>}

        {!data.connected && (
          <form className="connect-banner" onSubmit={connect}>
            <div className="connect-icon"><KeyRound size={20} /></div>
            <div className="connect-copy"><strong>Connect your hotel system</strong><span>Your API key stays on this computer and is never shown in the dashboard.</span></div>
            <input aria-label="Hotel API key" type="password" autoComplete="off" placeholder="Paste hotel API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            <button className="button button-dark" disabled={connecting || !apiKey.trim()}>{connecting ? <LoaderCircle className="spin" size={16} /> : "Connect"} <ArrowUpRight size={15} /></button>
          </form>
        )}

        {data.notice && (
          <section className="notice-banner">
            <div className="notice-icon"><Bell size={20} /></div>
            <div className="notice-copy"><span className="notice-label">ACTION REQUIRED · HOTEL NOTICE</span><strong>{data.notice.text}</strong><span className={`notice-deadline ${data.noticeTask?.blocked || data.noticeTask?.status === "missed" ? "notice-blocked" : ""}`}>{data.noticeTask?.status === "complete"
              ? `Completed · rooms held until ${clockLabel(data.noticeTask.releaseAtMinutes)}`
              : data.noticeTask?.status === "missed"
                ? `Inspection deadline missed · ${data.noticeTask.blocked || "review the inspection outcome"}`
                : data.noticeTask
                  ? `Rooms ${data.noticeTask.rooms.join(", ")} · clear by ${data.noticeTask.deadline} and hold until ${clockLabel(data.noticeTask.releaseAtMinutes)}${data.noticeTask.blocked ? ` · ${data.noticeTask.blocked}` : ""}`
                  : "This notice needs review; no automatic rule matched it."}</span></div>
            <button className="notice-action" onClick={() => { setModal("notice"); setActionForm({}); }}>Review notice <ArrowUpRight size={15} /></button>
          </section>
        )}

        <section className="metrics-grid" aria-label="Hotel overview">
          <Metric icon={BedDouble} label="OCCUPIED ROOMS" value={data.counts.occupied} detail="of 20 rooms" color="blue" />
          <Metric icon={Sparkles} label="READY TO ARRIVE" value={data.counts.available} detail={`${pendingArrivals} guests expected`} color="green" />
          <Metric icon={RefreshCw} label="NEEDS ATTENTION" value={data.counts.dirty} detail="rooms to clean" color="amber" />
          <Metric icon={MessageSquare} label="GUEST MESSAGES" value={guestMessages.length} detail={`${unansweredMessages} need a reply`} color="violet" />
        </section>

        <div className="main-grid">
          <section className="panel rooms-panel">
            <div className="panel-heading">
              <div><div className="section-kicker">YOUR PROPERTY</div><h2>Room overview <span className="heading-count">{data.rooms.length || 20}</span></h2></div>
              <div className="room-key"><span><i className="key-ready" />Ready</span><span><i className="key-occupied" />Occupied</span><span><i className="key-dirty" />Needs cleaning</span></div>
            </div>
            <div className="floor-labels"><span>FLOOR</span><span>ROOMS</span></div>
            <div className="floor-groups">
              {[4, 3, 2, 1].map((floor) => {
                const rooms = orderedRooms.filter((room) => Math.floor(Number(room.room) / 100) === floor);
                return (
                  <div className="floor-row" key={floor}>
                    <div className="floor-number"><strong>{floor}</strong><span>FLOOR</span></div>
                    <div className="room-cards">
                      {rooms.length ? rooms.map((room) => {
                        const status = roomStatus(room);
                        return (
                          <button key={room.room} className={`room-card ${status.className}`} title={`Room ${room.room} · ${status.text}`} onClick={() => { setModal("assign"); setActionForm({ room: room.room, booking_id: "" }); }}>
                            <span className="room-number">{room.room}</span>
                            <span className="room-state">{status.className === "occupied" ? status.text : status.text}</span>
                          </button>
                        );
                      }) : [1, 2, 3, 4, 5].map((room) => <div key={room} className="room-card placeholder"><span className="room-number">{floor}0{room}</span><span className="room-state">Waiting for data</span></div>)}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="rooms-footer"><span><LockKeyhole size={14} /> Room assignments follow guest preferences and accessibility needs.</span><button className="text-button" onClick={() => { setModal("assign"); setActionForm({}); }}>Assign a room <ArrowUpRight size={14} /></button></div>
          </section>

          <aside className="side-column">
            <section className="panel day-panel">
              <div className="day-top"><div className="section-kicker">TODAY AT THE HOTEL</div><span className={`day-status ${data.running ? "running" : ""}`}><span />{data.running ? "AUTOPILOT ON" : "AUTOPILOT OFF"}</span></div>
              <div className="hotel-clock">{displayTime(data.hotelTime)}<span>hotel time</span></div>
              <div className="day-progress"><span style={{ width: `${Math.min(100, Math.max(0, ((Number(displayTime(data.hotelTime)?.slice(0, 2)) - 6) * 60 + Number(displayTime(data.hotelTime)?.slice(3, 5))) / 960 * 100))}%` }} /></div>
              <div className="day-time-labels"><span>06:00</span><span>22:00</span></div>
              <button className={`button run-button ${data.running ? "button-pause" : "button-primary"}`} onClick={toggleRun} disabled={busy || !data.connected}>
                {busy ? <LoaderCircle className="spin" size={17} /> : data.running ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}
                {data.running ? "Pause autopilot" : "Start autopilot"}
              </button>
              <p className="run-caption">{data.running ? "Handling arrivals, cleaning & messages" : "Connect the system, then start your day"}</p>
              <div className="day-divider" />
              <div className="quick-actions">
                <button onClick={() => { setModal("clean"); setActionForm({}); }}><Sparkles size={16} />Clean a room<ArrowUpRight size={14} /></button>
                <button onClick={() => { setModal("repair"); setActionForm({}); }}><Wrench size={16} />Request a repair<ArrowUpRight size={14} /></button>
              </div>
            </section>

            <section className="panel activity-panel">
              <div className="panel-heading compact"><div><div className="section-kicker">LIVE FEED</div><h2>What just happened</h2></div><span className="activity-live"><i />LIVE</span></div>
              <div className="activity-list">
                {data.events.length ? data.events.slice(0, 7).map((event, index) => {
                  const Icon = eventIcons[event.type] || Activity;
                  return <div className="activity-item" key={`${event.event_id ?? index}-${index}`}><div className={`activity-icon ${event.type === "notice" ? "alert" : ""}`}><Icon size={15} /></div><div className="activity-text"><strong>{eventTitle(event)}</strong><span>{event.occurred_at || ""}{event.data?.text ? ` · ${event.data.text}` : ""}</span></div></div>;
                }) : <div className="empty-activity"><span className="empty-icon"><Activity size={19} /></span><strong>All quiet for now</strong><span>New arrivals and updates will appear here.</span></div>}
              </div>
              <div className="agent-actions">
                <div className="section-kicker">AUTOPILOT ACTIONS</div>
                {data.actions.length ? data.actions.slice(0, 5).map((action) => (
                  <div className="agent-action" key={action.id}>
                    <span className={`agent-action-icon ${action.kind || "info"}`}>{action.kind === "success" ? <Check size={13} /> : action.kind === "warning" ? <ShieldAlert size={13} /> : <Sparkles size={13} />}</span>
                    <span>{action.text}</span>
                    <time>{action.at || ""}</time>
                  </div>
                )) : <p className="no-actions">Actions the autopilot takes will show here.</p>}
              </div>
            </section>
          </aside>
        </div>

        <section className="panel inbox-panel">
          <div className="panel-heading">
            <div><div className="section-kicker">GUEST CARE</div><h2>Message inbox <span className="heading-count">{unansweredMessages} open</span></h2></div>
            <span className="refresh-note"><MessageSquare size={14} /> Safety: 30 min · other replies: 2 hours</span>
          </div>
          {guestMessages.length ? (
            <div className="inbox-list">
              {guestMessages.map((event, index) => {
                const message = event.data || {};
                const booking = data.bookings.find((item) => String(item.booking_id) === String(message.booking_id));
                return (
                  <article className="inbox-message" key={`${message.message_id || event.event_id || "message"}-${index}`}>
                    <div className="inbox-message-icon"><MessageSquare size={16} /></div>
                    <div className="inbox-message-body">
                      <div className="inbox-message-meta"><strong>{booking?.guest || `Booking ${message.booking_id || "unknown"}`}</strong><span>{event.occurred_at || "Today"}</span></div>
                      <p>{message.text || "Message text unavailable."}</p>
                    </div>
                    {event._handled
                      ? <span className="reply-status"><Check size={13} /> Replied</span>
                      : <button className="inbox-reply" onClick={() => openReply(event)} disabled={busy || !message.message_id}>Reply <ArrowUpRight size={14} /></button>}
                  </article>
                );
              })}
            </div>
          ) : <div className="bookings-empty"><MessageSquare size={19} /><span>No guest messages yet. New requests will appear here.</span></div>}
        </section>

        <section className="panel bookings-panel">
          <div className="panel-heading">
            <div><div className="section-kicker">GUESTS & STAYS</div><h2>Booking report</h2></div>
            <span className="refresh-note"><Clock3 size={14} /> Updated by hotel system hourly</span>
          </div>
          {data.bookings.length ? (
            <div className="table-scroll"><table><thead><tr><th>GUEST</th><th>BOOKING</th><th>ROOM TYPE</th><th>ARRIVAL / DEPARTURE</th><th>STATUS</th><th>ROOM</th></tr></thead><tbody>
              {data.bookings.slice(0, 12).map((booking) => <tr key={booking.booking_id}><td><strong>{booking.guest || "Guest"}</strong>{booking.step_free && <span className="accessible-tag">STEP-FREE</span>}{booking.comment && <span className="comment-note">{booking.comment}</span>}</td><td>#{booking.booking_id}</td><td className="capitalize">{booking.room_type || "—"}</td><td>{booking.arrival_time || booking.checkout_due || "—"}</td><td><span className={`booking-status ${String(booking.status || "").toLowerCase()}`}>{booking.status || "—"}</span></td><td>{booking.room || <span className="unassigned">Unassigned</span>}</td></tr>)}
            </tbody></table></div>
          ) : <div className="bookings-empty"><BedDouble size={19} /><span>{data.connected ? "Booking report will appear after the first sync." : "Connect your hotel system to see today’s bookings."}</span></div>}
        </section>

        <footer className="footer"><span>STAYWISE OPERATIONS</span><span>{data.lastUpdated ? `Last synced ${new Date(data.lastUpdated).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Waiting for hotel system"}</span></footer>
      </div>

      {modal && <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setModal(""); }}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <button className="modal-close" onClick={() => setModal("")} aria-label="Close"><X size={18} /></button>
        <div className="modal-symbol">{modal === "notice" ? <ShieldAlert size={20} /> : modal === "clean" ? <Sparkles size={20} /> : modal === "repair" ? <Wrench size={20} /> : modal === "reply" ? <MessageSquare size={20} /> : <DoorOpen size={20} />}</div>
        <div className="section-kicker">HOTEL OPERATIONS</div>
        <h2 id="modal-title">{modalTitles[modal]}</h2>
        {modal === "notice" && <>
          <div className="modal-notice">{data.notice?.text}<p>{data.noticeTask?.blocked || "No automatic rule matched this notice. Review it and use an action below; closing this panel does not resolve it."}</p></div>
          <div className="notice-tools">
            <button onClick={() => { setModal("assign"); setActionForm({}); }}><DoorOpen size={16} />Assign / move a guest</button>
            <button onClick={() => { setModal("clean"); setActionForm({}); }}><Sparkles size={16} />Clean a room</button>
            <button onClick={() => { setModal("repair"); setActionForm({}); }}><Wrench size={16} />Request a repair</button>
          </div>
          <button className="button button-secondary form-submit" onClick={() => setModal("")}>Close and keep monitoring</button>
        </>}
        {modal === "reply" && <form onSubmit={submitAction} className="action-form">
          {actionForm.sourceText && <div className="guest-message-quote"><span>GUEST MESSAGE</span><p>{actionForm.sourceText}</p></div>}
          <label>Message ID<input required value={actionForm.message_id || ""} onChange={(e) => setActionForm({ ...actionForm, message_id: e.target.value })} placeholder="Message ID" /></label>
          <label>Your reply<textarea required rows={4} value={actionForm.text || ""} onChange={(e) => setActionForm({ ...actionForm, text: e.target.value })} placeholder="Write a helpful reply" /></label>
          <fieldset className="topic-picker"><legend>Topics that apply</legend>{topicOptions.map(([value, label]) => <label key={value}><input type="checkbox" checked={(actionForm.topics || []).includes(value)} onChange={(e) => toggleReplyTopic(value, e.target.checked)} />{label}</label>)}</fieldset>
          <div className={`escalation-note ${actionForm.escalate ? "required" : ""}`}><ShieldAlert size={15} />{actionForm.escalate ? "This reply will be escalated to a manager." : "No escalation required for the selected topics."}</div>
          <button className="button button-primary form-submit" disabled={busy || !data.connected}>{busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}Send reply</button>
        </form>}
        {modal !== "notice" && modal !== "reply" && <form onSubmit={submitAction} className="action-form">
          {modal === "assign" && <>
            <label>Booking ID<input required value={actionForm.booking_id || ""} onChange={(e) => setActionForm({ ...actionForm, booking_id: e.target.value })} placeholder="e.g. B12345" /></label>
            <label>Room number<input required value={actionForm.room || ""} onChange={(e) => setActionForm({ ...actionForm, room: e.target.value })} placeholder="e.g. 304" /></label>
            <label>Reason for move <span className="field-hint">Required when moving a guest already in-house.</span><textarea rows={2} value={actionForm.reason || ""} onChange={(e) => setActionForm({ ...actionForm, reason: e.target.value })} placeholder="e.g. safety inspection" /></label>
          </>}
          {(modal === "clean" || modal === "repair") && <label>Room number<input required value={actionForm.room || ""} onChange={(e) => setActionForm({ ...actionForm, room: e.target.value })} placeholder="e.g. 304" /></label>}
          <button className="button button-primary form-submit" disabled={busy || !data.connected}>{busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}{modal === "assign" ? "Assign room" : modal === "clean" ? "Start cleaning" : "Request repair"}</button>
        </form>}
      </section></div>}
    </main>
  );
}

function Metric({ icon: Icon, label, value, detail, color }) {
  return <article className={`metric-card metric-${color}`}><div className="metric-top"><span className="metric-icon"><Icon size={17} /></span><span className="metric-label">{label}</span></div><div className="metric-bottom"><strong>{value}</strong><span>{detail}</span></div></article>;
}

export default App;
