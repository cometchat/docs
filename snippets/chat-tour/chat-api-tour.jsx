// Chat API tour (chat-tour.mdx): every step runs a real call with the CometChat JavaScript SDK
// against the app below and the live preview on the right renders what came back.
//
// Mintlify keeps only exported names from a snippet, so the configuration and constants live
// inside the component.
export const ChatApiTour = () => {
  // ─── Configuration ──────────────────────────────────────────────────────────────────────────────
  // Fill these in with the demo app and how visitors sign in. Until they are set, the tour shows a
  // "not configured yet" notice and runs nothing.
  //   appId       Dashboard → your app → Credentials → App ID
  //   region      "us", "eu" or "in" (the region shown next to the App ID)
  //   authToken   an auth token for the demo user of a dedicated demo app. Visitors share this user,
  //               and each try gets its own private group.
  //   sessionUrl  optional, takes over from authToken when set: the tour session endpoint
  //               (POST /tour/session on the docs MCP server). It holds the app's REST API key,
  //               creates a separate demo user for each visitor and returns { uid, authToken, expiresAt }.
  // The demo app needs these turned on for every step to show its full result: Link Preview and
  // Polls extensions, and an AI Moderation rule that blocks profanity (step 8). Without them the
  // steps still run and their notes explain what is missing.
  const TOUR_CONFIG = {
    appId: "27078320d708146d",
    region: "us",
    authToken: "cometchat-uid-1_17978802343cd6ec62a93cc50ed6d23e642b416d",
    sessionUrl: "",
  };

  const SDK_VERSION = "4.3.1";
  const SDK_URL = `https://cdn.jsdelivr.net/npm/@cometchat/chat-sdk-javascript@${SDK_VERSION}/CometChat.js`;
  const LISTENER_ID = "cometchat-api-tour-preview";
  const EVENTS_LISTENER_ID = "api-tour";
  const REACTIONS = ["❤️", "👍", "😂", "😮"];
  // Progress is saved in the browser so a refresh picks up where the visitor left off.
  const STORAGE_KEY = `cometchat-api-tour:chat:${TOUR_CONFIG.appId}`;
  const CLEANUP_KEY = `cometchat-api-tour:cleanup:${TOUR_CONFIG.appId}`;
  // This browser's own demo user, from the session service. Kept until shortly before it expires.
  const SESSION_KEY = `cometchat-api-tour:session:${TOUR_CONFIG.appId}`;
  const RESTARTS_KEY = `cometchat-api-tour:restarts:${TOUR_CONFIG.appId}`;
  // Which demo user the configured auth token signed in last time (a hash of the token, never the
  // token), so an SDK session that is still there can be reused instead of logging in again.
  const LOGIN_KEY = `cometchat-api-tour:login:${TOUR_CONFIG.appId}`;
  const SAVE_TTL_MS = 24 * 60 * 60 * 1000;
  const HIDDEN_GRACE_MS = 45 * 1000; // how long a hidden tab stays signed in
  // Usage limits for the shared demo: free-text messages per try, and restarts per minute.
  const MAX_COMPOSER_MESSAGES = 20;
  const MAX_RESTARTS_PER_MINUTE = 3;
  const SHARED_NOTE = "Shared demo: everyone trying the tour signs in as the same demo user on a dedicated demo app, so don't type anything private.";
  const useSessions = !!TOUR_CONFIG.sessionUrl && !/^YOUR_/.test(TOUR_CONFIG.sessionUrl);
  const configured =
    !!TOUR_CONFIG.appId && !/^YOUR_/.test(TOUR_CONFIG.appId) &&
    !!TOUR_CONFIG.region && !/^YOUR_/.test(TOUR_CONFIG.region) &&
    (useSessions || (!!TOUR_CONFIG.authToken && !/^YOUR_/.test(TOUR_CONFIG.authToken)));

  const open = true; // the tour is the page itself (API Tour tab), not an overlay
  const [pageHeight, setPageHeight] = useState(null);
  const [pageOffset, setPageOffset] = useState(0);
  const [step, setStep] = useState(0);
  const [results, setResults] = useState({}); // stepId -> { status, ms, response, error, note }
  const [connection, setConnection] = useState("offline"); // offline | connecting | connected
  const [me, setMe] = useState(null);
  const [group, setGroup] = useState(null);
  const [messages, setMessages] = useState({}); // id -> view model
  const messagesRef = useRef({});
  messagesRef.current = messages;
  const [threadOf, setThreadOf] = useState(null);
  const [reaction, setReaction] = useState(REACTIONS[0]);
  const [events, setEvents] = useState([]);
  const [listening, setListening] = useState(false);
  const listeningRef = useRef(false);
  listeningRef.current = listening;
  const [mobileTab, setMobileTab] = useState("code");
  const [copied, setCopied] = useState("");
  const [draft, setDraft] = useState("");
  const [composerSent, setComposerSent] = useState(0); // free-text messages sent in this try
  const [restartWait, setRestartWait] = useState(false); // restarted too often: wait a moment
  const restartTimes = useRef([]);

  const sdk = useRef(null);
  const guidRef = useRef("tour-" + Math.random().toString(36).slice(2, 10));
  const firstMessageId = useRef(null);
  const [hydrated, setHydrated] = useState(false);
  const threadParentRef = useRef(null);
  const eventSeq = useRef(0);
  const moderationWaiters = useRef({});
  const statusRef = useRef({});
  const groupRef = useRef(null);
  const typingTimer = useRef(null);
  const listRef = useRef(null);
  const running = useRef({});
  const pageRef = useRef(null);
  const netEntries = useRef([]); // recent CometChat API requests, from the browser's resource timing
  const stepsRef = useRef(null);

  const guid = guidRef.current;
  const cfg = TOUR_CONFIG;

  // ── helpers ──────────────────────────────────────────────────────────────────────────────────
  const loadSdk = () => {
    if (window.CometChat) return Promise.resolve(window.CometChat);
    if (window.__cometchatTourSdk) return window.__cometchatTourSdk;
    window.__cometchatTourSdk = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = SDK_URL;
      s.async = true;
      s.onload = () => (window.CometChat ? resolve(window.CometChat) : reject(new Error("The CometChat SDK loaded but did not register window.CometChat.")));
      s.onerror = () => {
        window.__cometchatTourSdk = null;
        reject(new Error("Could not load the CometChat SDK from " + SDK_URL));
      };
      document.head.appendChild(s);
    });
    return window.__cometchatTourSdk;
  };

  const linkPreviewOf = (m) => {
    const meta = (m.getMetadata && m.getMetadata()) || {};
    const ext = meta["@injected"] && meta["@injected"].extensions;
    const lp = ext && ext["link-preview"] && ext["link-preview"].links && ext["link-preview"].links[0];
    return lp ? { title: lp.title, description: lp.description, image: lp.image, url: lp.url } : null;
  };

  const pollOf = (m) => {
    if (!m.getType || m.getType() !== "extension_poll") return null;
    const data = (m.getCustomData && m.getCustomData()) || {};
    const meta = (m.getMetadata && m.getMetadata()) || {};
    const ext = meta["@injected"] && meta["@injected"].extensions;
    const results = ext && ext.polls && ext.polls.results;
    const options = Object.keys(data.options || {}).map((key) => ({
      key,
      text: data.options[key],
      count: (results && results.options && results.options[key] && results.options[key].count) || 0,
    }));
    return { id: data.id, question: data.question, options, total: (results && results.total) || 0 };
  };

  const toView = (m, prev) => {
    const reactions = m.getReactions ? m.getReactions().map((r) => ({ reaction: r.getReaction(), count: r.getCount(), mine: r.getReactedByMe() })) : [];
    const id = String(m.getId());
    const status = m.getModerationStatus ? m.getModerationStatus() : undefined;
    const sender = m.getSender && m.getSender();
    return {
      id,
      type: m.getType ? m.getType() : "text",
      text: m.getText ? m.getText() : "",
      senderName: sender ? sender.getName() : "",
      mine: !!(sender && sender.getUid() === statusRef.current.uid),
      parentId: m.getParentMessageId && m.getParentMessageId() ? String(m.getParentMessageId()) : null,
      replyCount: Math.max((m.getReplyCount && m.getReplyCount()) || 0, (prev && prev.replyCount) || 0),
      linkPreview: linkPreviewOf(m) || (prev && prev.linkPreview) || null,
      reactions: reactions.length ? reactions : (prev && prev.reactions) || [],
      poll: pollOf(m) || (prev && prev.poll) || null,
      moderation: statusRef.current[id] || status || (prev && prev.moderation) || null,
      sentAt: (m.getSentAt && m.getSentAt()) || Math.floor(Date.now() / 1000),
    };
  };

  const upsert = (m) => {
    if (!m || !m.getId) return;
    setMessages((all) => {
      const id = String(m.getId());
      return { ...all, [id]: toView(m, all[id]) };
    });
  };

  const forThisGroup = (m) => m && m.getReceiverType && m.getReceiverType() === "group" && m.getReceiverId && m.getReceiverId() === guidRef.current;

  const logEvent = (name, detail) => {
    eventSeq.current += 1;
    const key = eventSeq.current;
    setEvents((list) => [{ key, name, detail, at: new Date().toLocaleTimeString() }, ...list].slice(0, 50));
  };

  // The listener step 7 registers. It only feeds the event log; the preview has its own listener.
  const addTourListener = (CC) => {
    CC.removeMessageListener(EVENTS_LISTENER_ID);
    CC.addMessageListener(
      EVENTS_LISTENER_ID,
      new CC.MessageListener({
        onTextMessageReceived: (m) => forThisGroup(m) && logEvent("onTextMessageReceived", `"${m.getText()}" from ${m.getSender().getName()}`),
        onCustomMessageReceived: (m) => forThisGroup(m) && logEvent("onCustomMessageReceived", `${m.getType()} message ${m.getId()}`),
        onMessageEdited: (m) => {
          if (!forThisGroup(m)) return;
          const poll = pollOf(m);
          logEvent("onMessageEdited", poll ? `poll results: ${poll.options.map((o) => `${o.text} ${o.count}`).join(", ")}` : `message ${m.getId()} edited`);
        },
        onMessageModerated: (m) => forThisGroup(m) && logEvent("onMessageModerated", `message ${m.getId()} is ${m.getModerationStatus()}`),
        onTypingStarted: (t) => t.getReceiverId() === guidRef.current && logEvent("onTypingStarted", `${t.getSender().getName()} is typing`),
        onMessageReactionAdded: (r) => {
          const reaction = r.getReaction && r.getReaction();
          const emoji = reaction && reaction.getReaction ? reaction.getReaction() : "";
          logEvent("onMessageReactionAdded", `${emoji} on message ${r.getMessageId ? r.getMessageId() : ""}`);
        },
      })
    );
  };

  const waitForModeration = (id, timeoutMs) =>
    new Promise((resolve) => {
      if (statusRef.current[id] && statusRef.current[id] !== "pending") return resolve(statusRef.current[id]);
      const t = setTimeout(() => {
        delete moderationWaiters.current[id];
        resolve(statusRef.current[id] || "pending");
      }, timeoutMs);
      moderationWaiters.current[id] = (status) => {
        clearTimeout(t);
        delete moderationWaiters.current[id];
        resolve(status);
      };
    });

  const applyModeration = (id, status) => {
    if (!status || statusRef.current[id] === status) return;
    statusRef.current[id] = status;
    setMessages((all) => (all[id] ? { ...all, [id]: { ...all[id], moderation: status } } : all));
    if (status !== "pending" && moderationWaiters.current[id]) moderationWaiters.current[id](status);
  };

  // onMessageModerated is the source of truth; if it has not arrived after a few seconds, read the
  // message once more so the preview never stays stuck on "pending".
  const readJson = (key, fallback) => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  };
  const writeJson = (key, value) => {
    try {
      if (value == null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      /* storage full or blocked: the tour still works, it just won't resume */
    }
  };

  // Groups from earlier tries that could not be deleted at the time (no connection yet).
  const queueGroupDelete = (g) => {
    if (!g) return;
    const list = readJson(CLEANUP_KEY, []);
    if (!list.includes(g)) writeJson(CLEANUP_KEY, [...list, g].slice(-20));
  };
  const flushGroupDeletes = (CC) => {
    const list = readJson(CLEANUP_KEY, []).filter((g) => g !== guidRef.current);
    writeJson(CLEANUP_KEY, null);
    list.forEach((g) =>
      Promise.resolve()
        .then(() => CC.deleteGroup(g))
        .catch(() => {})
    );
  };

  // This visitor's demo user. With a session service each browser gets its own user, so visitors
  // never share a user, its groups or its messages, and the server removes tour users after a day.
  // Without one, visitors share the demo user from authToken.
  const getSession = async (renew) => {
    if (!useSessions) return { authToken: cfg.authToken, fromCache: false };
    const saved = readJson(SESSION_KEY, null);
    if (!renew && saved && saved.uid && saved.authToken && saved.expiresAt - Date.now() > 10 * 60 * 1000) return { ...saved, fromCache: true };
    writeJson(SESSION_KEY, null);
    const res = await fetch(cfg.sessionUrl, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (!res.ok) {
      const err = new Error(res.status === 429 ? "Too many tour sessions from this network. Try again in an hour." : "The tour could not start a session. Try again in a moment.");
      err.code = res.status === 429 ? "TOUR_RATE_LIMITED" : "TOUR_SESSION_FAILED";
      throw err;
    }
    const s = await res.json();
    if (!s || !s.uid || !s.authToken) throw Object.assign(new Error("The tour could not start a session."), { code: "TOUR_SESSION_FAILED" });
    const session = { uid: s.uid, authToken: s.authToken, expiresAt: Number(s.expiresAt) || Date.now() + 12 * 60 * 60 * 1000 };
    writeJson(SESSION_KEY, session);
    return session;
  };

  // Connection lifecycle. The page logs the demo user in when it opens (no WebSocket yet), step 1
  // opens the WebSocket with CometChat.connect(), and leaving the page or switching to another tab
  // disconnects and logs out. Coming back logs in again and, once step 1 has run, reconnects.
  // With a session service the login waits for step 1, so page views alone don't create users.
  const loginRef = useRef(null); // the login in flight
  const loginEpoch = useRef(0); // the epoch that login started in
  const logoutRef = useRef(null); // the logout in flight
  const userRef = useRef(null); // the logged-in demo user, null while logged out
  const epochRef = useRef(0); // bumped on every logout, so a login that finishes late is undone
  const wantSocket = useRef(false); // step 1 has run in this try: keep the WebSocket open while visible
  const offlinePending = useRef(false); // the tab was hidden while a step ran: log out once it ends
  const savedUid = useRef(null); // the demo user saved progress belongs to, until the first login checks it

  const tokenKey = (t) => {
    let h = 0;
    for (let i = 0; i < (t || "").length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return String(h);
  };

  const ensureLogin = () => {
    if (userRef.current) return Promise.resolve(userRef.current);
    if (loginRef.current) {
      if (loginEpoch.current === epochRef.current) return loginRef.current;
      // That login started before the visitor left and will undo itself: wait for it, then log in
      // again, unless the visitor has left again in the meantime.
      const want = epochRef.current;
      return loginRef.current
        .catch(() => {})
        .then(() => {
          if (want !== epochRef.current) throw Object.assign(new Error("The tour was paused while signing in."), { code: "TOUR_PAUSED" });
          return ensureLogin();
        });
    }
    const epoch = epochRef.current;
    loginEpoch.current = epoch;
    const attempt = (async () => {
      if (logoutRef.current) await logoutRef.current; // never log in while a logout is in flight
      const CC = await loadSdk();
      // autoEstablishSocketConnection(false): login doesn't open the WebSocket; step 1 does.
      await CC.init(cfg.appId, new CC.AppSettingsBuilder().setRegion(cfg.region).autoEstablishSocketConnection(false).build());
      sdk.current = CC;
      attachListeners(CC);
      // Already logged in (a session the SDK kept, for example after the tab was closed before the
      // logout finished)? Reuse it when it is the demo user this page would sign in anyway.
      let user = null;
      const existing = await CC.getLoggedinUser();
      if (existing) {
        let expected = null;
        if (useSessions) {
          const saved = readJson(SESSION_KEY, null);
          if (saved && saved.uid && saved.expiresAt - Date.now() > 10 * 60 * 1000) expected = saved.uid;
        } else {
          const last = readJson(LOGIN_KEY, null);
          if (last && last.token === tokenKey(cfg.authToken)) expected = last.uid;
        }
        if (expected && existing.getUid() === expected) {
          // The SDK only checks local storage: make one signed-in call to be sure the session still works.
          try {
            await CC.getUser(existing.getUid());
            user = existing;
          } catch (e) {
            await CC.logout().catch(() => {}); // revoked token or removed user: log in again below
          }
        } else {
          await CC.logout(); // someone else's session: sign in as the demo user instead
        }
      }
      let cached = false;
      if (!user) try {
        const session = await getSession(false);
        cached = !!session.fromCache;
        user = await CC.login(session.authToken);
      } catch (e) {
        // Only a saved session gets a second try: a user minted just now is not replaced.
        if (!cached || (e && /^TOUR_/.test(e.code || ""))) throw e;
        // The saved demo user was removed by the server's cleanup or its token is no longer valid:
        // this browser starts over with a new demo user.
        user = await CC.login((await getSession(true)).authToken);
      }
      if (!useSessions) writeJson(LOGIN_KEY, { token: tokenKey(cfg.authToken), uid: user.getUid() });
      if (epoch !== epochRef.current) {
        // The visitor left or switched tabs while this login ran.
        await CC.logout().catch(() => {});
        throw Object.assign(new Error("The tour was paused while signing in."), { code: "TOUR_PAUSED" });
      }
      statusRef.current.uid = user.getUid();
      userRef.current = user;
      flushGroupDeletes(CC);
      if (savedUid.current) {
        // A new demo user replaced the one the saved progress belongs to (it expired): its group
        // is gone too, so start over.
        const changed = savedUid.current !== user.getUid();
        savedUid.current = null;
        if (changed) restart(); // also stops ensureOnline reconnecting the old try (wantSocket = false)
      }
      return user;
    })();
    loginRef.current = attempt;
    const clear = () => {
      if (loginRef.current === attempt) loginRef.current = null;
    };
    attempt.then(clear, clear);
    return attempt;
  };

  // Open the WebSocket and wait until it is connected. Resolves with the time it took.
  const connectSocket = async () => {
    await ensureLogin();
    const CC = sdk.current;
    attachListeners(CC);
    if (CC.getConnectionStatus() === CC.CONNECTION_STATUS.CONNECTED) {
      setConnection("connected");
      return 0;
    }
    setConnection("connecting");
    const epoch = epochRef.current;
    const t0 = performance.now();
    CC.connect();
    for (let waited = 0; CC.getConnectionStatus() !== CC.CONNECTION_STATUS.CONNECTED; waited += 100) {
      if (epoch !== epochRef.current) throw Object.assign(new Error("The tour was paused while connecting."), { code: "TOUR_PAUSED" });
      if (waited >= 15000) {
        setConnection("offline");
        throw Object.assign(new Error("The WebSocket did not connect in time."), { code: "TOUR_SOCKET_TIMEOUT" });
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    setConnection("connected");
    return Math.round(performance.now() - t0);
  };

  // Log in, plus the WebSocket once step 1 has run. Every step and preview action goes through this,
  // so a visitor who comes back to the tab carries on where they were.
  const ensureOnline = async () => {
    const user = await ensureLogin();
    if (wantSocket.current) {
      await connectSocket();
      if (listeningRef.current) addTourListener(sdk.current);
    }
    return user;
  };

  // Disconnect and log out: the visitor left the page or switched to another tab.
  const goOffline = (force) => {
    if (!force && Object.values(running.current).some(Boolean)) {
      offlinePending.current = true; // finish the running step first
      return;
    }
    offlinePending.current = false;
    epochRef.current += 1;
    const CC = sdk.current;
    const wasIn = !!userRef.current;
    userRef.current = null;
    clearTimeout(typingTimer.current);
    setConnection("offline");
    if (!CC) return;
    try {
      CC.disconnect(); // a socket that is still opening is closed by the logout below
    } catch (e) {
      /* not connected */
    }
    if (wasIn) {
      const out = CC.logout().catch(() => {});
      logoutRef.current = out;
      out.then(() => {
        if (logoutRef.current === out) logoutRef.current = null;
      });
    }
  };

  const checkModerationLater = (id) => {
    [4000, 9000, 16000].forEach((ms) =>
      setTimeout(async () => {
        if (statusRef.current[id] !== "pending" || !sdk.current) return; // also false after a restart
        try {
          const m = await sdk.current.getMessageDetails(id);
          applyModeration(id, m.getModerationStatus && m.getModerationStatus());
        } catch (e) {
          /* best effort */
        }
      }, ms)
    );
  };

  // Right after approval the server can still refuse replies and reactions to the message for a
  // moment (ERR_MESSAGE_NO_ACCESS), so retry those a few times before giving up.
  const retryNoAccess = async (fn) => {
    const delays = [600, 1000, 1500, 2500, 4000];
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (!e || e.code !== "ERR_MESSAGE_NO_ACCESS" || i >= delays.length) throw e;
        await new Promise((r) => setTimeout(r, delays[i]));
      }
    }
  };

  const rememberStatus = (m) => {
    const id = String(m.getId());
    const status = m.getModerationStatus ? m.getModerationStatus() : undefined;
    if (status && !statusRef.current[id]) {
      statusRef.current[id] = status;
      if (status === "pending") checkModerationLater(id);
    }
    return status;
  };

  const attachListeners = (CC) => {
    CC.removeMessageListener(LISTENER_ID);
    CC.addMessageListener(
      LISTENER_ID,
      new CC.MessageListener({
        onTextMessageReceived: (m) => {
          if (!forThisGroup(m)) return;
          upsert(m);
        },
        onCustomMessageReceived: (m) => {
          if (!forThisGroup(m)) return;
          upsert(m);
        },
        onMessageEdited: (m) => {
          if (!forThisGroup(m)) return;
          upsert(m);
        },
        onMessageModerated: (m) => {
          if (!forThisGroup(m)) return;
          const id = String(m.getId());
          const status = m.getModerationStatus();
          applyModeration(id, status);
        },
      })
    );
    CC.removeConnectionListener && CC.removeConnectionListener(LISTENER_ID);
    CC.addConnectionListener(
      LISTENER_ID,
      new CC.ConnectionListener({
        onConnected: () => setConnection("connected"),
        inConnecting: () => setConnection("connecting"),
        onDisconnected: () => setConnection("offline"),
      })
    );
  };

  // ── steps ────────────────────────────────────────────────────────────────────────────────────
  const firstId = firstMessageId.current || "message.getId()";
  const steps = [
    {
      id: "connect",
      nav: "Connect",
      docs: [
        { label: "Authentication", href: "/sdk/javascript/authentication-overview" },
        { label: "Setup", href: "/sdk/javascript/setup-sdk" },
      ],
      title: "Connect a user",
      body: (
        <>
        {!useSessions && <p className="cct-shared-note" role="note">{SHARED_NOTE}</p>}
        <p>
          Everything starts with the SDK. <code>CometChat.init</code> points it at your app and region, and <code>CometChat.login</code> authenticates a user. With <code>autoEstablishSocketConnection(false)</code> you decide when the WebSocket that delivers real-time events opens: <code>CometChat.connect()</code> opens it and <code>CometChat.disconnect()</code> closes it. This page signs the demo user in {useSessions ? "when you run this step" : "when it opens"} and connects when you run this step. It disconnects and signs out when you leave the page or spend a while on another tab, and picks up again when you come back.
        </p>
        </>
      ),
      file: "connect.js",
      run: "Connect",
      code: () =>
        `await CometChat.init(
  "${cfg.appId}",
  new CometChat.AppSettingsBuilder()
    .setRegion("${cfg.region}")
    .autoEstablishSocketConnection(false) // you open the WebSocket yourself
    .build(),
);

// Your backend creates the user's auth token with your REST API key
// (POST /v3/users/{uid}/auth_tokens), so the key never reaches the client.
const { authToken } = await fetch("/api/chat-token").then((r) => r.json());
const user = await CometChat.login(authToken);

// Open the WebSocket. Call CometChat.disconnect() when the user leaves.
CometChat.connect();`,
      note: useSessions
        ? "This tour gives you your own demo user, created for this browser by a small backend that holds the REST API key. Nobody else sees your groups or messages, and the demo user is deleted after a day."
        : "This tour signs in a demo user on a dedicated demo app. In your app, your backend creates auth tokens with the REST API key, so the key never reaches the client.",
      exec: async () => {
        const user = await ensureLogin();
        wantSocket.current = true;
        const ms = await connectSocket();
        setMe({ uid: user.getUid(), name: user.getName(), avatar: user.getAvatar && user.getAvatar() });
        return {
          response: { uid: user.getUid(), name: user.getName(), role: user.getRole && user.getRole(), connection: sdk.current.getConnectionStatus() },
          note: null,
          ms,
          msTitle: "Time to open the WebSocket connection.",
        };
      },
      onError: () => setConnection("offline"),
    },
    {
      id: "group",
      nav: "Create a group",
      docs: [{ label: "Create a group", href: "/sdk/javascript/create-group" }],
      title: "Create a group",
      body: (
        <>
          <p>Groups hold messages and members. Give each one a GUID, a name and a type: public groups are open to anyone, password groups need the password, and private groups are invite-only. {useSessions ? "The tour uses a private group, so only you can see it." : "The tour uses a private group, but everyone trying the tour signs in as the same demo user, so don't type anything private."}</p>
          <p>The description is shown by the UI Kits, and anything in <code>metadata</code>, like <code>topic</code> here, is stored with the group as custom data.</p>
        </>
      ),
      file: "group.js",
      run: "Create group",
      code: () =>
        `const group = new CometChat.Group(
  "${guid}",
  "API Tour",
  CometChat.GROUP_TYPE.PRIVATE,
);
group.setDescription("Getting started with CometChat");
group.setMetadata({ topic: "Getting started with CometChat" }); // custom data

const created = await CometChat.createGroup(group);`,
      note: "createGroup makes you the group's owner, with the admin scope, and joins you to it. Add other users to a private group with CometChat.addMembersToGroup.",
      exec: async () => {
        const CC = sdk.current;
        const g = new CC.Group(guid, "API Tour", CC.GROUP_TYPE.PRIVATE);
        g.setDescription("Getting started with CometChat");
        g.setMetadata({ topic: "Getting started with CometChat" });
        g.setTags(["api-tour"]); // lets the tour's cleanup job find and delete it later
        const created = await CC.createGroup(g);
        groupRef.current = guid;
        setGroup({ guid, name: created.getName(), description: created.getDescription() });
        return {
          guid: created.getGuid(),
          name: created.getName(),
          type: created.getType(),
          scope: created.getScope(),
          owner: created.getOwner(),
          membersCount: created.getMembersCount(),
          metadata: created.getMetadata(),
        };
      },
    },
    {
      id: "message",
      nav: "Send a message",
      docs: [
        { label: "Send a message", href: "/sdk/javascript/send-message" },
        { label: "Link preview", href: "/fundamentals/link-preview" },
      ],
      title: "Send a message",
      body: (
        <>
          <p><code>sendMessage</code> posts to the group, and every member connected to it receives the message over their WebSocket.</p>
          <p>The link is enriched on the server: the Link Preview extension fetches the page and attaches its title, description and image to the message, so clients do not have to. Like groups, messages take custom data in <code>metadata</code>.</p>
        </>
      ),
      file: "message.js",
      run: "Send message",
      code: () =>
        `const message = new CometChat.TextMessage(
  "${guid}",
  "Hey! Links unfurl on their own: https://www.cometchat.com/docs",
  CometChat.RECEIVER_TYPE.GROUP,
);
message.setMetadata({ customField: "value" });

const sent = await CometChat.sendMessage(message);`,
      exec: async () => {
        const CC = sdk.current;
        const m = new CC.TextMessage(guid, "Hey! Links unfurl on their own: https://www.cometchat.com/docs", CC.RECEIVER_TYPE.GROUP);
        m.setMetadata({ customField: "value" });
        const sent = await CC.sendMessage(m);
        rememberStatus(sent);
        firstMessageId.current = String(sent.getId());
        upsert(sent);
        const lp = linkPreviewOf(sent);
        const res = { id: sent.getId(), text: sent.getText(), type: sent.getType(), metadata: { customField: (sent.getMetadata() || {}).customField } };
        const status = sent.getModerationStatus && sent.getModerationStatus();
        if (status) res.moderationStatus = status;
        res.linkPreview = lp ? { title: lp.title, url: lp.url } : null;
        return {
          response: res,
          note: lp
            ? status === "pending"
              ? "AI Moderation is on for this app, so the message is pending until the rules approve it; the preview marks it until then."
              : null
            : "No link preview came back: check that the Link Preview extension is turned on for the app.",
        };
      },
    },
    {
      id: "reaction",
      nav: "React",
      docs: [{ label: "Reactions", href: "/sdk/javascript/reactions" }],
      title: "Add a reaction",
      body: <p>Reactions are emoji on a message. Pick one and send it; the updated message comes back with a count for each reaction and whether you added it.</p>,
      extra: "reaction",
      file: "reaction.js",
      run: "Add reaction",
      code: () => `const updated = await CometChat.addReaction(${firstMessageId.current ? `"${firstId}"` : "sent.getId()"}, "${reaction}");

updated.getReactions(); // [{ reaction, count, reactedByMe }]`,
      note: "CometChat.removeReaction takes the same arguments and removes it again.",
      exec: async () => {
        const CC = sdk.current;
        const id = String(firstMessageId.current);
        const waited = statusRef.current[id] === "pending";
        if (waited) await waitForModeration(id, 20000);
        const updated = await retryNoAccess(() => CC.addReaction(id, reaction));
        upsert(updated);
        return {
          response: {
            messageId: updated.getId(),
            reactions: updated.getReactions().map((r) => ({ reaction: r.getReaction(), count: r.getCount(), reactedByMe: r.getReactedByMe() })),
          },
          note: waited ? "AI Moderation is on for this app, so the tour waited for the message to be approved before reacting to it." : null,
        };
      },
    },
    {
      id: "thread",
      nav: "Reply in a thread",
      docs: [{ label: "Threaded messages", href: "/sdk/javascript/threaded-messages" }],
      title: "Reply in a thread",
      body: (
        <>
          <p>Set a parent message ID on a message and it becomes a reply. Threads keep side conversations out of the main list, and the parent carries the reply count.</p>
          <p>The preview opens the thread when the reply lands.</p>
        </>
      ),
      file: "thread.js",
      run: "Start thread",
      code: () =>
        `const parent = await CometChat.sendMessage(
  new CometChat.TextMessage(
    "${guid}",
    "Who is writing the release notes?",
    CometChat.RECEIVER_TYPE.GROUP,
  ),
);

const reply = new CometChat.TextMessage(
  "${guid}",
  "On it, first draft by Friday.",
  CometChat.RECEIVER_TYPE.GROUP,
);
reply.setParentMessageId(parent.getId());

await CometChat.sendMessage(reply);`,
      note: "Fetch a thread with new CometChat.MessagesRequestBuilder().setParentMessageId(id), and leave replies out of the main list with hideReplies(true).",
      exec: async () => {
        const CC = sdk.current;
        // A retry reuses the parent if it was already sent.
        const parent = threadParentRef.current || (await CC.sendMessage(new CC.TextMessage(guid, "Who is writing the release notes?", CC.RECEIVER_TYPE.GROUP)));
        threadParentRef.current = parent;
        rememberStatus(parent);
        upsert(parent);
        // With AI Moderation on, a reply to a message that is still pending is refused
        // (ERR_MESSAGE_NO_ACCESS), so wait for the parent to be approved first.
        let waited = false;
        if (statusRef.current[String(parent.getId())] === "pending") {
          waited = true;
          await waitForModeration(String(parent.getId()), 20000);
        }
        const sent = await retryNoAccess(() => {
          const reply = new CC.TextMessage(guid, "On it, first draft by Friday.", CC.RECEIVER_TYPE.GROUP);
          reply.setParentMessageId(parent.getId());
          return CC.sendMessage(reply);
        });
        rememberStatus(sent);
        upsert(sent);
        const pid = String(parent.getId());
        setMessages((all) => (all[pid] ? { ...all, [pid]: { ...all[pid], replyCount: Math.max(all[pid].replyCount, 1) } } : all));
        setThreadOf(pid);
        return {
          response: {
            parent: { id: parent.getId(), text: parent.getText() },
            reply: { id: sent.getId(), text: sent.getText(), parentMessageId: sent.getParentMessageId() },
          },
          note: waited ? "AI Moderation is on for this app, so the tour waited for the parent message to be approved before replying to it." : null,
        };
      },
    },
    {
      id: "poll",
      nav: "Create a poll",
      docs: [{ label: "Polls", href: "/fundamentals/polls" }],
      title: "Create a poll",
      body: (
        <>
          <p>Polls come from the Polls extension. Creating one posts a poll message to the group; votes go through the same extension and the updated results reach every member.</p>
          <p>Run it, then cast a vote in the preview.</p>
        </>
      ),
      file: "poll.js",
      run: "Create poll",
      code: () =>
        `await CometChat.callExtension("polls", "POST", "v2/create", {
  question: "Tabs or spaces?",
  options: ["Tabs", "Spaces"],
  receiver: "${guid}",
  receiverType: "group",
});

// Vote with the option's key ("1", "2", ...):
// CometChat.callExtension("polls", "POST", "v2/vote", { vote: "1", id: pollId });`,
      note: "The poll message reaches the group, this connection included, through onCustomMessageReceived with the type extension_poll. Turn on the Polls extension for your app first.",
      exec: async () => {
        const CC = sdk.current;
        const res = await CC.callExtension("polls", "POST", "v2/create", { question: "Tabs or spaces?", options: ["Tabs", "Spaces"], receiver: guid, receiverType: "group" });
        // The poll message normally arrives through onCustomMessageReceived; if it hasn't after a few
        // seconds, fetch the latest messages so the preview still shows it.
        setTimeout(async () => {
          if (guidRef.current !== guid) return; // the tour was restarted: this try is gone
          if (Object.values(messagesRef.current).some((m) => m.poll && m.poll.id === res.id)) return;
          try {
            const latest = await new CC.MessagesRequestBuilder().setGUID(guid).setLimit(10).build().fetchPrevious();
            if (guidRef.current !== guid) return;
            latest.filter((m) => m.getType && m.getType() === "extension_poll").forEach(upsert);
          } catch (e) {
            /* best effort */
          }
        }, 4000);
        return res;
      },
    },
    {
      id: "events",
      nav: "Listen to events",
      docs: [
        { label: "Real-time listeners", href: "/sdk/javascript/all-real-time-listeners" },
        { label: "Typing indicators", href: "/sdk/javascript/typing-indicators" },
      ],
      title: "Listen to events",
      body: (
        <>
          <p>The UI Kits are built on the same listeners you can register. A <code>MessageListener</code> receives what happens in your conversations: new messages, edits, reactions, typing and moderation results.</p>
          <p>A connection does not get its own messages, typing or reactions back: your sends resolve through their promise. What the server changes still arrives, so start listening, then vote in the poll in the preview and watch the events come in. Messages, typing and reactions from other members arrive the same way.</p>
        </>
      ),
      extra: "events",
      file: "events.js",
      run: "Start listening",
      code: () =>
        `CometChat.addMessageListener(
  "api-tour",
  new CometChat.MessageListener({
    onTextMessageReceived: (message) => console.log("new message", message),
    onCustomMessageReceived: (message) => console.log("custom message", message),
    onMessageEdited: (message) => console.log("edited", message), // poll votes
    onMessageModerated: (message) => console.log("moderated", message.getModerationStatus()),
    onTypingStarted: (typing) => console.log("typing", typing.getSender().getName()),
    onMessageReactionAdded: (reaction) => console.log("reaction", reaction),
  }),
);

await CometChat.sendMessage(
  new CometChat.TextMessage(
    "${guid}",
    "Is anyone listening?",
    CometChat.RECEIVER_TYPE.GROUP,
  ),
);`,
      note: "Remove a listener with CometChat.removeMessageListener(\"api-tour\") when the screen that uses it goes away.",
      exec: async () => {
        const CC = sdk.current;
        addTourListener(CC);
        setListening(true);
        const sent = await CC.sendMessage(new CC.TextMessage(guid, "Is anyone listening?", CC.RECEIVER_TYPE.GROUP));
        rememberStatus(sent);
        upsert(sent);
        const res = { listener: EVENTS_LISTENER_ID, sent: { id: sent.getId(), text: sent.getText() } };
        const status = sent.getModerationStatus && sent.getModerationStatus();
        if (status) res.sent.moderationStatus = status;
        return res;
      },
    },
    {
      id: "moderate",
      nav: "Moderate",
      docs: [
        { label: "AI Moderation", href: "/sdk/javascript/ai-moderation" },
        { label: "Flag a message", href: "/sdk/javascript/flag-message" },
      ],
      title: "Moderate messages",
      body: (
        <>
          <p>AI Moderation checks every message as it is sent. The message comes back <code>pending</code> while your rules run, and <code>onMessageModerated</code> then reports <code>approved</code> or <code>disapproved</code>. A disapproved message is not delivered to the rest of the group; the preview shows it to you, the sender, as blocked.</p>
          <p>Anything that gets through, users can flag with a reason you define in the dashboard, and flagged messages land in the moderation queue for review.</p>
        </>
      ),
      file: "moderate.js",
      run: "Moderate",
      code: () =>
        `// With an AI Moderation rule that blocks profanity, this message is blocked.
const sent = await CometChat.sendMessage(
  new CometChat.TextMessage(
    "${guid}",
    "Damn it, the build broke again.",
    CometChat.RECEIVER_TYPE.GROUP,
  ),
);
sent.getModerationStatus(); // "pending", then onMessageModerated: "disapproved"

// Users flag messages they received, with one of your reasons.
const reasons = await CometChat.getFlagReasons();
// await CometChat.flagMessage(receivedMessage.getId(), { reasonId: "spam", remark: "..." });`,
      note: "You can only flag messages you received, and everything in this tour was sent by you, so the tour lists your app's flag reasons instead of flagging one.",
      exec: async () => {
        const CC = sdk.current;
        const sent = await CC.sendMessage(new CC.TextMessage(guid, "Damn it, the build broke again.", CC.RECEIVER_TYPE.GROUP));
        const first = rememberStatus(sent);
        upsert(sent);
        const id = String(sent.getId());
        const final = first === "pending" ? await waitForModeration(id, 20000) : first;
        let reasons = [];
        try {
          reasons = (await CC.getFlagReasons()).map((r) => r.id || (r.getId && r.getId()));
        } catch (e) {
          reasons = [`could not load: ${(e && (e.code || e.message)) || e}`];
        }
        const response = { sent: { id: sent.getId(), moderationStatus: first || "unmoderated" }, onMessageModerated: final && final !== first ? { moderationStatus: final } : null, flagReasons: reasons };
        let note = null;
        if (!first || first === "unmoderated") note = "AI Moderation is not turned on for this app, so the message went through unchecked.";
        else if (final === "pending") note = "Moderation had not finished after 20 seconds; the preview updates when it does.";
        else if (final === "approved") note = "Your moderation rules approved this message. Add a rule that blocks profanity to see it blocked.";
        return { response, note };
      },
    },
  ];

  const total = steps.length;
  const done = steps.filter((s) => results[s.id] && results[s.id].status === "done").length;
  const isFinal = step >= total;
  const current = steps[step];
  const currentResult = current ? results[current.id] : null;
  const canContinue = isFinal ? false : !!(currentResult && currentResult.status === "done");
  const maxReachable = Math.min(done, total);

  // The CometChat API hosts the SDK calls (REST and extensions), not the SDK download or metrics.
  const isApiRequest = (e) => {
    try {
      const host = new URL(e.name).hostname;
      return /(^|\.)(cometchat\.io|cc-cluster-2\.io)$/.test(host) && !/^metrics-/.test(host);
    } catch (err) {
      return false;
    }
  };
  // Network time of the step's last successful API request, as the browser's network panel shows
  // it. The whole step can take longer: loading the SDK, waiting for moderation, retries.
  const networkMs = (t0) => {
    let list = netEntries.current;
    try {
      list = list.concat(performance.getEntriesByType("resource"));
    } catch (e) {
      /* no resource timing: fall back to the step time */
    }
    let best = null;
    list.forEach((e) => {
      if (e.startTime < t0 || !isApiRequest(e)) return;
      if (typeof e.responseStatus === "number" && e.responseStatus >= 400) return;
      if (!best || e.responseEnd > best.responseEnd) best = e;
    });
    return best ? Math.max(1, Math.round(best.duration)) : null;
  };

  const runStep = async (s) => {
    if (!configured || running.current[s.id]) return;
    const prior = results[s.id];
    if (prior && prior.status === "done") return;
    running.current[s.id] = true;
    const tryGuid = guidRef.current;
    if (s.id !== "connect") {
      try {
        await ensureOnline();
      } catch (e) {
        /* the step below reports the error */
      }
    }
    if (guidRef.current !== tryGuid) {
      // The tour restarted (its demo user was replaced): drop this run, but still honour a tab switch.
      if (offlinePending.current && document.hidden) goOffline();
      return;
    }
    setResults((r) => ({ ...r, [s.id]: { status: "running" } }));
    if (s.id === "poll" || s.id === "events" || s.id === "moderate") setThreadOf(null);
    const t0 = performance.now();
    try {
      const out = await s.exec();
      const total = Math.round(performance.now() - t0);
      const wrapped = out && Object.prototype.hasOwnProperty.call(out, "response") ? out : { response: out, note: null };
      await new Promise((r) => setTimeout(r, 50)); // let the last request's timing entry arrive
      const net = typeof wrapped.ms === "number" ? null : networkMs(t0);
      const ms = typeof wrapped.ms === "number" ? wrapped.ms : net == null ? total : net;
      setResults((r) => ({ ...r, [s.id]: { status: "done", ms, net: net != null, msTitle: wrapped.msTitle, total, response: wrapped.response, note: wrapped.note } }));
    } catch (e) {
      if (s.onError) s.onError(e);
      const error = e && (e.code || e.message) ? { code: e.code, message: e.message || String(e) } : { message: String(e) };
      setResults((r) => ({ ...r, [s.id]: { status: "error", ms: Math.round(performance.now() - t0), error } }));
    } finally {
      running.current[s.id] = false;
      if (offlinePending.current && document.hidden) goOffline();
    }
  };

  const vote = async (poll, key) => {
    if (!sdk.current || !poll) return;
    try {
      await ensureOnline();
      await sdk.current.callExtension("polls", "POST", "v2/vote", { vote: key, id: poll.id });
    } catch (e) {
      logEvent("vote failed", (e && (e.code || e.message)) || String(e));
    }
  };

  const sendFromComposer = async () => {
    const text = draft.trim();
    if (!sdk.current || !group || !text || composerSent >= MAX_COMPOSER_MESSAGES) return;
    setDraft("");
    setComposerSent((n) => n + 1);
    try {
      await ensureOnline();
      const CC = sdk.current;
      CC.endTyping(new CC.TypingIndicator(guid, CC.RECEIVER_TYPE.GROUP));
      const m = new CC.TextMessage(guid, text, CC.RECEIVER_TYPE.GROUP);
      if (threadOf) m.setParentMessageId(threadOf);
      const sent = await CC.sendMessage(m);
      if (guidRef.current !== guid) return; // the tour was restarted while this was sending
      rememberStatus(sent);
      upsert(sent);
      if (threadOf) setMessages((all) => (all[threadOf] ? { ...all, [threadOf]: { ...all[threadOf], replyCount: all[threadOf].replyCount + 1 } } : all));
    } catch (e) {
      logEvent("send failed", (e && (e.code || e.message)) || String(e));
    }
  };

  const onDraft = (v) => {
    setDraft(v);
    const CC = sdk.current;
    if (!CC || !group || !userRef.current) return;
    try {
      CC.startTyping(new CC.TypingIndicator(guid, CC.RECEIVER_TYPE.GROUP));
      clearTimeout(typingTimer.current);
      typingTimer.current = setTimeout(() => CC.endTyping(new CC.TypingIndicator(guid, CC.RECEIVER_TYPE.GROUP)), 3000);
    } catch (e) {
      /* typing is best effort */
    }
  };

  const copy = (key, text) => {
    const done = () => {
      setCopied(key);
      setTimeout(() => setCopied(""), 1500);
    };
    // Older browsers and some embedded views block the async clipboard API: fall back to a hidden textarea.
    const fallback = () => {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (ok) done();
      } catch (e) {
        /* nothing else to try */
      }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  };

  // ── effects ──────────────────────────────────────────────────────────────────────────────────
  // Fill the window below the docs header so the tour reads as a full page.
  useEffect(() => {
    const fit = () => {
      if (!pageRef.current) return;
      const rect = pageRef.current.getBoundingClientRect();
      // Measure where the page would start without the offset this effect adds below.
      const baseTop = rect.top + window.scrollY - (parseFloat(pageRef.current.style.marginTop) || 0);
      const nav = document.getElementById("navbar");
      // On small screens the docs header is fixed and can cover the top of the page.
      const navBottom = nav && getComputedStyle(nav).position === "fixed" ? nav.getBoundingClientRect().bottom : 0;
      setPageOffset(Math.max(0, Math.round(navBottom - baseTop)));
      const top = Math.max(baseTop, navBottom);
      setPageHeight(Math.max(560, window.innerHeight - top));
    };
    fit();
    window.addEventListener("resize", fit);
    // The layout above the tour can change without a window resize (e.g. when the docs banner is
    // dismissed), so re-fit when the header or the page body changes size. A re-fit that lands on the
    // same height changes nothing, so this settles after one pass.
    const nav = document.getElementById("navbar");
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(fit) : null;
    if (ro) {
      if (nav) ro.observe(nav);
      ro.observe(document.body);
    }
    return () => {
      window.removeEventListener("resize", fit);
      if (ro) ro.disconnect();
    };
  }, []);

  // Collect the API requests' timings as they finish (the page's own timing buffer can be full).
  useEffect(() => {
    if (typeof PerformanceObserver === "undefined") return;
    let obs;
    try {
      obs = new PerformanceObserver((l) => {
        const add = l.getEntries().filter(isApiRequest);
        if (add.length) netEntries.current = netEntries.current.concat(add).slice(-50);
      });
      obs.observe({ type: "resource" });
    } catch (e) {
      return;
    }
    return () => obs.disconnect();
  }, []);

  // Restore saved progress after a refresh and reconnect the SDK so the tour carries on.
  // The group is kept across refreshes; it is deleted when the visitor restarts or the save expires.
  useEffect(() => {
    const saved = readJson(STORAGE_KEY, null);
    const fresh = saved && saved.v === 1 && Date.now() - (saved.savedAt || 0) < SAVE_TTL_MS;
    if (saved && !fresh) {
      if (saved.guid && saved.results && saved.results.group) queueGroupDelete(saved.guid);
      writeJson(STORAGE_KEY, null);
    }
    if (fresh && configured) {
      guidRef.current = saved.guid;
      groupRef.current = saved.group ? saved.guid : null;
      firstMessageId.current = saved.firstMessageId || null;
      statusRef.current = { ...(saved.statuses || {}) };
      eventSeq.current = (saved.events || []).reduce((max, e) => Math.max(max, e.key || 0), 0);
      setResults(saved.results || {});
      setStep(saved.step || 0);
      setMe(saved.me || null);
      setGroup(saved.group || null);
      setMessages(saved.messages || {});
      setThreadOf(saved.threadOf || null);
      setReaction(saved.reaction || REACTIONS[0]);
      setEvents(saved.events || []);
      setListening(!!saved.listening);
      setComposerSent(saved.composerSent || 0);
    }
    setHydrated(true);
    const resume = fresh && configured && saved.results && saved.results.connect;
    if (resume) {
      wantSocket.current = true;
      savedUid.current = (saved.me && saved.me.uid) || null;
    }
    if (configured && (resume || !useSessions) && !document.hidden) {
      ensureOnline().then(
        () => {
          Object.keys(statusRef.current).forEach((id) => statusRef.current[id] === "pending" && checkModerationLater(id));
        },
        () => {
          /* offline: the next step run retries */
        }
      );
    }
  }, []);

  // Leaving the tab disconnects and logs out; coming back logs in again and reconnects.
  useEffect(() => {
    if (!configured) return;
    // A short look at another tab (the doc links open in one) shouldn't sign the visitor out and in
    // again, so a hidden tab goes offline only after a grace period.
    let hideTimer = null;
    const onVisibility = () => {
      clearTimeout(hideTimer);
      if (document.hidden) {
        hideTimer = setTimeout(() => document.hidden && goOffline(), HIDDEN_GRACE_MS);
        return;
      }
      offlinePending.current = false;
      if (!useSessions || wantSocket.current) {
        ensureOnline().then(
          // Moderation re-checks that ran while logged out failed: schedule them again.
          () => Object.keys(statusRef.current).forEach((id) => statusRef.current[id] === "pending" && checkModerationLater(id)),
          () => {}
        );
      }
    };
    const onPageHide = () => goOffline(true);
    // SDK 4.3.1: after logout() it still calls the userSessions endpoint, and that call's
    // rejection (USER_NOT_LOGED_IN) is never handled. Silence exactly that one.
    const onRejection = (e) => {
      const err = e && e.reason && (e.reason.error || e.reason);
      if (err && err.code === "USER_NOT_LOGED_IN" && /userSessions/.test(err.message || "")) e.preventDefault();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      clearTimeout(hideTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      // The logout on leaving the page settles after this cleanup.
      setTimeout(() => window.removeEventListener("unhandledrejection", onRejection), 10000);
    };
  }, []);

  // Save progress whenever it changes.
  useEffect(() => {
    if (!hydrated || !configured) return;
    const doneResults = {};
    Object.keys(results).forEach((k) => {
      if (results[k] && results[k].status === "done") doneResults[k] = results[k];
    });
    if (!Object.keys(doneResults).length) {
      writeJson(STORAGE_KEY, null);
      return;
    }
    const statuses = { ...statusRef.current };
    delete statuses.uid;
    writeJson(STORAGE_KEY, {
      v: 1,
      savedAt: Date.now(),
      guid: guidRef.current,
      step,
      open,
      results: doneResults,
      me,
      group,
      messages,
      threadOf,
      reaction,
      events,
      listening,
      composerSent,
      firstMessageId: firstMessageId.current,
      statuses,
    });
  }, [hydrated, results, step, open, me, group, messages, threadOf, reaction, events, listening, composerSent]);

  useEffect(() => {
    return () => {
      // Leaving the tour page (another docs page): disconnect and log out.
      goOffline(true);
      const CC = sdk.current;
      if (CC) {
        CC.removeMessageListener(LISTENER_ID);
        CC.removeMessageListener(EVENTS_LISTENER_ID);
        CC.removeConnectionListener && CC.removeConnectionListener(LISTENER_ID);
      }
    };
  }, []);

  useEffect(() => {
    const list = stepsRef.current;
    const active = list && list.querySelector('[aria-current="step"]');
    if (active && list.scrollWidth > list.clientWidth) list.scrollLeft = active.offsetLeft - list.clientWidth / 2 + active.clientWidth / 2;
  }, [step, open]);

  // The poll step is the first call to the Polls extension's own host, and opening that connection can
  // take a second. Open it when the step shows, so "Create poll" doesn't wait for it. The response
  // doesn't matter. (Browsers drop an unused <link rel="preconnect"> before most visitors press Run.)
  const onPollStep = !!current && current.id === "poll";
  useEffect(() => {
    if (!hydrated || !configured || !onPollStep) return;
    fetch(`https://polls-${TOUR_CONFIG.region}.cometchat.io/`, { method: "HEAD", mode: "no-cors", credentials: "omit" }).catch(() => {});
  }, [hydrated, onPollStep]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages, threadOf, open, mobileTab]);

  // Start over with a clean slate: a brand-new group, an empty preview and step 1. The previous
  // try's group is deleted (best effort) so nothing from it can show up again.
  // The restart buttons: at most MAX_RESTARTS_PER_MINUTE a minute, so the shared demo app isn't flooded.
  const userRestart = () => {
    const now = Date.now();
    // Kept in the browser too, so a refresh doesn't reset the limit.
    const recent = (readJson(RESTARTS_KEY, []) || []).concat(restartTimes.current).filter((t) => typeof t === "number" && now - t < 60000);
    restartTimes.current = Array.from(new Set(recent)).sort((a, b) => a - b);
    if (restartTimes.current.length >= MAX_RESTARTS_PER_MINUTE) {
      setRestartWait(true);
      setTimeout(() => setRestartWait(false), 60000 - (now - restartTimes.current[0]));
      return;
    }
    restartTimes.current.push(now);
    writeJson(RESTARTS_KEY, restartTimes.current);
    restart();
  };

  const restart = () => {
    const CC = sdk.current;
    const old = groupRef.current;
    clearTimeout(typingTimer.current);
    wantSocket.current = false; // the new try opens the WebSocket again at step 1
    savedUid.current = null;
    if (CC) {
      CC.removeMessageListener(LISTENER_ID);
      CC.removeMessageListener(EVENTS_LISTENER_ID);
      CC.removeConnectionListener && CC.removeConnectionListener(LISTENER_ID);
      try {
        if (CC.getConnectionStatus() !== CC.CONNECTION_STATUS.DISCONNECTED) CC.disconnect();
      } catch (e) {
        /* not connected */
      }
      if (old) {
        Promise.resolve()
          .then(() => CC.deleteGroup(old))
          .catch(() => {});
      }
    } else if (old) {
      queueGroupDelete(old);
    }
    writeJson(STORAGE_KEY, null);
    groupRef.current = null;
    guidRef.current = "tour-" + Math.random().toString(36).slice(2, 10);
    firstMessageId.current = null;
    threadParentRef.current = null;
    statusRef.current = {};
    moderationWaiters.current = {};
    running.current = {};
    eventSeq.current = 0;
    setResults({});
    setConnection("offline");
    setMe(null);
    setGroup(null);
    setMessages({});
    setThreadOf(null);
    setReaction(REACTIONS[0]);
    setEvents([]);
    setListening(false);
    setDraft("");
    setComposerSent(0);
    setMobileTab("code");
    setStep(0);
  };

  const anyRunning = Object.values(results).some((r) => r && r.status === "running");


  // ── rendering helpers ────────────────────────────────────────────────────────────────────────
  const highlight = (code) => {
    const out = [];
    const re = /(\/\/[^\n]*)|("(?:[^"\\\n]|\\.)*")|\b(const|await|new|async|return|true|false|null)\b|\.([A-Za-z_]\w*)(?=\()|\b(\d+)\b/g;
    let last = 0;
    let m;
    let k = 0;
    while ((m = re.exec(code))) {
      if (m.index > last) out.push(code.slice(last, m.index));
      if (m[1]) out.push(<span key={k++} className="cct-c">{m[1]}</span>);
      else if (m[2]) out.push(<span key={k++} className="cct-s">{m[2]}</span>);
      else if (m[3]) out.push(<span key={k++} className="cct-k">{m[3]}</span>);
      else if (m[4]) out.push(".", <span key={k++} className="cct-f">{m[4]}</span>);
      else if (m[5]) out.push(<span key={k++} className="cct-n">{m[5]}</span>);
      last = re.lastIndex;
    }
    if (last < code.length) out.push(code.slice(last));
    return out;
  };

  const initials = (name) => (name || "?").split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();

  const all = Object.values(messages).sort((a, b) => Number(a.id) - Number(b.id));
  const mainList = all.filter((m) => !m.parentId);
  const thread = threadOf ? all.filter((m) => m.parentId === threadOf) : [];
  const threadParent = threadOf ? messages[threadOf] : null;

  const bubble = (m, inThread) => {
    const blocked = m.moderation === "disapproved";
    return (
      <div key={m.id} className={m.mine ? "cct-row cct-mine" : "cct-row"}>
        {!m.mine && <div className="cct-avatar" aria-hidden="true">{initials(m.senderName)}</div>}
        <div className="cct-bubble-wrap">
          {m.poll ? (
            <div className="cct-bubble cct-poll" aria-label={`Poll: ${m.poll.question}`}>
              <div className="cct-poll-q">{m.poll.question}</div>
              {m.poll.options.map((o) => {
                const pct = m.poll.total ? Math.round((o.count / m.poll.total) * 100) : 0;
                return (
                  <button key={o.key} type="button" className="cct-poll-opt" onClick={() => vote(m.poll, o.key)} aria-label={`Vote ${o.text}`}>
                    <span className="cct-poll-bar" style={{ width: pct + "%" }} />
                    <span className="cct-poll-text">{o.text}</span>
                    <span className="cct-poll-count">{o.count}</span>
                  </button>
                );
              })}
              <div className="cct-poll-total">{m.poll.total} {m.poll.total === 1 ? "vote" : "votes"}</div>
            </div>
          ) : (
            <div className={blocked ? "cct-bubble cct-blocked" : "cct-bubble"}>
              {m.linkPreview && !blocked && webUrl(m.linkPreview.url) && (
                <a className="cct-lp" href={webUrl(m.linkPreview.url)} target="_blank" rel="noreferrer">
                  {webUrl(m.linkPreview.image) && <img src={webUrl(m.linkPreview.image)} alt="" />}
                  <span className="cct-lp-title">{m.linkPreview.title}</span>
                  {m.linkPreview.description && <span className="cct-lp-desc">{m.linkPreview.description}</span>}
                </a>
              )}
              <span>{m.text}</span>
            </div>
          )}
          {blocked && <div className="cct-blocked-note">Blocked by moderation. It isn't delivered to the rest of the group.</div>}
          {m.moderation === "pending" && <div className="cct-meta">Waiting for moderation…</div>}
          {m.reactions.length > 0 && (
            <div className="cct-reactions">
              {m.reactions.map((r) => (
                <span key={r.reaction} className={r.mine ? "cct-chip cct-chip-mine" : "cct-chip"}>
                  {r.reaction} {r.count}
                </span>
              ))}
            </div>
          )}
          {!inThread && m.replyCount > 0 && (
            <button type="button" className="cct-replies" onClick={() => setThreadOf(m.id)}>
              {m.replyCount} {m.replyCount === 1 ? "reply" : "replies"}
            </button>
          )}
        </div>
      </div>
    );
  };

  // Link previews come from message metadata: only render plain web links.
  const webUrl = (u) => (typeof u === "string" && /^https?:\/\//i.test(u) ? u : null);

  const Preview = () => {
    let body;
    if (!configured) {
      body = (
        <div className="cct-empty">
          <div className="cct-empty-icon">!</div>
          <strong>Not configured yet</strong>
          <span>The live tour needs a demo app before it can run. Check back soon.</span>
        </div>
      );
    } else if (connection !== "connected" && !me) {
      body = (
        <div className="cct-empty">
          <div className="cct-empty-icon">💬</div>
          <strong>Not connected</strong>
          <span>Run step 1 to connect.</span>
        </div>
      );
    } else if (!group) {
      body = (
        <div className="cct-empty">
          <div className="cct-empty-icon">✓</div>
          <strong>Connected as {me ? me.name : "the demo user"}</strong>
          <span>Create a group in step 2 and it opens here.</span>
        </div>
      );
    } else {
      const list = threadOf ? thread : mainList;
      body = (
        <div className="cct-chat">
          <div className="cct-header">
            {threadOf ? (
              <>
                <button type="button" className="cct-back" onClick={() => setThreadOf(null)} aria-label="Back to the group">‹</button>
                <div>
                  <div className="cct-title">Thread</div>
                  <div className="cct-sub">{group.name} · {threadParent ? threadParent.replyCount : 0} {threadParent && threadParent.replyCount === 1 ? "reply" : "replies"}</div>
                </div>
              </>
            ) : (
              <>
                <div className="cct-avatar cct-avatar-group" aria-hidden="true">{initials(group.name)}</div>
                <div>
                  <div className="cct-title">{group.name}</div>
                  <div className="cct-sub">{group.description}</div>
                </div>
              </>
            )}
          </div>
          <div className="cct-list" aria-live="polite" ref={listRef}>
            {threadOf && threadParent && (
              <div className="cct-thread-parent">
                {bubble(threadParent, true)}
              </div>
            )}
            {list.length === 0 && !threadOf && (
              <div className="cct-empty cct-empty-inline">
                <strong>No messages yet</strong>
                <span>Send one from the tour, or type below.</span>
              </div>
            )}
            {list.map((m) => bubble(m, !!threadOf))}
          </div>
          {!useSessions && <div className="cct-shared-inline">Shared demo: don't type anything private.</div>}
          {composerSent >= MAX_COMPOSER_MESSAGES && <div className="cct-shared-inline">Message limit for this try reached. Restart the tour to keep chatting.</div>}
          <form
            className="cct-composer"
            onSubmit={(e) => {
              e.preventDefault();
              sendFromComposer();
            }}
          >
            <input
              value={draft}
              onChange={(e) => onDraft(e.target.value)}
              placeholder={composerSent >= MAX_COMPOSER_MESSAGES ? "Message limit reached" : useSessions ? (threadOf ? "Reply in thread" : "Type a message") : threadOf ? "Reply in thread (nothing private)" : "Shared demo: nothing private"}
              aria-label="Message"
              maxLength={500}
              disabled={composerSent >= MAX_COMPOSER_MESSAGES}
            />
            <button type="submit" disabled={!draft.trim() || composerSent >= MAX_COMPOSER_MESSAGES} aria-label="Send">➤</button>
          </form>
        </div>
      );
    }
    return (
      <div className="cct-phone">
        <div className="cct-status-bar">
          <span>9:41</span>
          <span className="cct-notch" />
          <span>●●●</span>
        </div>
        <div className="cct-screen">{body}</div>
      </div>
    );
  };

  const statusLabel = !configured ? "Not configured" : connection === "connected" ? "Connected" : connection === "connecting" ? "Connecting" : "Offline";

  // The summary says only what this run actually showed (Link Preview and AI Moderation depend on
  // the app's settings).
  const messageRes = results.message && results.message.response;
  const sentWithPreview = !!(messageRes && messageRes.linkPreview);
  const moderateRes = results.moderate && results.moderate.response;
  const moderatedId = moderateRes && moderateRes.sent && String(moderateRes.sent.id);
  const moderated =
    (moderatedId && statusRef.current[moderatedId]) ||
    (moderateRes && moderateRes.onMessageModerated && moderateRes.onMessageModerated.moderationStatus) ||
    (moderateRes && moderateRes.sent && moderateRes.sent.moderationStatus) ||
    null;
  const summary = [
    ["CometChat.login()", "authenticated a user"],
    ["CometChat.connect()", "opened the WebSocket for real-time events"],
    ["CometChat.createGroup()", "created a group and joined it"],
    ["CometChat.sendMessage()", sentWithPreview ? "sent a message with a link preview" : "sent a message with custom metadata"],
    ["CometChat.addReaction()", "reacted to it"],
    ["setParentMessageId()", "replied in a thread"],
    ["callExtension(\"polls\")", "ran a poll"],
    ["CometChat.addMessageListener()", "listened to real-time events"],
    [
      "getModerationStatus()",
      moderated === "disapproved"
        ? "watched AI Moderation block a message"
        : moderated === "approved"
          ? "saw AI Moderation approve a message"
          : "checked a message's moderation status and the flag reasons",
    ],
  ];
  const platforms = [
    ["React", "/ui-kit/react/overview"],
    ["React Native", "/ui-kit/react-native/overview"],
    ["iOS", "/ui-kit/ios/overview"],
    ["Android", "/ui-kit/android/overview"],
    ["Flutter", "/ui-kit/flutter/overview"],
    ["Angular", "/ui-kit/angular/overview"],
  ];

  const css = `
.cct-num{width:22px;height:22px;flex:none;border-radius:999px;border:1px solid #d1d5db;display:inline-flex;align-items:center;justify-content:center;font-size:11px;color:#6b7280}
.cct-btn{display:inline-flex;align-items:center;gap:6px;border-radius:8px;padding:8px 14px;font-weight:500;font-size:14px;border:1px solid transparent;cursor:pointer;line-height:1.2;text-decoration:none!important}
.cct-btn:disabled{opacity:.5;cursor:not-allowed}
.cct-done-btn,.cct-done-btn:disabled{opacity:1;cursor:default;background:#ecfdf3;color:#15803d!important;border-color:#bbf7d0}
html.dark .cct-done-btn,html.dark .cct-done-btn:disabled{background:rgba(22,163,74,.15);color:#86efac!important;border-color:rgba(134,239,172,.3)}
.cct-primary{background:#6852D6;color:#fff!important}
.cct-primary:hover:not(:disabled){background:#5a44c8}
.cct-ghost{background:transparent;border-color:#d1d5db;color:#374151!important}
html.dark .cct-ghost{border-color:#4b5563;color:#e5e7eb!important}
.cct-page{position:relative;min-height:560px;height:calc(100vh - 120px);background:#f6f6f8;color:#111827;font-size:15px}
html.dark .cct-page{background:#08090c;color:#e5e7eb}
.cct-grid{display:grid;grid-template-columns:240px minmax(0,1fr) 400px;gap:12px;padding:12px;height:100%;box-sizing:border-box}
.cct-panel{background:#fff;border:1px solid rgba(0,0,0,.07);border-radius:16px;min-height:0;display:flex;flex-direction:column}
html.dark .cct-panel{background:#0f1117;border-color:rgba(255,255,255,.08)}
.cct-side{padding:16px}
.cct-eyebrow{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#6b7280;font-weight:600}
.cct-shared-badge{display:inline-block;margin-left:8px;padding:1px 7px;border-radius:999px;background:#fff4e5;color:#92400e;font-size:10px;letter-spacing:.06em;vertical-align:1px}
html.dark .cct-shared-badge{background:rgba(251,191,36,.15);color:#fcd34d}
.cct-shared-note{margin:0 0 12px;padding:8px 12px;border-radius:8px;background:#fff8eb;border:1px solid #fde3b0;color:#7c4a03;font-size:13px;line-height:1.45}
html.dark .cct-shared-note{background:rgba(251,191,36,.08);border-color:rgba(251,191,36,.25);color:#fcd34d}
.cct-restart-wait{margin-top:6px;font-size:12px;color:#92400e}
html.dark .cct-restart-wait{color:#fcd34d}
.cct-shared-inline{padding:4px 12px 0;font-size:11.5px;color:#92400e;text-align:center}
html.dark .cct-shared-inline{color:#fcd34d}
.cct-progress{display:flex;justify-content:space-between;font-size:13px;color:#4b5563;margin:10px 0 6px}
.cct-bar{height:3px;background:#eceef2;border-radius:3px;margin-bottom:12px;overflow:hidden}
.cct-bar span{display:block;height:100%;background:#6852D6;transition:width .3s}
html.dark .cct-progress{color:#9ca3af}
html.dark .cct-bar{background:#23252d}
html.dark .cct-num{border-color:#3f4350;color:#9ca3af}
html.dark .cct-active .cct-num{border-color:#a594f9;color:#c4b5fd}
html.dark .cct-done .cct-num{background:#6852D6;border-color:#6852D6;color:#fff}
html.dark .cct-chip{background:#1c1f28;border-color:rgba(255,255,255,.14);color:#e5e7eb}
html.dark .cct-chip-mine{background:rgba(104,82,214,.25);border-color:#8b7cf0}
html.dark .cct-icon:hover{background:rgba(255,255,255,.06)}
html.dark .cct-empty-icon{background:rgba(104,82,214,.2);color:#c4b5fd}
.cct-steps{list-style:none;margin:0;padding:0;overflow:auto;flex:1;min-height:0}
.cct-steps li{list-style:none;margin:0;padding:0}
.cct-steps li::before,.cct-steps li::marker{content:none!important;display:none!important}
.cct-steps button{width:100%;display:flex;align-items:center;gap:10px;margin:1px 0;padding:7px 10px;border-radius:10px;background:none;border:0;text-align:left;color:#6b7280;font-size:14px;line-height:20px;cursor:pointer}
.cct-steps button:disabled{cursor:default}
.cct-steps button.cct-active{background:#f1effc;color:#111827}
html.dark .cct-steps button.cct-active{background:rgba(104,82,214,.2);color:#fff}
.cct-steps button.cct-done{color:#111827}
html.dark .cct-steps button.cct-done{color:#e5e7eb}
.cct-active .cct-num{border-color:#6852D6;color:#6852D6}
.cct-done .cct-num{background:#6852D6;border-color:#6852D6;color:#fff}
.cct-reset{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;background:none;border:0;padding:0;color:#6b7280;cursor:pointer;border-radius:8px}
.cct-reset:hover:not(:disabled){background:#f1effc;color:#6852D6}
html.dark .cct-reset:hover:not(:disabled){background:rgba(104,82,214,.2);color:#c4b5fd}
.cct-reset:disabled{opacity:.35;cursor:default}
.cct-skill{flex:none;margin-top:12px;border:1px solid rgba(0,0,0,.08);border-radius:10px;padding:8px 6px 10px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.55;color:#4b5563;min-width:0}
.cct-skill-head{display:flex;align-items:center;justify-content:space-between;gap:4px;white-space:nowrap}
.cct-skill-head span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.cct-skill-url{display:block;padding-right:4px;font-weight:500;color:#111827;overflow-wrap:anywhere}
html.dark .cct-skill-url{color:#f3f4f6}
.cct-copy{flex:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:7px;background:none;color:#6b7280;cursor:pointer}
.cct-copy:hover{background:#f1effc;color:#6852D6}
html.dark .cct-copy:hover{background:rgba(104,82,214,.2);color:#c4b5fd}
.cct-copied{color:#16a34a}
#cc-agent-skills{display:none!important}
html.dark .cct-skill{border-color:rgba(255,255,255,.1);color:#9ca3af}
.cct-main{overflow:hidden}
.cct-scroll{overflow:auto;padding:28px 32px;flex:1}
.cct-chips{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
.cct-chips a{display:inline-flex;align-items:center;gap:6px;font-size:12px;border:1px solid rgba(0,0,0,.1);border-radius:8px;padding:4px 10px;color:#374151;text-decoration:none}
html.dark .cct-chips a{border-color:rgba(255,255,255,.15);color:#d1d5db}
.cct-h{font-size:28px;font-weight:600;margin:0 0 14px;color:inherit}
.cct-body{max-width:620px;line-height:1.6;color:#374151}
html.dark .cct-body{color:#d1d5db}
.cct-body p{margin:0 0 12px}
.cct-body code,.cct-note code{font-size:.85em;background:rgba(0,0,0,.05);border:1px solid rgba(0,0,0,.06);border-radius:5px;padding:1px 5px}
html.dark .cct-body code{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.1)}
.cct-card{border:1px solid rgba(0,0,0,.08);border-radius:12px;overflow:hidden;margin-top:18px;background:#fff}
html.dark .cct-card{border-color:rgba(255,255,255,.1);background:#0b0d12}
.cct-card-h{display:flex;align-items:center;justify-content:space-between;padding:6px 8px 6px 14px;background:#f8f8fa;border-bottom:1px solid rgba(0,0,0,.06);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#4b5563}
html.dark .cct-card-h{background:#11131a;border-color:rgba(255,255,255,.08);color:#9ca3af}
.cct-card-h div{display:flex;gap:6px;align-items:center}
.cct-icon{background:none;border:0;cursor:pointer;color:#6b7280;padding:6px;border-radius:6px;font-size:12px}
.cct-icon:hover{background:rgba(0,0,0,.05)}
.cct-pre{margin:0;padding:16px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;line-height:1.7;overflow:auto;white-space:pre;color:#1f2937;background:transparent;border:0;border-radius:0}
html.dark .cct-pre{color:#e5e7eb}
.cct-c{color:#6b7280;font-style:italic}.cct-s{color:#0b6e4f}.cct-k{color:#b4235a}.cct-f{color:#6852D6}.cct-n{color:#b45309}
html.dark .cct-s{color:#6ee7b7}html.dark .cct-k{color:#f472b6}html.dark .cct-f{color:#a5b4fc}html.dark .cct-n{color:#fbbf24}
.cct-foot{display:flex;align-items:center;gap:8px;padding:10px 14px;border-top:1px solid rgba(0,0,0,.06);font-size:13px;color:#4b5563}
html.dark .cct-foot{border-color:rgba(255,255,255,.08);color:#9ca3af}
.cct-dot{width:8px;height:8px;border-radius:999px;background:#16a34a;display:inline-block}
.cct-dot-off{background:#9ca3af}
.cct-dot-err{background:#dc2626}
.cct-resp-h{display:flex;justify-content:space-between;padding:8px 14px;font-size:12px;color:#6b7280;border-top:1px solid rgba(0,0,0,.06);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.cct-err{color:#b91c1c}
html.dark .cct-err{color:#fca5a5}
.cct-note{margin-top:16px;border-left:3px solid #6852D6;background:#f6f4fe;padding:10px 14px;border-radius:0 10px 10px 0;font-size:14px;line-height:1.55;color:#374151}
html.dark .cct-note{background:rgba(104,82,214,.12);color:#d1d5db}
.cct-note b{display:block;font-size:11px;letter-spacing:.12em;color:#6852D6;margin-bottom:2px}
.cct-warn{border-left-color:#d97706;background:#fffbeb}
html.dark .cct-warn{background:rgba(217,119,6,.12)}
.cct-warn b{color:#b45309}
.cct-nav{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-top:1px solid rgba(0,0,0,.06)}
html.dark .cct-nav{border-color:rgba(255,255,255,.08)}
.cct-picker{display:flex;gap:8px;margin:6px 0 2px}
.cct-picker button{font-size:20px;width:44px;height:40px;border-radius:10px;border:1px solid rgba(0,0,0,.1);background:#fff;cursor:pointer}
html.dark .cct-picker button{background:#11131a;border-color:rgba(255,255,255,.12)}
.cct-picker button[aria-pressed=true]{border-color:#6852D6;box-shadow:0 0 0 2px rgba(104,82,214,.25)}
.cct-log{max-height:220px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.cct-log div{display:flex;gap:10px;padding:6px 14px;border-top:1px solid rgba(0,0,0,.05)}
.cct-log em{color:#6852D6;font-style:normal;white-space:nowrap}
.cct-log span{color:#6b7280}
.cct-preview{padding:16px;align-items:center}
.cct-preview-h{display:flex;justify-content:space-between;align-items:center;width:100%;margin-bottom:14px}
.cct-pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;border:1px solid rgba(0,0,0,.08);border-radius:999px;padding:3px 10px;color:#4b5563}
html.dark .cct-pill{border-color:rgba(255,255,255,.12);color:#d1d5db}
.cct-phone{width:100%;max-width:340px;flex:1;min-height:0;max-height:680px;border:10px solid #e7e7ec;border-radius:44px;background:#fff;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 10px 30px rgba(0,0,0,.08)}
html.dark .cct-phone{border-color:#23252d;background:#0b0d12}
.cct-status-bar{display:flex;justify-content:space-between;align-items:center;padding:10px 22px 6px;font-size:12px;font-weight:600}
.cct-notch{width:84px;height:22px;background:#111;border-radius:999px}
.cct-screen{flex:1;min-height:0;display:flex;flex-direction:column}
.cct-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;text-align:center;padding:24px;font-size:14px;color:#6b7280}
.cct-empty strong{color:#111827;font-size:15px}
html.dark .cct-empty strong{color:#f3f4f6}
.cct-empty-icon{width:44px;height:44px;border-radius:12px;background:#f1effc;color:#6852D6;display:flex;align-items:center;justify-content:center;font-weight:700;margin-bottom:6px}
.cct-empty-inline{flex:none;padding:40px 12px}
.cct-chat{flex:1;min-height:0;display:flex;flex-direction:column}
.cct-header{display:flex;align-items:center;gap:10px;padding:8px 14px 10px;border-bottom:1px solid rgba(0,0,0,.06)}
html.dark .cct-header{border-color:rgba(255,255,255,.08)}
.cct-title{font-weight:600;font-size:14px}
.cct-sub{font-size:12px;color:#6b7280}
.cct-back{background:none;border:0;font-size:24px;line-height:1;cursor:pointer;color:inherit;padding:0 4px}
.cct-list{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
.cct-thread-parent{padding-bottom:10px;border-bottom:1px dashed rgba(0,0,0,.12)}
.cct-row{display:flex;gap:8px;align-items:flex-end}
.cct-mine{flex-direction:row-reverse}
.cct-avatar{width:28px;height:28px;flex:none;border-radius:999px;background:#e9e6fb;color:#6852D6;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center}
.cct-avatar-group{width:34px;height:34px;font-size:12px}
.cct-bubble-wrap{max-width:80%;display:flex;flex-direction:column;gap:4px}
.cct-mine .cct-bubble-wrap{align-items:flex-end}
.cct-bubble{background:#f1f1f4;border-radius:16px;padding:8px 12px;font-size:14px;line-height:1.45;word-break:break-word;color:#111827}
.cct-mine .cct-bubble{background:#6852D6;color:#fff}
html.dark .cct-bubble{background:#1c1f28;color:#e5e7eb}
html.dark .cct-mine .cct-bubble{background:#6852D6;color:#fff}
.cct-blocked,.cct-mine .cct-blocked,html.dark .cct-mine .cct-blocked{background:#fef2f2;color:#991b1b;border:1px dashed #f87171}
.cct-blocked-note{font-size:11px;color:#b91c1c}
.cct-meta{font-size:11px;color:#6b7280}
.cct-lp{display:flex;flex-direction:column;gap:2px;background:rgba(255,255,255,.95);color:#111827!important;border-radius:10px;overflow:hidden;margin-bottom:6px;text-decoration:none!important;border:0}
.cct-lp img{width:100%;height:110px;object-fit:cover;display:block}
.cct-lp-title{font-weight:600;font-size:13px;padding:6px 10px 0}
.cct-lp-desc{font-size:12px;color:#4b5563;padding:0 10px 8px}
.cct-reactions{display:flex;gap:4px;flex-wrap:wrap}
.cct-chip{font-size:12px;border:1px solid rgba(0,0,0,.1);border-radius:999px;padding:1px 8px;background:#fff;color:#111827}
.cct-chip-mine{border-color:#6852D6;background:#f1effc}
.cct-replies{align-self:flex-start;text-align:left;background:none;border:0;padding:0 2px;color:#6852D6;font-size:12px;font-weight:600;cursor:pointer}
.cct-poll{min-width:210px}
.cct-mine .cct-poll{background:#f1effc;color:#111827}
html.dark .cct-mine .cct-poll{background:#1c1f28;color:#e5e7eb}
.cct-poll-q{font-weight:600;margin-bottom:8px}
.cct-poll-opt{position:relative;display:flex;justify-content:space-between;width:100%;border:1px solid rgba(104,82,214,.35);border-radius:8px;padding:6px 10px;margin-bottom:6px;background:#fff;cursor:pointer;overflow:hidden;font-size:13px;color:#111827}
html.dark .cct-poll-opt{background:#11131a;color:#e5e7eb}
.cct-poll-bar{position:absolute;left:0;top:0;bottom:0;background:rgba(104,82,214,.18);transition:width .3s}
.cct-poll-text,.cct-poll-count{position:relative}
.cct-poll-total{font-size:11px;color:#6b7280}
.cct-composer{display:flex;gap:8px;padding:10px;border-top:1px solid rgba(0,0,0,.06)}
html.dark .cct-composer{border-color:rgba(255,255,255,.08)}
.cct-composer input{flex:1;border:1px solid rgba(0,0,0,.12);border-radius:999px;padding:8px 14px;font-size:14px;background:transparent;color:inherit;outline:none}
.cct-composer input:focus{border-color:#6852D6}
html.dark .cct-composer input{border-color:rgba(255,255,255,.18)}
html.dark .cct-notch{background:#000;box-shadow:0 0 0 1px rgba(255,255,255,.12)}
.cct-composer button{width:36px;height:36px;border-radius:999px;border:0;background:#6852D6;color:#fff;cursor:pointer}
.cct-composer button:disabled{opacity:.4;cursor:default}
.cct-caption{font-size:12px;color:#6b7280;margin-top:12px;text-align:center}
.cct-final-list{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;margin:18px 0;font-size:14px}
.cct-final-list code{font-size:13px;color:#6852D6;background:none;border:0;padding:0}
.cct-plats{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.cct-tabs{display:none}
.cct-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.cct-page :focus-visible{outline:2px solid #6852D6;outline-offset:2px}
@media (max-width:1100px){
  .cct-page{height:auto!important;min-height:0}
  .cct-grid{grid-template-columns:minmax(0,1fr);grid-template-rows:auto;height:auto;overflow:visible}
  .cct-main,.cct-scroll{overflow:visible}
  .cct-nav{position:sticky;bottom:0;z-index:2;background:#fff;border-radius:0 0 16px 16px}
  html.dark .cct-nav{background:#0f1117}
  .cct-preview .cct-phone{flex:none;height:620px}
  .cct-side .cct-steps{display:flex;overflow-x:auto;gap:4px;scrollbar-width:none;-webkit-mask-image:linear-gradient(to right,transparent 0,#000 18px,#000 calc(100% - 28px),transparent 100%);mask-image:linear-gradient(to right,transparent 0,#000 18px,#000 calc(100% - 28px),transparent 100%)}
  .cct-side .cct-steps::-webkit-scrollbar{display:none}
  .cct-side .cct-steps button{white-space:nowrap}
  .cct-skill{margin-top:10px}
  .cct-tabs{display:flex;gap:6px;background:#eceef2;border-radius:10px;padding:4px}
  html.dark .cct-tabs{background:#1c1f28}
  .cct-tabs button{flex:1;border:0;border-radius:8px;padding:6px;background:none;cursor:pointer;color:inherit;font-size:14px}
  .cct-tabs button[aria-pressed=true]{background:#fff;color:#111827}
  .cct-hide-mobile{display:none!important}
  .cct-scroll{padding:20px}
  .cct-phone{min-height:520px}
}
`;

  const res = currentResult;
  const goto = (i) => {
    setStep(i);
    setMobileTab("code");
  };

  return (
    <div id="tour">
      <style>{css}</style>
      <div className="cct-page" aria-label="Chat API tour" ref={pageRef} style={{ height: pageHeight || undefined, marginTop: pageOffset || undefined }}>
        <div className="cct-grid">
          {/* Steps */}
          <aside className="cct-panel cct-side">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span className="cct-eyebrow">Chat API tour{!useSessions && <span className="cct-shared-badge">Shared demo</span>}</span>
              <button type="button" className="cct-reset" onClick={userRestart} disabled={done === 0 || anyRunning || restartWait} aria-label="Restart the tour" title={restartWait ? "Restarted several times in a row: try again in a minute" : "Restart the tour"}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                </svg>
              </button>
            </div>
            {restartWait && <div className="cct-restart-wait" role="status">You restarted a few times in a row. Try again in a minute.</div>}
            <div className="cct-progress">
              <span>Progress</span>
              <span>
                {done} of {total}
              </span>
            </div>
            <div className="cct-bar">
              <span style={{ width: (done / total) * 100 + "%" }} />
            </div>
            <ul className="cct-steps" ref={stepsRef}>
              {steps.map((s, i) => {
                const isDone = results[s.id] && results[s.id].status === "done";
                const cls = i === step ? "cct-active" : isDone ? "cct-done" : "";
                return (
                  <li key={s.id}>
                    <button type="button" className={cls} disabled={i > maxReachable} onClick={() => goto(i)} aria-current={i === step ? "step" : undefined}>
                      <span className="cct-num">{isDone ? "✓" : i + 1}</span>
                      {s.nav}
                    </button>
                  </li>
                );
              })}
              <li>
                <button type="button" className={isFinal ? "cct-active" : ""} disabled={done < total} onClick={() => goto(total)}>
                  <span className="cct-num">→</span>
                  Next steps
                </button>
              </li>
            </ul>
            <div className="cct-skill">
              <div className="cct-skill-head">
                <span>&gt;_ Add chat to my app:</span>
              <button
                type="button"
                className={copied === "skill" ? "cct-copy cct-copied" : "cct-copy"}
                onClick={() => copy("skill", "Add chat to my app: cometchat.com/skill.md")}
                aria-label={copied === "skill" ? "Copied" : "Copy prompt"}
                title={copied === "skill" ? "Copied" : "Copy prompt"}
              >
                {copied === "skill" ? (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
                ) : (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                )}
              </button>
              </div>
              <span className="cct-skill-url">cometchat.com/skill.md</span>
            </div>
          </aside>

          <div className="cct-tabs" role="group" aria-label="Show">
            <button type="button" aria-pressed={mobileTab === "code"} onClick={() => setMobileTab("code")}>
              Code
            </button>
            <button type="button" aria-pressed={mobileTab === "preview"} onClick={() => setMobileTab("preview")}>
              Preview
            </button>
          </div>

          {/* Step content */}
          <main className={mobileTab === "code" ? "cct-panel cct-main" : "cct-panel cct-main cct-hide-mobile"}>
            <div className="cct-scroll">
              {isFinal ? (
                <div>
                  <h2 className="cct-h">You built the core of a chat app</h2>
                  <div className="cct-body">
                    <p>Users, groups, messages, reactions, threads, polls, real-time events and moderation: every CometChat app is built from these calls. The UI Kits wrap them in ready-made components, so you can ship the full experience without writing the plumbing yourself.</p>
                  </div>
                  <div className="cct-final-list">
                    {summary.flatMap(([c, d]) => [<code key={c + "-c"}>{c}</code>, <span key={c + "-d"}>{d}</span>])}
                  </div>
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    <a className="cct-btn cct-primary" href="https://app.cometchat.com/signup" target="_blank" rel="noreferrer">
                      Get started free
                    </a>
                    <a className="cct-btn cct-ghost" href="https://www.cometchat.com/contact-sales" target="_blank" rel="noreferrer">
                      Talk to an expert
                    </a>
                    <button type="button" className="cct-btn cct-ghost" onClick={userRestart} disabled={restartWait} title={restartWait ? "Restarted several times in a row: try again in a minute" : undefined}>
                      ↺ Restart the tour
                    </button>
                  </div>
                  <div className="cct-eyebrow" style={{ marginTop: 28 }}>
                    Build the UI with a UI Kit
                  </div>
                  <div className="cct-plats">
                    {platforms.map(([name, href]) => (
                      <a key={name} className="cct-btn cct-ghost" href={href}>
                        {name}
                      </a>
                    ))}
                  </div>
                  <div className="cct-eyebrow" style={{ marginTop: 22 }}>
                    Or go deeper with the SDK
                  </div>
                  <div className="cct-plats">
                    <a className="cct-btn cct-ghost" href="/sdk/javascript/overview">
                      JavaScript SDK docs
                    </a>
                  </div>
                </div>
              ) : (
                <div>
                  <div className="cct-chips">
                    {current.docs.map((d) => (
                      <a key={d.href} href={d.href} target="_blank" rel="noreferrer">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z" /><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5" /></svg>
                        {d.label}
                      </a>
                    ))}
                  </div>
                  <h2 className="cct-h">{current.title}</h2>
                  <div className="cct-body">{current.body}</div>

                  {current.extra === "reaction" && (
                    <div>
                      <div className="cct-eyebrow" style={{ marginTop: 6 }}>
                        Reaction
                      </div>
                      <div className="cct-picker" role="group" aria-label="Reaction">
                        {REACTIONS.map((r) => (
                          <button key={r} type="button" aria-pressed={reaction === r} onClick={() => setReaction(r)} disabled={!!(res && res.status === "done")}>
                            {r}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="cct-card">
                    <div className="cct-card-h">
                      <span>{current.file}</span>
                      <div>
                        <button type="button" className="cct-icon" onClick={() => copy(current.id, current.code())} aria-label="Copy code">
                          {copied === current.id ? "Copied" : "Copy"}
                        </button>
                        <button
                          type="button"
                          className={res && res.status === "done" ? "cct-btn cct-done-btn" : "cct-btn cct-primary"}
                          onClick={() => runStep(current)}
                          disabled={!configured || (res && (res.status === "running" || res.status === "done"))}
                        >
                          {res && res.status === "running" ? "Running…" : res && res.status === "done" ? "✓ Done" : "▶ " + current.run}
                        </button>
                      </div>
                    </div>
                    <pre className="cct-pre">
                      <code>{highlight(current.code())}</code>
                    </pre>
                    <div className="cct-foot">
                      <span className={configured ? "cct-dot" : "cct-dot cct-dot-off"} />
                      {configured ? "Runs against the live CometChat API" : "Not configured: add the demo app credentials to run it"}
                    </div>
                    {res && res.status === "done" && (
                      <>
                        <div className="cct-resp-h">
                          <span>Response</span>
                          <span title={res.msTitle || (res.net ? `Network time of the API request. The whole step took ${res.total} ms.` : undefined)}>{res.ms} ms</span>
                        </div>
                        <pre className="cct-pre" style={{ paddingTop: 4 }}>
                          <code>{highlight(JSON.stringify(res.response, null, 2))}</code>
                        </pre>
                      </>
                    )}
                    {res && res.status === "error" && (
                      <>
                        <div className="cct-resp-h">
                          <span className="cct-err">Error</span>
                          <span>{res.ms} ms</span>
                        </div>
                        <pre className="cct-pre cct-err" style={{ paddingTop: 4 }}>
                          <code>{JSON.stringify(res.error, null, 2)}</code>
                        </pre>
                      </>
                    )}
                  </div>

                  {current.extra === "events" && (
                    <div className="cct-card">
                      <div className="cct-card-h">
                        <span>Event log</span>
                        <span>
                          {events.length} {events.length === 1 ? "event" : "events"}
                        </span>
                      </div>
                      <div className="cct-log" aria-live="polite">
                        {events.length === 0 ? (
                          <div>
                            <span>{listening ? "Listening. Vote in the poll in the preview." : "Start listening to see events arrive here."}</span>
                          </div>
                        ) : (
                          events.map((e) => (
                            <div key={e.key}>
                              <span>{e.at}</span>
                              <em>{e.name}</em>
                              <span>{e.detail}</span>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}

                  {res && res.status === "done" && res.note && (
                    <div className="cct-note cct-warn">
                      <b>HEADS UP</b>
                      {res.note}
                    </div>
                  )}
                  {current.note && (
                    <div className="cct-note">
                      <b>NOTE</b>
                      {current.note}
                    </div>
                  )}
                  {!configured && step === 0 && (
                    <div className="cct-note cct-warn">
                      <b>NOT CONFIGURED</b>
                      The tour needs a demo app ID, region and user auth token before it can run.
                    </div>
                  )}
                </div>
              )}
            </div>
            <div className="cct-nav">
              <button type="button" className="cct-btn cct-ghost" onClick={() => goto(Math.max(0, step - 1))} disabled={step === 0}>
                ← Back
              </button>
              {!isFinal && (
                <button type="button" className="cct-btn cct-ghost" onClick={() => goto(step + 1)} disabled={!canContinue}>
                  Continue →
                </button>
              )}
            </div>
          </main>

          {/* Live preview */}
          <section className={mobileTab === "preview" ? "cct-panel cct-preview" : "cct-panel cct-preview cct-hide-mobile"} aria-label="Live preview">
            <div className="cct-preview-h">
              <span className="cct-eyebrow">Live preview</span>
              <span className="cct-pill">
                <span className={connection === "connected" ? "cct-dot" : "cct-dot cct-dot-off"} />
                {statusLabel}
              </span>
            </div>
            {Preview()}
            <div className="cct-caption">Rendered from live CometChat JavaScript SDK data</div>
          </section>
        </div>
      </div>
    </div>
  );
};
