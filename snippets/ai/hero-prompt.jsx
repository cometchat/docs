// Homepage hero: one copyable prompt that points a coding agent at skill.md.
// Options are limited to what @cometchat/skills can actually build.
export const HeroPrompt = () => {
  const options = [
    { value: "chat", label: "Chat" },
    { value: "voice and video calling", label: "Voice & video calling" },
    { value: "chat and calling", label: "Chat & calling" },
  ];
  const [choice, setChoice] = useState(options[0].value);
  const [copied, setCopied] = useState(false);
  const prompt = `Add ${choice} to my app: cometchat.com/docs/skill.md`;
  const label = options.find((o) => o.value === choice).label;

  const copy = () => {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(prompt).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-2.5 font-mono text-sm text-gray-700 dark:text-gray-200">
      <span className="text-gray-400 select-none" aria-hidden="true">{">_"}</span>
      <span className="text-gray-500 dark:text-gray-400">Add</span>
      <select
        aria-label="What to add"
        value={choice}
        onChange={(e) => setChoice(e.target.value)}
        style={{ width: `${label.length + 4}ch` }}
        className="cursor-pointer rounded-md border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-1.5 py-0.5 font-mono text-sm text-gray-900 dark:text-white"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      <span className="text-gray-500 dark:text-gray-400 whitespace-nowrap">to my app:</span>
      <span className="break-all text-gray-900 dark:text-white">cometchat.com/docs/skill.md</span>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? "Copied" : "Copy prompt"}
        title={copied ? "Copied" : "Copy prompt"}
        className="ml-1 shrink-0 rounded-md p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900 dark:hover:bg-gray-800 dark:hover:text-white"
      >
        {copied ? (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
        )}
      </button>
    </div>
  );
};
