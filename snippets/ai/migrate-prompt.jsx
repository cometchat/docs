// Migration prompt: one copyable prompt for moving an app from another chat provider to CometChat, with the
// provider chosen from a dropdown. Same look and behaviour as HeroPrompt (hero-prompt.jsx).
// A provider with a migration skill in @cometchat/skills points the agent at cometchat.com/skill.md, which names
// Sendbird, Stream Chat and Twilio Conversations; every other provider points it at that provider's migration guide.
// When a skill is released for another provider, set skill: true on it.
// index.mdx and data-import-and-migration.mdx use it with defaultProvider="stream"; each migrating-from-*.mdx guide
// passes its own provider. Pages wrap it in <Visibility for="humans"> and give agents the same instruction as text.
export const MigratePrompt = ({ defaultProvider } = {}) => {
  const providers = [
    { value: "ably", label: "Ably" },
    { value: "agora", label: "Agora Chat" },
    { value: "amazon-chime", label: "Amazon Chime SDK" },
    { value: "firestore", label: "Firebase/Firestore" },
    { value: "mirrorfly", label: "MirrorFly" },
    { value: "pubnub", label: "PubNub" },
    { value: "pusher", label: "Pusher" },
    { value: "sendbird", label: "Sendbird", skill: true },
    { value: "socketio", label: "Socket.IO" },
    { value: "stream", label: "Stream", skill: true },
    { value: "supabase", label: "Supabase" },
    { value: "talkjs", label: "TalkJS" },
    { value: "tencent", label: "Tencent Cloud Chat" },
    { value: "twilio", label: "Twilio Conversations", skill: true },
  ];
  const initial = providers.find((p) => p.value === defaultProvider) || providers[0];
  const [choice, setChoice] = useState(initial.value);
  const [status, setStatus] = useState("idle"); // idle | copied | failed
  const timer = useRef(null);
  const provider = providers.find((p) => p.value === choice);
  const target = provider.skill ? "cometchat.com/skill.md" : `cometchat.com/docs/fundamentals/migrating-from-${provider.value}`;
  const prompt = `Migrate my ${provider.label} app to CometChat: ${target}`;
  // Focus ring for keyboard users only, as in HeroPrompt: Chrome treats a clicked <select> as :focus-visible, so the
  // component tracks the last input (key or pointer) and sets data-kbd="true" only when the select gets focus from
  // the keyboard. The copy button uses :focus-visible, which buttons do not get on a mouse click.
  const lastInput = useRef("pointer");
  const [kbdFocus, setKbdFocus] = useState(false);
  const focusCss = [
    ".cc-migrate-focus:focus, .cc-migrate-focus:focus-visible { outline: none; box-shadow: none; }",
    ".cc-migrate-focus { outline: none; box-shadow: none; }",
    '.cc-migrate-focus[data-kbd="true"], button.cc-migrate-focus:focus-visible { outline: 2px solid #111827 !important; outline-offset: 2px; }',
    'html.dark .cc-migrate-focus[data-kbd="true"], html.dark button.cc-migrate-focus:focus-visible { outline-color: #f9fafb !important; }',
  ].join(" ");

  useEffect(() => {
    const onKey = () => { lastInput.current = "key"; };
    const onPointer = () => { lastInput.current = "pointer"; };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  const show = (next) => {
    setStatus(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus("idle"), next === "failed" ? 6000 : 2000);
  };

  const copy = () => {
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      show("failed");
      return;
    }
    navigator.clipboard.writeText(prompt).then(
      () => show("copied"),
      () => show("failed")
    );
  };

  return (
    <div>
      <style>{focusCss}</style>
      <div className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-2.5 font-mono text-sm text-gray-700 dark:text-gray-200">
        <span className="text-gray-400 select-none" aria-hidden="true">{">_"}</span>
        <span className="text-gray-500 dark:text-gray-400">Migrate my</span>
        <span className="relative inline-flex items-center">
          <select
            aria-label="Chat provider you're moving from"
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
            onFocus={() => setKbdFocus(lastInput.current === "key")}
            onBlur={() => setKbdFocus(false)}
            onMouseDown={() => setKbdFocus(false)}
            onKeyDown={(e) => { if (e.key === "Tab" || e.key.startsWith("Arrow")) setKbdFocus(true); }}
            style={{ width: `${provider.label.length + 5}ch`, appearance: "none", WebkitAppearance: "none", outline: "none", boxShadow: "none" }}
            data-kbd={kbdFocus ? "true" : "false"}
            className="cc-migrate-focus cursor-pointer rounded-md border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-800 py-0.5 pl-1.5 pr-6 font-mono text-sm text-gray-900 dark:text-white"
          >
            {providers.map((p) => (
              <option key={p.value} value={p.value}>{p.label}</option>
            ))}
          </select>
          <svg className="pointer-events-none absolute right-1.5 text-gray-500 dark:text-gray-400" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </span>
        <span className="text-gray-500 dark:text-gray-400 whitespace-nowrap">app to CometChat:</span>
        <span className="break-all text-gray-900 dark:text-white">{target}</span>
        <button
          type="button"
          onClick={copy}
          aria-label="Copy prompt"
          title="Copy prompt"
          className="cc-migrate-focus ml-1 shrink-0 rounded-md p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-white"
        >
          {status === "copied" ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
          )}
        </button>
      </div>
      <p aria-live="polite" className="mt-2 min-h-[1.25rem] text-sm text-gray-600 dark:text-gray-400">
        {status === "copied" && "Copied. Paste it into your coding agent."}
        {status === "failed" && (
          <span>
            Couldn't copy. Select this and copy it: <code className="select-all">{prompt}</code>
          </span>
        )}
      </p>
    </div>
  );
};
